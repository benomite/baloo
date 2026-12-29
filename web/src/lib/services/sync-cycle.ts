// Orchestrateur de la RÉCONCILIATION Comptaweb (spec 2026-06-01, ADR-035 ;
// révise la promotion one-way de la Phase 2 / ADR-032).
//
// CW est la source de vérité. Un cycle aligne la liste Baloo sur CW :
//   1. shouldSkip (throttle 15 min + verrou 60 s) — inchangé vs ADR-032
//   2. INSERT sync_runs(running)
//   2 bis. un tour par exercice ACTIF (ADR-039), chacun avec SA session CW :
//      l'exercice est le contexte de la session Comptaweb, pas un filtre d'URL.
//      Les étapes 3 à 7 ci-dessous se jouent donc une fois PAR exercice ; le
//      budget de lectures détail, lui, est partagé (une seule lambda, 60 s).
//   3. scanDrafts (drafts depuis lignes bancaires non rapprochées) — inchangé
//   4. scrape liste (scope) → snapshot CW
//   5. heal : backfill comptaweb_ecriture_id des écritures reliées au
//      vieux format (cw_numero_piece texte) via le mapping numéroPièce→id
//   6. reconcile(snapshot, balooRows) → plan d'actions (pur)
//   7. exécute le plan : updates (CW écrase) / promotions (draft→mirror) /
//      deletions (→supprimee_cw) / imports (→mirror) / suggestions de lien
//      L'enrichissement détail (activité/branche) est INCRÉMENTAL.
//   8. detectStalePendingSync (warning) — inchangé
//   9. UPDATE sync_runs(ok, counts…)
//
// Pattern d'injection (scraper, config, scanDrafts, scrapeDetail, resolvers)
// pour des tests sans réseau ni credentials.

import type { DbWrapper } from '../db';
import { nextIdOn, currentTimestamp } from '../ids';
import { logError } from '../log';
import { mapWithConcurrency } from './concurrency';
import {
  loadConfig as defaultLoadConfig,
  loadConfigPourExercice as defaultLoadConfigPourExercice,
  withAutoReLogin,
  withComptaweb,
} from '../comptaweb/auth';
import { fetchExercices } from '../comptaweb/exercices';
import {
  scrapeListeEcritures as defaultScrapeListe,
  scrapeEcritureDetail as defaultScrapeDetail,
  ComptawebSessionExpiredError,
} from '../comptaweb';
import { clearStoredSession } from '../comptaweb/session-store';
import type { EcritureDetail, SyncScope } from '../comptaweb';
import type {
  ComptawebConfig,
  CwEcritureRow,
  EcritureComptableNonRapprochee,
  RapprochementBancaireData,
  ScrapeListeEcrituresResult,
} from '../comptaweb/types';
import { scanDraftsFromComptaweb, type ScanDraftsResult, type ScanDraftsDeps } from './drafts';
import { resoudreExercicePourDate } from './exercice-pour-ecriture';
import {
  reconcile,
  reconcileVentilations,
  computeCwSignature,
  normalizePieceKey,
  type CwSnapshotRow,
  type BalooRow,
  type ResolvedVentilation,
  type VentCandidate,
} from './ecritures-sync-reconcile';
import { upsertSuggestion } from './cw-link-suggestions';
import { importEcrituresHorsJournal } from './hors-journal-import';
import { CATEGORIES_HORS_RESULTAT } from './overview';
import { exercicesActifs, type ExerciceActif } from './exercices-actifs';
import { getGroupe } from './groupes';
import { syncCaisseFromComptaweb, resolveCaisseId, type CaisseSyncResult } from './caisse-sync';

// ============================================================================
// Types publics
// ============================================================================

export type SyncTrigger = 'client' | 'mcp' | 'manual';
export type SyncRunStatus = 'running' | 'ok' | 'failed' | 'skipped';
export type SkipReason = 'throttled' | 'already_running';

/** Tolérance de date (jours) pour le match contenu des drafts. */
const DRAFT_DATE_TOLERANCE_DAYS = 3;

export interface SyncCycleOptions {
  trigger: SyncTrigger;
  force?: boolean;
  /** Étendue de la fenêtre (défaut 'recent'). */
  scope?: SyncScope;
  /** Injection pour tests : charge la config CW. */
  loadConfig?: () => Promise<ComptawebConfig>;
  /** Injection pour tests : scrape la liste CW. */
  scrapeListe?: (cfg: ComptawebConfig, scope: SyncScope) => Promise<ScrapeListeEcrituresResult>;
  /** Injection pour tests : scrape le rapprochement bancaire. */
  scrapeRapprochement?: (cfg: ComptawebConfig) => Promise<RapprochementBancaireData>;
  /** Injection pour tests : scan drafts depuis les lignes bancaires de l'exercice. */
  scanDrafts?: (groupId: string, deps: ScanDraftsDeps) => Promise<ScanDraftsResult>;
  /** Injection pour tests : lit la page détail CW d'une écriture. */
  scrapeDetail?: (cwId: number) => Promise<EcritureDetail>;
  /** Injection pour tests : résout un nom d'activité CW → activite_id Baloo. */
  resolveActiviteId?: (name: string) => Promise<string | null>;
  /** Injection pour tests : résout une branche/projet CW → unite_id Baloo. */
  resolveUniteId?: (branche: string) => Promise<string | null>;
  /** Injection pour tests : résout une nature CW → category_id Baloo. */
  resolveCategoryId?: (nature: string) => Promise<string | null>;
  /** Injection pour tests : maintenant (ms epoch). Sinon Date.now(). */
  now?: () => number;
  /** Injection pour tests : plafond de scrapeDetail par cycle. */
  maxDetailFetches?: number;
  /** Injection pour tests : exercices à synchroniser. Sinon découverte via CW. */
  exercices?: ExerciceActif[];
  /** Injection pour tests : ouvre la session d'un exercice. */
  loadConfigPourExercice?: (cwId: number) => Promise<ComptawebConfig>;
  /** Injection pour tests : synchronise la caisse avec la session donnée (#61). */
  syncCaisse?: (groupId: string, config: ComptawebConfig) => Promise<CaisseSyncResult>;
}

/** Pas caisse du cycle (#61) : solde Comptaweb relevé, ou l'erreur. */
export type SyncCaisseOutcome =
  | {
      status: 'ok';
      solde_comptaweb_cents: number;
      solde_baloo_cents: number;
      stats: CaisseSyncResult['stats'];
    }
  | { status: 'failed'; error_message: string };

export interface SyncCycleResult {
  sync_run_id: string;
  status: SyncRunStatus;
  promoted_to_mirror: number;
  new_drafts: number;
  updated_drafts: number;
  divergent_detected: number;
  updated_mirror: number;
  supprimee_cw_detected: number;
  imported_from_cw: number;
  link_suggestions_created: number;
  detail_fetches: number;
  remaining: number;
  /** Codes des exercices effectivement synchronisés (ex. ['2026-2027','2025-2026']). */
  exercices: string[];
  scope: SyncScope;
  duration_ms: number;
  /** Caisse (#61) : null si le cycle n'a pas atteint ce pas. */
  caisse: SyncCaisseOutcome | null;
  error_message?: string;
  skipped_reason?: SkipReason;
}

export interface SyncRunRow {
  id: string;
  group_id: string;
  started_at: string;
  finished_at: string | null;
  status: SyncRunStatus;
  trigger: SyncTrigger;
  promoted_to_mirror: number;
  new_drafts: number;
  updated_drafts: number;
  divergent_detected: number;
  updated_mirror: number;
  supprimee_cw_detected: number;
  imported_from_cw: number;
  link_suggestions_created: number;
  detail_fetches: number;
  remaining: number | null;
  scope: string | null;
  exercices: string | null;
  caisse_solde_cw_cents: number | null;
  caisse_error: string | null;
  error_message: string | null;
  duration_ms: number | null;
  created_at: string;
}

export interface SyncStatus {
  group_id: string;
  last_run: SyncRunRow | null;
  is_running: boolean;
  stale: boolean;
  throttle_until: string | null;
}

// ============================================================================
// Constantes
// ============================================================================

const THROTTLE_MS = 15 * 60 * 1000; // 15 min
const RUNNING_LOCK_MS = 60 * 1000; // 60 s : au-delà on considère le run zombie
const STALE_PENDING_SYNC_MS = 60 * 60 * 1000; // 1 h

/** Plafond de lectures détail CW par cycle : borne le temps d'un run bien
 *  sous maxDuration=60s. Le reste est drainé aux cycles suivants (remaining).
 *  Cf. spec 2026-07-15. Overridable pour tests. */
const MAX_DETAIL_FETCHES_PER_CYCLE = 12;

/** Concurrence des lectures détail CW (le coût dominant est le HTTP CW ;
 *  les writes BDD restent séquentiels). Cf. spec 2026-07-15. */
const DETAIL_FETCH_CONCURRENCY = 4;

// ============================================================================
// getSyncStatus
// ============================================================================

export async function getSyncStatus(
  db: DbWrapper,
  groupId: string,
  opts: { now?: () => number } = {},
): Promise<SyncStatus> {
  const now = opts.now ? opts.now() : Date.now();

  const lastRun = await db
    .prepare(`SELECT * FROM sync_runs WHERE group_id = ? ORDER BY started_at DESC LIMIT 1`)
    .get<SyncRunRow>(groupId);

  if (!lastRun) {
    return { group_id: groupId, last_run: null, is_running: false, stale: true, throttle_until: null };
  }

  const startedAt = Date.parse(lastRun.started_at);
  const isRunning = lastRun.status === 'running' && now - startedAt < RUNNING_LOCK_MS;

  const referenceTime =
    lastRun.status === 'ok' && lastRun.finished_at ? Date.parse(lastRun.finished_at) : null;

  const stale = referenceTime === null || now - referenceTime > THROTTLE_MS;
  const throttleUntil = referenceTime ? new Date(referenceTime + THROTTLE_MS).toISOString() : null;

  return { group_id: groupId, last_run: lastRun, is_running: isRunning, stale, throttle_until: throttleUntil };
}

// ============================================================================
// shouldSkip
// ============================================================================

async function shouldSkip(
  db: DbWrapper,
  groupId: string,
  force: boolean,
  now: number,
): Promise<{ skip: boolean; reason?: SkipReason }> {
  const lastRun = await db
    .prepare(
      `SELECT status, started_at, finished_at FROM sync_runs
       WHERE group_id = ? ORDER BY started_at DESC LIMIT 1`,
    )
    .get<{ status: SyncRunStatus; started_at: string; finished_at: string | null }>(groupId);

  if (!lastRun) return { skip: false };

  if (lastRun.status === 'running') {
    const age = now - Date.parse(lastRun.started_at);
    if (age < RUNNING_LOCK_MS) return { skip: true, reason: 'already_running' };
  }

  if (force) return { skip: false };

  if (lastRun.status === 'ok' && lastRun.finished_at) {
    const sinceLastOk = now - Date.parse(lastRun.finished_at);
    if (sinceLastOk < THROTTLE_MS) return { skip: true, reason: 'throttled' };
  }

  return { skip: false };
}

// ============================================================================
// Helpers de réconciliation
// ============================================================================

/** Convertit une ligne liste CW en ligne snapshot (avec signature). */
function toSnapshotRow(row: CwEcritureRow): CwSnapshotRow {
  return {
    cwId: row.id,
    numeroPiece: row.numeroPiece,
    date: row.dateEcriture,
    type: row.type,
    montantCents: row.montantCentimes,
    intitule: row.intitule,
    modeTransaction: row.modeTransaction,
    categorieTiers: row.categorieTiers,
    signature: computeCwSignature({
      date: row.dateEcriture,
      type: row.type,
      montantCents: row.montantCentimes,
      intitule: row.intitule,
      numeroPiece: row.numeroPiece,
      modeTransaction: row.modeTransaction,
      categorieTiers: row.categorieTiers,
    }),
  };
}

/**
 * « Heal » : pour les écritures Baloo reliées au vieux format (Phase 2 :
 * cw_numero_piece = numéro de pièce texte, comptaweb_ecriture_id NULL), on
 * pose comptaweb_ecriture_id depuis le mapping numéroPièce→id du snapshot.
 * Idempotent (ne touche que les NULL). Rend ces écritures matchables par
 * clé stable (et donc re-synchronisables).
 */
async function healComptawebIds(
  db: DbWrapper,
  groupId: string,
  snapshot: CwSnapshotRow[],
): Promise<void> {
  for (const row of snapshot) {
    if (!row.numeroPiece) continue;
    await db
      .prepare(
        `UPDATE ecritures SET comptaweb_ecriture_id = ?
         WHERE group_id = ? AND comptaweb_ecriture_id IS NULL AND cw_numero_piece = ?`,
      )
      .run(row.cwId, groupId, row.numeroPiece);
  }
}

/** Charge les écritures candidates à la réconciliation. */
async function loadBalooRows(db: DbWrapper, groupId: string): Promise<BalooRow[]> {
  return db
    .prepare(
      `SELECT id, status, comptaweb_ecriture_id, amount_cents, type, date_ecriture,
              cw_signature, cw_hors_journal, activite_id, unite_id, category_id, ventilation_group_id
       FROM ecritures
       WHERE group_id = ? AND status IN ('mirror','pending_sync','divergent','draft')`,
    )
    .all<{
      ventilation_group_id: string | null;
      id: string;
      status: string;
      comptaweb_ecriture_id: number | null;
      amount_cents: number;
      type: 'depense' | 'recette';
      date_ecriture: string;
      cw_signature: string | null;
      cw_hors_journal: number | null;
      activite_id: string | null;
      unite_id: string | null;
      category_id: string | null;
    }>(groupId)
    .then((rows) =>
      rows.map((r) => ({
        id: r.id,
        status: r.status,
        comptawebEcritureId: r.comptaweb_ecriture_id,
        amountCents: r.amount_cents,
        type: r.type,
        dateEcriture: r.date_ecriture,
        cwSignature: r.cw_signature,
        hasImputation: r.activite_id != null || r.unite_id != null || r.category_id != null,
        horsJournal:
          r.cw_hors_journal === 1 ||
          (!r.cw_signature &&
            r.category_id != null &&
            (CATEGORIES_HORS_RESULTAT as readonly string[]).includes(r.category_id)),
        ventilationGroupId: r.ventilation_group_id,
      })),
    );
}

interface Resolvers {
  scrapeDetail: (cwId: number) => Promise<EcritureDetail>;
  resolveActiviteId: (name: string) => Promise<string | null>;
  resolveUniteId: (branche: string) => Promise<string | null>;
  resolveCategoryId: (nature: string) => Promise<string | null>;
}

/**
 * Métadonnées d'une écriture CW (partagées par toutes ses ventilations).
 * `signature` = signature liste (stockée sur chaque écriture-ventilation).
 */
interface CwEcritureMeta {
  cwId: number;
  date: string;
  type: 'depense' | 'recette';
  intitule: string;
  numeroPiece: string;
  signature: string;
  horsJournal: boolean;
}

function metaFromSnapshot(cw: CwSnapshotRow): CwEcritureMeta {
  return {
    cwId: cw.cwId,
    date: cw.date,
    type: cw.type,
    intitule: cw.intitule,
    numeroPiece: cw.numeroPiece,
    signature: cw.signature,
    horsJournal: false,
  };
}

function metaHorsJournal(c: EcritureComptableNonRapprochee, type: 'depense' | 'recette'): CwEcritureMeta {
  return {
    cwId: c.id,
    date: c.dateEcriture,
    type,
    intitule: c.intitule,
    numeroPiece: c.numeroPiece,
    signature: '',
    horsJournal: true,
  };
}

/**
 * Lit le détail CW d'une écriture et résout l'imputation de CHAQUE
 * ventilation (nature→catégorie, activité, branche→unité). Chaque résolution
 * est indépendante : l'échec d'un référentiel n'efface pas les autres.
 * Renvoie le nombre de fetch (0/1) pour le compteur.
 */
async function resolveVentilations(
  cwId: number,
  r: Resolvers,
): Promise<{ ventilations: ResolvedVentilation[]; fetched: number }> {
  let detail: EcritureDetail;
  try {
    detail = await r.scrapeDetail(cwId);
  } catch (err) {
    logError('sync-cycle', 'scrapeEcritureDetail failed', err, { cwId });
    return { ventilations: [], fetched: 0 };
  }

  const resolveOne = async (
    label: string,
    value: string | null,
    fn: (v: string) => Promise<string | null>,
  ): Promise<string | null> => {
    if (!value) return null;
    try {
      return await fn(value);
    } catch (err) {
      logError('sync-cycle', `resolve ${label} failed`, err, { cwId, value });
      return null;
    }
  };

  const ventilations: ResolvedVentilation[] = [];
  for (const v of detail.ventilations) {
    ventilations.push({
      montantCents: v.montantCents,
      categoryId: await resolveOne('category', v.nature, r.resolveCategoryId),
      activiteId: await resolveOne('activite', v.activite, r.resolveActiviteId),
      uniteId: await resolveOne('unite', v.brancheprojet, r.resolveUniteId),
    });
  }
  return { ventilations, fetched: 1 };
}

/**
 * Charge les écritures Baloo candidates pour une écriture CW : celles déjà
 * reliées (`comptaweb_ecriture_id = cwId`) + celles non reliées matchables
 * par contenu (même date/type, montant ∈ montants des ventilations) — ce
 * qui absorbe les écritures issues de l'import CSV (grain ventilation, sans
 * `comptaweb_ecriture_id`).
 */
async function loadVentCandidates(
  db: DbWrapper,
  groupId: string,
  meta: CwEcritureMeta,
  ventAmounts: number[],
  /** Montant total de l'écriture CW (somme de ses ventilations). */
  cwTotal: number,
): Promise<VentCandidate[]> {
  // Flags d'enrichissement (pour choisir la copie canonique à garder en cas de
  // doublon) : pièce attachée (justif / dépôt justif / dépôt espèces / remb) et
  // imputation. `depots_justificatifs` est lazy-init (présente en prod ; les
  // tests qui exercent ce chemin la créent dans leur setup).
  const SELECT_COLS = `e.id, e.amount_cents, e.numero_piece, e.date_ecriture, e.type,
      (CASE WHEN e.category_id IS NOT NULL OR e.unite_id IS NOT NULL OR e.activite_id IS NOT NULL
            THEN 1 ELSE 0 END) AS has_imput,
      (CASE WHEN EXISTS(SELECT 1 FROM justificatifs j WHERE j.entity_type = 'ecriture' AND j.entity_id = e.id)
              OR EXISTS(SELECT 1 FROM depots_justificatifs d WHERE d.ecriture_id = e.id)
              OR EXISTS(SELECT 1 FROM depots_especes de WHERE de.ecriture_id = e.id)
              OR EXISTS(SELECT 1 FROM remboursements r WHERE r.ecriture_id = e.id)
            THEN 1 ELSE 0 END) AS has_attach`;
  type CandRow = {
    id: string;
    amount_cents: number;
    numero_piece: string | null;
    date_ecriture: string;
    type: string;
    has_imput: number;
    has_attach: number;
  };
  const toCandidate = (row: CandRow, linked: boolean): VentCandidate => ({
    id: row.id,
    amountCents: row.amount_cents,
    linkedToThisCw: linked,
    hasImputation: row.has_imput === 1,
    hasAttachment: row.has_attach === 1,
  });

  const linked = await db
    .prepare(`SELECT ${SELECT_COLS} FROM ecritures e WHERE e.group_id = ? AND e.comptaweb_ecriture_id = ?`)
    .all<CandRow>(groupId, meta.cwId);
  const candidates: VentCandidate[] = linked.map((row) => toCandidate(row, true));

  if (ventAmounts.length > 0) {
    const placeholders = ventAmounts.map(() => '?').join(',');
    // Le montant filtre en SQL (sélectif, indexable) ; le discriminant pièce /
    // date+type est appliqué en JS, parce que la comparaison de pièce doit être
    // insensible à la casse ET aux accents — hors de portée de `lower()`
    // SQLite (cf. `normalizePieceKey`).
    const rows = await db
      .prepare(
        `SELECT ${SELECT_COLS}, e.status, e.ventilation_group_id AS vg,
                (SELECT SUM(g.amount_cents) FROM ecritures g
                  WHERE g.group_id = e.group_id AND g.ventilation_group_id = e.ventilation_group_id) AS vg_total
         FROM ecritures e
         WHERE e.group_id = ? AND e.comptaweb_ecriture_id IS NULL
           AND e.amount_cents IN (${placeholders})
           AND e.status IN ('draft','pending_sync','mirror','divergent')`,
      )
      .all<CandRow & { status: string; vg: string | null; vg_total: number | null }>(groupId, ...ventAmounts);
    // Sécurité anti-collision (cf. AGENTS.md « Matching cascade UPSERT ») :
    // si l'écriture CW a un n° de pièce, on restreint le match aux écritures
    // de MÊME pièce (les adhésions ont des montants qui se télescopent d'une
    // pièce à l'autre). Sinon (pièce vide), on retombe sur date+type.
    const pieceKey = normalizePieceKey(meta.numeroPiece);
    const sensOppose = meta.type === 'depense' ? 'recette' : 'depense';
    const unlinked = (
      pieceKey
        ? rows.filter((r) => normalizePieceKey(r.numero_piece) === pieceKey)
        : rows.filter((r) => r.date_ecriture === meta.date && r.type === meta.type)
    )
      // Jamais une dépense contre une recette, même à pièce égale (#192).
      .filter((r) => r.type !== sensOppose)
      // Une ligne d'un brouillon ventilé n'est absorbée qu'avec TOUT son
      // groupe, c.-à-d. quand le groupe a le montant de l'écriture CW : sinon
      // une écriture miroir entre dans le groupe d'un brouillon, et le reste
      // du groupe peut finir en `agrege_remplace` comme « doublon » (#192).
      .filter((r) => !(r.status === 'draft' && r.vg !== null && r.vg_total !== cwTotal));
    // Une écriture CW = UN mouvement bancaire. Si les brouillons candidats en
    // représentent plusieurs (deux virements de même montant le même jour), on
    // ne choisit pas : aucun n'est absorbé — sinon l'un devient miroir et
    // l'autre « doublon » `agrege_remplace`. L'arbitrage reste manuel (#192).
    const mouvements = new Set(unlinked.filter((r) => r.status === 'draft').map((r) => r.vg ?? r.id));
    const retenus = mouvements.size > 1 ? unlinked.filter((r) => r.status !== 'draft') : unlinked;
    for (const u of retenus) candidates.push(toCandidate(u, false));
  }
  return candidates;
}

/** Pose les champs CW d'une ventilation sur une écriture (CW écrase). */
async function writeVentilation(
  db: DbWrapper,
  groupId: string,
  ecritureId: string,
  meta: CwEcritureMeta,
  vent: ResolvedVentilation,
  now: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE ecritures SET
         date_ecriture = ?, description = ?, amount_cents = ?, type = ?,
         numero_piece = ?, cw_numero_piece = ?, comptaweb_ecriture_id = ?,
         cw_signature = ?, cw_hors_journal = ?, status = 'mirror', comptaweb_synced = 1,
         activite_id = COALESCE(?, activite_id),
         unite_id = COALESCE(?, unite_id),
         category_id = COALESCE(?, category_id),
         updated_at = ?
       WHERE id = ? AND group_id = ?`,
    )
    .run(
      meta.date,
      meta.intitule,
      vent.montantCents,
      meta.type,
      meta.numeroPiece,
      meta.numeroPiece,
      meta.cwId,
      meta.signature,
      meta.horsJournal ? 1 : 0,
      vent.activiteId,
      vent.uniteId,
      vent.categoryId,
      now,
      ecritureId,
      groupId,
    );
}

interface ProcessCounts {
  updated: number;
  created: number;
  orphaned: number;
  detailFetched: number;
}

/**
 * Traite UNE écriture CW au grain VENTILATION : lit le détail, résout les
 * ventilations, les réconcilie contre les écritures Baloo candidates, puis
 * exécute updates / creates / orphans (agrégat ou ventilation disparue →
 * supprimee_cw). C'est le cœur du grain « 1 écriture Baloo = 1 ventilation ».
 */
async function processCwEcriture(
  db: DbWrapper,
  groupId: string,
  meta: CwEcritureMeta,
  r: Resolvers,
  now: string,
): Promise<ProcessCounts> {
  const { ventilations, fetched } = await resolveVentilations(meta.cwId, r);
  const counts: ProcessCounts = { updated: 0, created: 0, orphaned: 0, detailFetched: fetched };

  // Pas de détail exploitable (échec scrape, ou écriture sans ventilation) :
  // on NE crée pas d'agrégat et on ne touche à rien — un cycle ultérieur
  // (ou un resync manuel) réessaiera.
  if (ventilations.length === 0) return counts;

  const ventAmounts = [...new Set(ventilations.map((v) => v.montantCents))];
  const cwTotal = ventilations.reduce((s, v) => s + v.montantCents, 0);
  const candidates = await loadVentCandidates(db, groupId, meta, ventAmounts, cwTotal);
  const vplan = reconcileVentilations(ventilations, candidates);
  // Garde anti-perte : ne JAMAIS neutraliser un orphelin qui porte une pièce
  // (justif / dépôt / remb). Le réconciliateur garde déjà la copie la plus
  // enrichie ; ce filet protège le cas limite où deux doublons sont attachés.
  const attachedIds = new Set(candidates.filter((c) => c.hasAttachment).map((c) => c.id));

  for (const u of vplan.updates) {
    await writeVentilation(db, groupId, u.ecritureId, meta, u.vent, now);
    counts.updated++;
  }
  for (const v of vplan.creates) {
    const newId = await nextIdOn(db, 'ECR', { tables: ['ecritures'] });
    await db
      .prepare(
        `INSERT INTO ecritures
           (id, group_id, date_ecriture, description, amount_cents, type,
            numero_piece, cw_numero_piece, comptaweb_ecriture_id, cw_signature, cw_hors_journal,
            status, comptaweb_synced, activite_id, unite_id, category_id,
            justif_attendu, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'mirror', 1, ?, ?, ?, 1, ?, ?)`,
      )
      .run(
        newId,
        groupId,
        meta.date,
        meta.intitule,
        v.montantCents,
        meta.type,
        meta.numeroPiece,
        meta.numeroPiece,
        meta.cwId,
        meta.signature,
        meta.horsJournal ? 1 : 0,
        v.activiteId,
        v.uniteId,
        v.categoryId,
        now,
        now,
      );
    counts.created++;
  }
  for (const orphanId of vplan.orphans) {
    // L'écriture CW EXISTE toujours (on traite ses ventilations) : un
    // candidat relié non apparié est un AGRÉGAT remplacé par le détail des
    // ventilations (souvent un doublon créé par une ancienne sync), PAS une
    // suppression côté CW. Statut dédié → label non anxiogène.
    if (attachedIds.has(orphanId)) {
      // Doublon porteur d'une pièce : on ne le neutralise pas (sinon justif
      // « perdu » dans un statut masqué). Laissé visible pour résolution
      // manuelle. Signalé pour suivi.
      logError('sync-cycle', 'orphan_avec_piece_conserve', null, { groupId, orphanId, cwId: meta.cwId });
      continue;
    }
    await db
      .prepare(`UPDATE ecritures SET status = 'agrege_remplace', updated_at = ? WHERE id = ?`)
      .run(now, orphanId);
    counts.orphaned++;
  }
  return counts;
}

// ============================================================================
// detectStalePendingSync
// ============================================================================

async function detectStalePendingSync(db: DbWrapper, groupId: string, now: number): Promise<number> {
  const cutoff = new Date(now - STALE_PENDING_SYNC_MS).toISOString();
  const row = await db
    .prepare(
      `SELECT COUNT(*) as c FROM ecritures
       WHERE group_id = ? AND status = 'pending_sync' AND updated_at < ?`,
    )
    .get<{ c: number }>(groupId, cutoff);
  return row?.c ?? 0;
}

// ============================================================================
// Resolvers BDD par défaut
// ============================================================================

function defaultResolveActiviteId(db: DbWrapper, groupId: string) {
  return async (name: string): Promise<string | null> => {
    const row = await db
      .prepare(`SELECT id FROM activites WHERE group_id = ? AND name = ? LIMIT 1`)
      .get<{ id: string }>(groupId, name);
    return row?.id ?? null;
  };
}

function defaultResolveUniteId(db: DbWrapper, groupId: string) {
  return async (branche: string): Promise<string | null> => {
    const row = await db
      .prepare(
        `SELECT id FROM unites WHERE group_id = ? AND (name = ? OR branche = ? OR code = ?) LIMIT 1`,
      )
      .get<{ id: string }>(groupId, branche, branche, branche);
    return row?.id ?? null;
  };
}

function defaultResolveCategoryId(db: DbWrapper) {
  return async (nature: string): Promise<string | null> => {
    // `categories` est un référentiel NATIONAL partagé → PAS de group_id.
    // Priorité au libellé exact `comptaweb_nature` (100 % fiable), fallback
    // sur `name`. Cf. AGENTS.md « Mapping nature CSV → category_id ».
    const row = await db
      .prepare(`SELECT id FROM categories WHERE comptaweb_nature = ? OR name = ? LIMIT 1`)
      .get<{ id: string }>(nature, nature);
    return row?.id ?? null;
  };
}

// ============================================================================
// resyncEcritureDetail — resync ciblé d'une écriture (bouton drawer)
// ============================================================================

export type ResyncResult =
  | { ok: true; updated: number; created: number; orphaned: number }
  | { ok: false; reason: 'not_found' | 'not_linked' };

/**
 * Re-synchronise UNE écriture depuis CW (action manuelle, hors cycle) au
 * grain VENTILATION : relit le détail de l'écriture CW liée et réaligne
 * toutes ses ventilations (crée les manquantes, met à jour les présentes,
 * passe un agrégat erroné en supprimee_cw). N'écrase jamais une imputation
 * par NULL ni les enrichissements locaux.
 *
 * Utile pour réparer une écriture précise sans lancer un cycle complet
 * (notamment une écriture ancienne hors de la fenêtre `recent`).
 */
export async function resyncEcritureDetail(
  db: DbWrapper,
  groupId: string,
  ecritureId: string,
  opts: Pick<SyncCycleOptions, 'loadConfig' | 'scrapeDetail' | 'resolveActiviteId' | 'resolveUniteId' | 'resolveCategoryId'> = {},
): Promise<ResyncResult> {
  const ecr = await db
    .prepare(
      `SELECT comptaweb_ecriture_id, date_ecriture, type, description, numero_piece, cw_numero_piece, cw_signature,
              cw_hors_journal
       FROM ecritures WHERE id = ? AND group_id = ?`,
    )
    .get<{
      comptaweb_ecriture_id: number | null;
      date_ecriture: string;
      type: 'depense' | 'recette';
      description: string;
      numero_piece: string | null;
      cw_numero_piece: string | null;
      cw_signature: string | null;
      cw_hors_journal: number | null;
    }>(ecritureId, groupId);
  if (!ecr) return { ok: false, reason: 'not_found' };
  if (ecr.comptaweb_ecriture_id == null) return { ok: false, reason: 'not_linked' };

  // Le détail se lit dans la session de l'exercice de CETTE écriture. C'était le
  // dernier chemin qui supposait un exercice unique : sur une écriture de
  // l'autre exercice, le scrape échouait, `resolveVentilations` avalait l'erreur
  // et le bouton « resynchroniser » du panneau restait sans effet, en silence
  // (ADR-039). Une injection `loadConfig` (tests, appels legacy) court-circuite
  // le routage et garde le comportement d'avant.
  const lireDetail = async (cwId: number): Promise<EcritureDetail> => {
    if (opts.loadConfig) return defaultScrapeDetail(await opts.loadConfig(), cwId);
    const exercice = await resoudreExercicePourDate(groupId, ecr.date_ecriture);
    return withComptaweb(exercice.cwId, (cfg) => defaultScrapeDetail(cfg, cwId));
  };
  const resolvers: Resolvers = {
    scrapeDetail: opts.scrapeDetail ?? lireDetail,
    resolveActiviteId: opts.resolveActiviteId ?? defaultResolveActiviteId(db, groupId),
    resolveUniteId: opts.resolveUniteId ?? defaultResolveUniteId(db, groupId),
    resolveCategoryId: opts.resolveCategoryId ?? defaultResolveCategoryId(db),
  };

  const meta: CwEcritureMeta = {
    cwId: ecr.comptaweb_ecriture_id,
    date: ecr.date_ecriture,
    type: ecr.type,
    intitule: ecr.description,
    numeroPiece: ecr.cw_numero_piece ?? ecr.numero_piece ?? '',
    signature: ecr.cw_signature ?? '',
    horsJournal: ecr.cw_hors_journal === 1,
  };
  const counts = await processCwEcriture(db, groupId, meta, resolvers, currentTimestamp());
  return { ok: true, updated: counts.updated, created: counts.created, orphaned: counts.orphaned };
}

/** Compteurs d'un tour de sync sur UN exercice. */
interface CompteursExercice {
  promoted: number;
  newDrafts: number;
  updatedMirror: number;
  supprimeeCw: number;
  imported: number;
  suggestionsCreated: number;
  detailFetches: number;
  remaining: number;
  warnings: string[];
}

/** Tout ce dont un tour de sync a besoin pour traiter son exercice. */
interface ContexteExercice {
  db: DbWrapper;
  groupId: string;
  /** Session Comptaweb de CET exercice (son contexte porte l'exercice). */
  config: ComptawebConfig;
  /** Lectures détail RESTANT au cycle — partagé entre exercices, pas par exercice. */
  budgetDetail: number;
  opts: SyncCycleOptions;
  /** Bornes ISO de l'exercice du tour, qui limitent le périmètre du scan de brouillons. */
  bornes: { debut: string; fin: string } | null;
  /** Horodatage du tour, écrit sur les lignes touchées. */
  now: string;
  /** Run d'audit en cours, pour le contexte des erreurs journalisées. */
  syncRunId: string;
}

/**
 * Un tour de sync sur UN exercice, mené avec la session de CET exercice :
 * côté Comptaweb l'exercice est le contexte de la session, pas un filtre
 * d'URL (ADR-039). Tout ce qu'on lit ici — journal, lignes bancaires, détail —
 * est donc découpé par cet exercice.
 *
 * Le budget de lectures détail est un paramètre parce qu'il est GLOBAL au
 * cycle, jamais par exercice : la lambda Vercel a 60 s quel que soit le nombre
 * d'exercices couverts. Ce que ce tour n'a pas lu ressort en `remaining` et
 * sera drainé au cycle suivant.
 */
async function syncUnExercice(ctx: ContexteExercice): Promise<CompteursExercice> {
  const { db, groupId, config, budgetDetail, opts, bornes, now, syncRunId } = ctx;
  const scope: SyncScope = opts.scope ?? 'recent';
  const scrapeListe = opts.scrapeListe ?? defaultScrapeListe;
  // Le rapprochement bancaire est découpé par exercice (rien après le 31/08 en
  // contexte 25/26) : il doit être lu dans la session de CET exercice, sinon
  // les lignes de septembre restent invisibles et aucun brouillon n'est créé
  // (constat terrain 2026-09-11).
  const scanDrafts =
    opts.scanDrafts ??
    ((gid: string, d: ScanDraftsDeps) => scanDraftsFromComptaweb({ groupId: gid }, undefined, d));

  const resolvers: Resolvers = {
    scrapeDetail: opts.scrapeDetail ?? ((cwId: number) => defaultScrapeDetail(config, cwId)),
    resolveActiviteId: opts.resolveActiviteId ?? defaultResolveActiviteId(db, groupId),
    resolveUniteId: opts.resolveUniteId ?? defaultResolveUniteId(db, groupId),
    resolveCategoryId: opts.resolveCategoryId ?? defaultResolveCategoryId(db),
  };

  // 3. Drafts depuis lignes bancaires non rapprochées (avant reconcile :
  //    les drafts créés ce cycle participent au match contenu).
  // Les bornes limitent le périmètre des brouillons examinés par ligne
  // bancaire : un id de ligne recyclé ne doit pas mettre face à face des
  // brouillons de deux exercices (cf. `ScanDraftsDeps.exercice`).
  const draftsResult = await scanDrafts(groupId, { config, exercice: bornes ?? undefined });
  const newDrafts = draftsResult.crees;
  // Le scan avale ses erreurs pour ne pas faire tomber le cycle — mais un
  // scan muet est un scan qui ne crée plus de drafts : sans cette remontée,
  // le sync_run affichait « ok / 0 nouveau draft » alors que le balayage
  // était cassé (bug terrain 2026-09-05, FK sur un agrégat : plus aucune
  // ligne bancaire éclatée en sous-lignes pendant des semaines, en silence).
  const draftsWarnings: string[] = [];
  if (draftsResult.erreur) {
    draftsWarnings.push(`scan drafts : ${draftsResult.erreur}`);
    logError('sync-cycle', 'scan_drafts_erreur', draftsResult.erreur, { groupId, syncRunId });
  }
  if (draftsResult.lignes_en_erreur) {
    draftsWarnings.push(`${draftsResult.lignes_en_erreur} ligne(s) bancaire(s) non traitée(s)`);
    logError('sync-cycle', 'scan_drafts_lignes_en_erreur', null, {
      groupId,
      syncRunId,
      count: draftsResult.lignes_en_erreur,
    });
  }

  // 4. Scrape liste → snapshot CW
  const listeResult = await scrapeListe(config, scope);
  const snapshot = listeResult.ecritures.map(toSnapshotRow);

  // 5. Heal des écritures reliées au vieux format
  await healComptawebIds(db, groupId, snapshot);

  // 6. Charge l'état Baloo + reconcile (pur)
  const balooRows = await loadBalooRows(db, groupId);
  const plan = reconcile(snapshot, balooRows, { dateToleranceDays: DRAFT_DATE_TOLERANCE_DAYS });

  let updatedMirror = 0;
  let promoted = 0;
  let supprimeeCw = 0;
  let imported = 0;
  let suggestionsCreated = 0;
  let detailFetches = 0;

  // Le traitement est au grain VENTILATION : pour chaque écriture CW à
  // (re)traiter, on lit son détail et on aligne N écritures Baloo (une par
  // ventilation). On collecte d'abord l'ensemble des cwId à traiter.
  const snapByCwId = new Map<number, CwSnapshotRow>();
  for (const row of snapshot) snapByCwId.set(row.cwId, row);

  // Collecte priorisée des cwId nécessitant une lecture détail. L'ordre
  // reflète la visibilité utilisateur : promotions (deviennent mirror),
  // imports (nouvelles lignes), enrichissements, agrégats legacy. On
  // tronque ensuite à K : le reste (remaining) est drainé au cycle suivant.
  const detailQueue: number[] = [];
  const enqueued = new Set<number>();
  const enqueue = (cwId: number) => {
    if (!enqueued.has(cwId)) {
      enqueued.add(cwId);
      detailQueue.push(cwId);
    }
  };

  // 7a. Promotions (draft reconnu dans CW par match contenu) : la LIAISON
  //     est posée dans tous les cas (draft→cwId correct). Seul le fetch
  //     détail est plafonné → enqueue.
  for (const p of plan.promotions) {
    await db
      .prepare(
        `UPDATE ecritures SET comptaweb_ecriture_id = ?, status = 'mirror', comptaweb_synced = 1, updated_at = ? WHERE id = ?`,
      )
      .run(p.cw.cwId, now, p.ecritureId);
    enqueue(p.cw.cwId);
    promoted++;
  }

  // 7c. Imports : cwId sans écriture Baloo reliée → à traiter (absorbera
  //     les écritures CSV non reliées, ou créera les ventilations).
  //     Priorité 2 (avant les updates) : nouvelles lignes visibles pour
  //     l'utilisateur, cf. spec priorité 2026-07-15.
  for (const cw of plan.imports) enqueue(cw.cwId);

  // 7b. Updates : seules les écritures à enrichir (signature changée ou
  //     imputation vide) déclenchent un traitement de leur cwId.
  for (const u of plan.updates) {
    if (u.needsDetail) enqueue(u.cw.cwId);
  }

  // 7c-bis. Agrégats legacy : un cwId déjà relié+imputé (donc needsDetail
  //   faux) mais dont des « ventilations détachées » (écritures non reliées
  //   de même pièce, ou même date+type+intitulé) traînent encore. Sans ça,
  //   un agrégat créé par l'ancienne sync écriture-grain ne serait jamais
  //   résorbé (il a l'air complet). On force le traitement ventilation ;
  //   une fois les ventilations reliées, plus de détachées → plus de
  //   retraitement (convergence).
  //   Les détachées sont chargées UNE fois et indexées en mémoire : la
  //   comparaison de pièce doit passer par `normalizePieceKey` (casse +
  //   accents, cf. loadVentCandidates), donc pas de filtre SQL par pièce —
  //   et ça économise une requête par ligne du snapshot.
  const detachees = await db
    .prepare(
      `SELECT numero_piece, date_ecriture, type, description FROM ecritures
       WHERE group_id = ? AND comptaweb_ecriture_id IS NULL
         AND status IN ('draft','pending_sync','mirror','divergent')`,
    )
    .all<{ numero_piece: string | null; date_ecriture: string; type: string; description: string }>(groupId);
  const detacheesParPiece = new Set(
    detachees.map((d) => normalizePieceKey(d.numero_piece)).filter((k) => k !== ''),
  );
  const detacheesParContenu = new Set(
    detachees.map((d) => `${d.date_ecriture}|${d.type}|${d.description}`),
  );
  for (const row of snapshot) {
    if (enqueued.has(row.cwId)) continue;
    const pieceKey = normalizePieceKey(row.numeroPiece);
    const loose = pieceKey
      ? detacheesParPiece.has(pieceKey)
      : detacheesParContenu.has(`${row.date}|${row.type}|${row.intitule}`);
    if (loose) enqueue(row.cwId);
  }

  // Troncature au budget : les K premiers sont traités ce cycle, le reste
  // devient `remaining` (drainé au prochain cycle, idempotent). Le budget est
  // celui qui RESTE au cycle, pas un budget par exercice : ce que le tour
  // précédent a consommé n'est plus disponible ici.
  const toProcess = detailQueue.slice(0, budgetDetail);
  const remaining = detailQueue.length - toProcess.length;

  // 7d. Phase 1 — pré-fetch des détails en parallèle (pool borné). Le HTTP
  // CW est le coût dominant ; on le parallélise, mais PAS les writes BDD.
  // Cache : cwId → détail OK ; les échecs sont marqués et re-throwés en
  // phase 2 (→ resolveVentilations les catch → écriture laissée intacte).
  const detailCache = new Map<number, EcritureDetail>();
  // Map (pas Set) : on garde la raison ORIGINALE de l'échec pour la
  // re-throw en phase 2, sinon resolveVentilations logue un 2e message
  // générique dans /admin/errors qui masque la vraie cause (cf. revue
  // finale feat/sync-robuste).
  const detailFailed = new Map<number, unknown>();
  const settled = await mapWithConcurrency(
    toProcess,
    DETAIL_FETCH_CONCURRENCY,
    (cwId) => resolvers.scrapeDetail(cwId),
  );
  settled.forEach((r, i) => {
    const cwId = toProcess[i];
    if (r.status === 'fulfilled') detailCache.set(cwId, r.value);
    else {
      detailFailed.set(cwId, r.reason);
      logError('sync-cycle', 'scrapeEcritureDetail failed (pool)', r.reason, { cwId });
    }
  });
  detailFetches = toProcess.length; // fetch réseau tentés ce cycle

  // Resolvers de phase 2 : scrapeDetail lit le cache (aucun réseau ; un
  // échec de phase 1 est re-throwé pour être neutralisé proprement).
  const cachedResolvers: Resolvers = {
    ...resolvers,
    scrapeDetail: async (cwId: number) => {
      if (detailFailed.has(cwId)) {
        const reason = detailFailed.get(cwId);
        throw reason instanceof Error ? reason : new Error(String(reason));
      }
      const d = detailCache.get(cwId);
      if (d) return d;
      return resolvers.scrapeDetail(cwId); // filet (ne devrait pas arriver)
    },
  };

  // Phase 2 — application séquentielle (writes BDD non concurrents).
  for (const cwId of toProcess) {
    const row = snapByCwId.get(cwId);
    if (!row) continue;
    const counts = await processCwEcriture(db, groupId, metaFromSnapshot(row), cachedResolvers, now);
    // detailFetched compté en phase 1 : ne pas ré-additionner counts.detailFetched.
    updatedMirror += counts.updated;
    imported += counts.created;
    supprimeeCw += counts.orphaned;
  }

  // 7e. Deletions (cwId disparu de CW, dans la plage) → supprimee_cw.
  for (const ecritureId of plan.deletions) {
    await db
      .prepare(`UPDATE ecritures SET status = 'supprimee_cw', updated_at = ? WHERE id = ?`)
      .run(now, ecritureId);
    supprimeeCw++;
  }

  // 7e. Suggestions de lien (match contenu ambigu).
  for (const s of plan.suggestions) {
    const created = await upsertSuggestion(db, {
      groupId,
      ecritureId: s.ecritureId,
      cwEcritureId: s.cw.cwId,
      cwNumeroPiece: s.cw.numeroPiece,
      cwMontantCents: s.cw.montantCents,
      cwDate: s.cw.date,
      cwIntitule: s.cw.intitule,
    });
    if (created) suggestionsCreated++;
  }

  const horsJournal = (draftsResult.ecrituresComptables ?? []).filter((c) => !snapByCwId.has(c.id));
  let lecturesHorsJournal = Math.max(0, budgetDetail - detailFetches);
  const horsJournalRes = await importEcrituresHorsJournal(db, { groupId }, horsJournal, {
    disponible: () => lecturesHorsJournal > 0,
    ventiler: async (c, type) => {
      lecturesHorsJournal--;
      detailFetches++;
      await processCwEcriture(db, groupId, metaHorsJournal(c, type), resolvers, now);
    },
  });
  promoted += horsJournalRes.promoted;
  imported += horsJournalRes.created;

  return {
    promoted,
    newDrafts,
    updatedMirror,
    supprimeeCw,
    imported,
    suggestionsCreated,
    detailFetches,
    remaining: remaining + horsJournalRes.reportees,
    warnings: draftsWarnings,
  };
}

/**
 * Exercices actifs du groupe : le select de Comptaweb (la session `default`
 * suffit — son propre contexte n'importe pas pour LIRE la liste) croisé avec le
 * réglage `dernier_exercice_clos` du groupe.
 */
export async function decouvrirExercices(groupId: string): Promise<ExerciceActif[]> {
  const [groupe, page] = await Promise.all([
    getGroupe({ groupId }),
    withAutoReLogin((cfg) => fetchExercices(cfg)),
  ]);
  const calcul = exercicesActifs({
    exercicesCw: page.options,
    dernierExerciceClos: groupe?.dernier_exercice_clos ?? null,
  });
  // Un exercice courant absent de CW se signale, mais ne fait pas tomber le
  // cycle : l'exercice précédent, lui, reste synchronisable.
  if (calcul.avertissement) {
    logError('sync-cycle', 'exercice_courant_absent', null, {
      groupId,
      message: calcul.avertissement,
    });
  }
  return calcul.actifs;
}

// ============================================================================
// runSyncCycle
// ============================================================================

export async function runSyncCycle(
  db: DbWrapper,
  groupId: string,
  opts: SyncCycleOptions,
): Promise<SyncCycleResult> {
  const nowFn = opts.now ?? (() => Date.now());
  const startMs = nowFn();
  const startedAt = new Date(startMs).toISOString();
  const scope: SyncScope = opts.scope ?? 'recent';

  const empty = (over: Partial<SyncCycleResult>): SyncCycleResult => ({
    sync_run_id: '',
    status: 'skipped',
    promoted_to_mirror: 0,
    new_drafts: 0,
    updated_drafts: 0,
    divergent_detected: 0,
    updated_mirror: 0,
    supprimee_cw_detected: 0,
    imported_from_cw: 0,
    link_suggestions_created: 0,
    detail_fetches: 0,
    remaining: 0,
    exercices: [],
    scope,
    duration_ms: 0,
    caisse: null,
    ...over,
  });

  // 1. Throttle + verrou
  const skip = await shouldSkip(db, groupId, opts.force === true, startMs);
  if (skip.skip) return empty({ skipped_reason: skip.reason });

  // 2. INSERT sync_runs(running)
  const syncRunId = await nextIdOn(db, 'SYNC', { tables: ['sync_runs'] });
  await db
    .prepare(
      `INSERT INTO sync_runs (id, group_id, started_at, status, trigger, scope, created_at)
       VALUES (?, ?, ?, 'running', ?, ?, ?)`,
    )
    .run(syncRunId, groupId, startedAt, opts.trigger, scope, startedAt);

  try {
    // Exercices à couvrir. Un `loadConfig` injecté (tests, appels legacy) impose
    // une session unique : on ne découvre rien et on ne fait qu'un tour, comme
    // avant ADR-039.
    const loadPourExercice = opts.loadConfigPourExercice ?? defaultLoadConfigPourExercice;
    const exercices = opts.exercices ?? (opts.loadConfig ? null : await decouvrirExercices(groupId));

    // Le plus récent d'abord — c'est l'ordre rendu par `exercicesActifs`, et
    // celui de la priorité : la rentrée avant la clôture de l'exercice passé.
    const tours = exercices
      ? exercices.map((e) => ({
          code: e.code,
          cwId: e.cwId as number | null,
          bornes: { debut: e.debut, fin: e.fin } as { debut: string; fin: string } | null,
          ouvrirSession: () => loadPourExercice(e.cwId),
        }))
      : [
          {
            code: null as string | null,
            cwId: null as number | null,
            bornes: null as { debut: string; fin: string } | null,
            ouvrirSession: opts.loadConfig ?? defaultLoadConfig,
          },
        ];

    let budgetRestant = opts.maxDetailFetches ?? MAX_DETAIL_FETCHES_PER_CYCLE;
    let promoted = 0;
    let newDrafts = 0;
    let updatedMirror = 0;
    let supprimeeCw = 0;
    let imported = 0;
    let suggestionsCreated = 0;
    let detailFetches = 0;
    let remaining = 0;
    let reussis = 0;
    const codesCouverts: string[] = [];
    const avertissements: string[] = [];
    const echecs: unknown[] = [];
    // Session du premier exercice synchronisé (le plus récent) : la caisse se
    // lit dans celle-ci, sans second login.
    let sessionCaisse: ComptawebConfig | null = null;

    for (const tour of tours) {
      // Un tour complet, session comprise : rejouable tel quel après avoir jeté
      // une session morte. `budgetRestant` est lu à l'appel, donc toujours à jour.
      let sessionTour: ComptawebConfig | null = null;
      const lancerTour = async () =>
        syncUnExercice({
          db,
          groupId,
          config: (sessionTour = await tour.ouvrirSession()),
          budgetDetail: budgetRestant,
          opts,
          bornes: tour.bornes,
          now: currentTimestamp(),
          syncRunId,
        });

      try {
        let c: CompteursExercice;
        try {
          c = await lancerTour();
        } catch (err) {
          // Comptaweb peut invalider une session AVANT son TTL. Le cookie mort
          // resterait alors en cache et ferait échouer CET exercice à chaque
          // cycle, derrière un simple avertissement — le genre de panne muette
          // qui a déjà duré des semaines ici (scan de brouillons, 2026-09-05).
          // On jette la session et on rejoue le tour UNE seule fois :
          // `loadConfigPourExercice` refait login + bascule + confirmation.
          if (!(err instanceof ComptawebSessionExpiredError) || tour.cwId === null) throw err;
          clearStoredSession(String(tour.cwId));
          logError('sync-cycle', 'session_exercice_invalidee', err, {
            groupId,
            syncRunId,
            exercice: tour.code,
          });
          c = await lancerTour();
        }
        // Budget partagé : ce que ce tour a consommé n'est plus disponible pour
        // le suivant. Le `remaining` cumulé assure le drainage au cycle d'après.
        budgetRestant = Math.max(0, budgetRestant - c.detailFetches);
        promoted += c.promoted;
        newDrafts += c.newDrafts;
        updatedMirror += c.updatedMirror;
        supprimeeCw += c.supprimeeCw;
        imported += c.imported;
        suggestionsCreated += c.suggestionsCreated;
        detailFetches += c.detailFetches;
        remaining += c.remaining;
        avertissements.push(...c.warnings);
        reussis++;
        sessionCaisse ??= sessionTour;
        if (tour.code) codesCouverts.push(tour.code);
      } catch (err) {
        // Un exercice en échec (session, bascule refusée, scrape) ne doit pas
        // emporter l'autre : pendant la clôture les deux se jouent en
        // parallèle, et une clôture en cours bloquerait la rentrée (ADR-039).
        const message = err instanceof Error ? err.message : String(err);
        avertissements.push(tour.code ? `exercice ${tour.code} : ${message}` : message);
        echecs.push(err);
        logError('sync-cycle', 'exercice_en_echec', err, {
          groupId,
          syncRunId,
          exercice: tour.code,
        });
      }
    }

    // Aucun tour n'a abouti : c'est l'échec du cycle, pas un avertissement.
    // Sans ça, un Comptaweb injoignable passerait pour un run « ok » n'ayant
    // rien fait — et l'UI afficherait « à jour ».
    if (tours.length > 0 && reussis === 0) throw echecs[0];
    if (tours.length === 0) {
      avertissements.push('aucun exercice actif dans Comptaweb — rien à synchroniser');
    }

    // 7 bis. Caisse (#61) : Comptaweb est aussi la source de vérité de la
    // caisse. Mouvements et solde CW sont relevés dans le même cycle, avec la
    // session du premier exercice synchronisé. Un échec caisse n'emporte pas
    // le cycle banque : il est consigné à part (sync_runs.caisse_error,
    // `caisse` du résultat) et journalisé.
    let caisse: SyncCaisseOutcome | null = null;
    if (sessionCaisse) {
      const syncCaisse =
        opts.syncCaisse ??
        (async (g: string, cfg: ComptawebConfig) =>
          syncCaisseFromComptaweb(g, await resolveCaisseId(cfg), cfg));
      try {
        const r = await syncCaisse(groupId, sessionCaisse);
        caisse = {
          status: 'ok',
          solde_comptaweb_cents: r.soldeComptaweb,
          solde_baloo_cents: r.soldeBaloo,
          stats: r.stats,
        };
      } catch (err) {
        caisse = { status: 'failed', error_message: err instanceof Error ? err.message : String(err) };
        // Visible aussi de qui ne lit que le run (sync_status, error_message).
        avertissements.push(`caisse non synchronisée : ${caisse.error_message}`);
        logError('sync-cycle', 'caisse_en_echec', err, { groupId, syncRunId });
      }
    }

    // 8. Détection stale (warning, pas erreur)
    const staleCount = await detectStalePendingSync(db, groupId, startMs);
    if (staleCount > 0) {
      logError('sync-cycle', 'stale_pending_sync', null, { groupId, syncRunId, count: staleCount });
    }
    const warnings = [
      ...avertissements,
      ...(staleCount > 0 ? [`${staleCount} pending_sync stales > 1h`] : []),
    ];
    const warningMessage = warnings.length > 0 ? warnings.join(' — ') : null;

    const endMs = nowFn();
    const durationMs = endMs - startMs;
    const finishedAt = new Date(endMs).toISOString();

    // 9. UPDATE sync_runs(ok, counts)
    await db
      .prepare(
        `UPDATE sync_runs SET
           finished_at = ?, status = 'ok',
           promoted_to_mirror = ?, new_drafts = ?, updated_drafts = 0,
           divergent_detected = 0,
           updated_mirror = ?, supprimee_cw_detected = ?, imported_from_cw = ?,
           link_suggestions_created = ?, detail_fetches = ?, remaining = ?,
           exercices = ?, caisse_solde_cw_cents = ?, caisse_error = ?,
           error_message = ?, duration_ms = ?
         WHERE id = ?`,
      )
      .run(
        finishedAt,
        promoted,
        newDrafts,
        updatedMirror,
        supprimeeCw,
        imported,
        suggestionsCreated,
        detailFetches,
        remaining,
        codesCouverts.join(',') || null,
        caisse?.status === 'ok' ? caisse.solde_comptaweb_cents : null,
        caisse?.status === 'failed' ? caisse.error_message : null,
        warningMessage,
        durationMs,
        syncRunId,
      );

    return {
      sync_run_id: syncRunId,
      status: 'ok',
      promoted_to_mirror: promoted,
      new_drafts: newDrafts,
      updated_drafts: 0,
      divergent_detected: 0,
      updated_mirror: updatedMirror,
      supprimee_cw_detected: supprimeeCw,
      imported_from_cw: imported,
      link_suggestions_created: suggestionsCreated,
      detail_fetches: detailFetches,
      remaining,
      exercices: codesCouverts,
      scope,
      duration_ms: durationMs,
      caisse,
      error_message: warningMessage ?? undefined,
    };
  } catch (err) {
    const endMs = nowFn();
    const durationMs = endMs - startMs;
    const finishedAt = new Date(endMs).toISOString();
    const errorMessage = err instanceof Error ? err.message : String(err);

    await db
      .prepare(
        `UPDATE sync_runs SET finished_at = ?, status = 'failed', error_message = ?, duration_ms = ?
         WHERE id = ?`,
      )
      .run(finishedAt, errorMessage, durationMs, syncRunId);

    logError('sync-cycle', 'runSyncCycle failed', err, { groupId, syncRunId });

    return empty({ sync_run_id: syncRunId, status: 'failed', duration_ms: durationMs, error_message: errorMessage });
  }
}

// ============================================================================
// ensureSyncFresh
// ============================================================================

/**
 * Helper destiné aux tools MCP comptables : si la dernière sync est stale
 * (>15 min), lance un cycle bloquant avant de retourner. Sinon no-op.
 */
export async function ensureSyncFresh(
  db: DbWrapper,
  groupId: string,
  trigger: SyncTrigger,
  opts: Pick<
    SyncCycleOptions,
    | 'loadConfig'
    | 'scrapeListe'
    | 'scrapeRapprochement'
    | 'scanDrafts'
    | 'scrapeDetail'
    | 'resolveActiviteId'
    | 'resolveUniteId'
    | 'resolveCategoryId'
    | 'scope'
    | 'now'
  > = {},
): Promise<void> {
  const status = await getSyncStatus(db, groupId, { now: opts.now });
  if (!status.stale || status.is_running) return;
  await runSyncCycle(db, groupId, { trigger, ...opts });
}
