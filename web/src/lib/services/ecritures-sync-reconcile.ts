// Cœur PUR de la réconciliation Comptaweb (spec 2026-06-01).
//
// `reconcile(snapshot, baloo, opts)` décide — sans BDD ni HTTP — ce que
// le cycle doit faire pour aligner Baloo sur Comptaweb (source de vérité) :
//   - updates    : écritures déjà reliées (clé stable comptaweb_ecriture_id)
//                  → CW écrase les champs comptables (needsDetail si la
//                    signature liste a changé → relire la page détail).
//   - promotions : drafts locaux reliés à une ligne CW par match contenu
//                  CONFIANT (montant+type+date±tol, unique des deux côtés),
//                  borné à l'exercice du snapshot — comme les deletions.
//                  Jamais une ligne d'un brouillon ventilé (#192).
//   - deletions  : écritures reliées, dans la plage couverte (ids ET exercice
//                  du snapshot), absentes du snapshot → supprimee_cw.
//   - imports    : lignes CW jamais matchées → créer en mirror.
//   - suggestions: matches contenu AMBIGUS → lien à confirmer (pas d'auto).
//
// La séparation pur/orchestration permet de tester toute la logique de
// décision sur des données en mémoire (cf. ecritures-sync-reconcile.test.ts).

export type EcritureType = 'depense' | 'recette';

/** Une ligne de la liste CW scrapée, enrichie de sa signature. */
export interface CwSnapshotRow {
  cwId: number;
  numeroPiece: string;
  date: string; // ISO YYYY-MM-DD
  type: EcritureType;
  montantCents: number;
  intitule: string;
  modeTransaction: string;
  categorieTiers: string;
  /** hash stable des champs liste — comparé à ecritures.cw_signature. */
  signature: string;
}

/** Une écriture Baloo candidate à la réconciliation. */
export interface BalooRow {
  id: string;
  status: string;
  comptawebEcritureId: number | null;
  amountCents: number;
  type: EcritureType;
  dateEcriture: string; // ISO YYYY-MM-DD
  cwSignature: string | null;
  /**
   * Vrai si l'écriture a au moins une imputation posée (activité, unité ou
   * catégorie). Si false, on force la relecture du détail même à signature
   * inchangée — sinon une écriture jamais enrichie (ou enrichie par un
   * scraper cassé) resterait définitivement sans imputation.
   */
  hasImputation: boolean;
  /**
   * Vrai si l'écriture Comptaweb n'est pas dans le journal /recettedepense
   * (saisie par une autre structure, lue dans le rapprochement) : jamais
   * « disparue du journal », donc exclue de la détection supprimee_cw.
   */
  horsJournal?: boolean;
  /**
   * Groupe de ventilation d'un brouillon éclaté. Une LIGNE de ce groupe n'est
   * pas un mouvement bancaire : elle n'est jamais promue seule par match
   * contenu, sinon une écriture miroir entre dans le groupe d'un brouillon et
   * `ventiler_ecriture` ne peut plus le refaire (#192).
   */
  ventilationGroupId?: string | null;
}

export interface ReconcilePlan {
  /** écriture déjà reliée présente dans CW → réaligner. */
  updates: { ecritureId: string; cw: CwSnapshotRow; needsDetail: boolean }[];
  /** draft promu en mirror (match contenu unique/confiant). */
  promotions: { ecritureId: string; cw: CwSnapshotRow }[];
  /** écriture reliée, dans la plage couverte, absente de CW → supprimee_cw. */
  deletions: string[];
  /** ligne CW jamais matchée → créer en mirror. */
  imports: CwSnapshotRow[];
  /** match contenu ambigu → suggestion de lien à confirmer. */
  suggestions: { ecritureId: string; cw: CwSnapshotRow }[];
}

export interface ReconcileOptions {
  /** tolérance en jours sur l'écart de date pour le match contenu des drafts. */
  dateToleranceDays: number;
}

/**
 * Clé de comparaison d'un n° de pièce, insensible à la casse et aux accents.
 *
 * Le même n° de pièce arrive dans Baloo sous DEUX casses différentes selon la
 * porte d'entrée : l'import CSV le passe en MAJUSCULES (`comptaweb-import.ts`
 * upper-case la pièce pour grouper les lignes d'une même écriture), la sync
 * miroir écrit la casse réelle lue sur CW. Toute comparaison brute (`=`) rate
 * donc l'absorption de la copie CSV et crée un doublon.
 *
 * Le repli doit se faire en JS, pas en SQL : `lower()` SQLite ne replie que
 * l'ASCII, donc « PC25- 01 À 05 » ≠ « pc25- 01 à 05 » resterait non matché.
 *
 * Vu le bug : 2026-07-28, 11 paires de doublons en prod (import CSV du
 * 2026-04-19 + première sync miroir du 2026-06-01).
 */
export function normalizePieceKey(piece: string | null | undefined): string {
  return (piece ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * Signature stable des champs LISTE d'une écriture CW. Sert à décider de
 * l'enrichissement détail incrémental : si la signature stockée
 * (`ecritures.cw_signature`) diffère de celle recalculée, c'est que CW a
 * changé un champ visible → on relit la page détail. Doit être déterministe
 * et identique côté cycle (recalcul) et côté stockage (au moment de l'update).
 */
export function computeCwSignature(fields: {
  date: string;
  type: string;
  montantCents: number;
  intitule: string;
  numeroPiece: string;
  modeTransaction: string;
  categorieTiers: string;
}): string {
  return [
    fields.date,
    fields.type,
    String(fields.montantCents),
    fields.intitule,
    fields.numeroPiece,
    fields.modeTransaction,
    fields.categorieTiers,
  ].join('|');
}

// ============================================================================
// Réconciliation au grain VENTILATION (ADR-035, correctifs granularité)
// ============================================================================
//
// Une écriture CW porte N ventilations ; côté Baloo le grain est la
// ventilation (1 écriture Baloo = 1 ventilation). `reconcileVentilations`
// aligne les ventilations CW d'UNE écriture sur les écritures Baloo
// candidates (déjà reliées à ce cwId, + écritures non reliées matchées par
// contenu, ex. issues de l'import CSV).

export interface ResolvedVentilation {
  montantCents: number;
  categoryId: string | null;
  activiteId: string | null;
  uniteId: string | null;
}

export interface VentCandidate {
  id: string;
  amountCents: number;
  /** true si l'écriture est déjà reliée à CE cwId (comptaweb_ecriture_id == cwId). */
  linkedToThisCw: boolean;
  /** A une pièce attachée (justif / dépôt / remboursement). Sert à choisir la
   *  copie canonique à GARDER en cas de doublon (on préserve l'enrichie). */
  hasAttachment?: boolean;
  /** A une imputation (catégorie / unité / activité) posée. */
  hasImputation?: boolean;
}

export interface VentilationPlan {
  /** ventilation existante côté Baloo → mettre à jour (lier + imputation). */
  updates: { ecritureId: string; vent: ResolvedVentilation }[];
  /** ventilation sans équivalent Baloo → créer. */
  creates: ResolvedVentilation[];
  /** écriture reliée à ce cwId ne correspondant à AUCUNE ventilation
   *  (ex. agrégat erroné, ou ventilation supprimée dans CW) → supprimee_cw. */
  orphans: string[];
}

/**
 * Priorité à GARDER en cas de doublon (montant égal, plus de candidats que de
 * ventilations) : on conserve la copie la plus ENRICHIE — pièce attachée
 * d'abord (justif/dépôt/remb), puis imputation, puis lien CW existant. Évite
 * de jeter la copie qui porte le justificatif au profit d'un doublon nu.
 */
function canonicalRank(c: VentCandidate): number {
  return (c.hasAttachment ? 4 : 0) + (c.hasImputation ? 2 : 0) + (c.linkedToThisCw ? 1 : 0);
}

/**
 * Apparie les ventilations CW d'une écriture aux écritures Baloo candidates,
 * par montant (clé naturelle : au sein d'une écriture les ventilations ont
 * des montants généralement distincts).
 *
 * Dédoublonnage : s'il y a PLUS de candidats d'un montant que de ventilations
 * de ce montant, on garde les N plus enrichis (N = nb de ventilations) et
 * l'excédent devient orphelin (doublon — ex. une écriture issue de l'import
 * CSV NON reliée + sa jumelle créée par une ancienne sync, toutes deux pour la
 * même ventilation CW). Une écriture non reliée d'un montant ÉTRANGER aux
 * ventilations n'est PAS touchée (ce n'était pas une ventilation de ce cwId).
 */
export function reconcileVentilations(
  ventilations: ResolvedVentilation[],
  candidates: VentCandidate[],
): VentilationPlan {
  const plan: VentilationPlan = { updates: [], creates: [], orphans: [] };
  const consumed = new Set<string>();

  // Ventilations groupées par montant (file ordonnée par montant).
  const ventsByAmount = new Map<number, ResolvedVentilation[]>();
  for (const v of ventilations) {
    const list = ventsByAmount.get(v.montantCents) ?? [];
    list.push(v);
    ventsByAmount.set(v.montantCents, list);
  }
  // Candidats groupés par montant.
  const candsByAmount = new Map<number, VentCandidate[]>();
  for (const c of candidates) {
    const list = candsByAmount.get(c.amountCents) ?? [];
    list.push(c);
    candsByAmount.set(c.amountCents, list);
  }

  const leftoverVents: ResolvedVentilation[] = [];

  // Passe 1 — par MONTANT : garde les N candidats les plus enrichis (N = nb de
  // ventilations de ce montant), apparie-les ; l'excédent = doublons → orphelins.
  for (const [amount, vents] of ventsByAmount) {
    const cands = (candsByAmount.get(amount) ?? [])
      .slice()
      .sort((a, b) => canonicalRank(b) - canonicalRank(a)); // plus enrichi d'abord
    const keep = cands.slice(0, vents.length);
    keep.forEach((c, i) => {
      consumed.add(c.id);
      plan.updates.push({ ecritureId: c.id, vent: vents[i] });
    });
    // Ventilations de ce montant sans candidat → passe 2 / création.
    for (let i = keep.length; i < vents.length; i++) leftoverVents.push(vents[i]);
    // Candidats excédentaires de ce montant = doublons → orphelins.
    for (const c of cands.slice(vents.length)) {
      consumed.add(c.id);
      plan.orphans.push(c.id);
    }
  }

  // Passe 2 — appariement AGNOSTIQUE au montant : ventilations restantes ↔
  // candidats déjà RELIÉS non consommés. Gère un changement de montant côté CW
  // (sinon : faux delete+create). On ne pioche pas d'écriture non reliée.
  const freeLinked = candidates.filter((c) => c.linkedToThisCw && !consumed.has(c.id));
  for (const v of leftoverVents) {
    const pick = freeLinked.find((c) => !consumed.has(c.id));
    if (pick) {
      consumed.add(pick.id);
      plan.updates.push({ ecritureId: pick.id, vent: v });
    } else {
      plan.creates.push(v);
    }
  }

  // Candidats reliés à ce cwId mais non consommés = orphelins (agrégat, ou
  // ventilation disparue de CW). Les non-reliés non consommés (montant étranger
  // aux ventilations) sont ignorés (conservatisme).
  for (const c of candidates) {
    if (consumed.has(c.id)) continue;
    if (c.linkedToThisCw) plan.orphans.push(c.id);
  }

  return plan;
}

function daysBetween(a: string, b: string): number {
  const da = Date.parse(a + 'T00:00:00Z');
  const db = Date.parse(b + 'T00:00:00Z');
  if (Number.isNaN(da) || Number.isNaN(db)) return Number.POSITIVE_INFINITY;
  return Math.abs(Math.round((da - db) / 86_400_000));
}

/** Année de début de l'exercice SGDF (01/09 → 31/08) d'une date ISO. */
function exerciceStartYear(isoDate: string): number {
  const year = Number(isoDate.slice(0, 4));
  const month = Number(isoDate.slice(5, 7));
  return month >= 9 ? year : year - 1;
}

/**
 * Diff snapshot CW ↔ écritures Baloo. Voir en-tête de fichier pour la
 * sémantique de chaque sortie.
 *
 * `snapshot` = écritures CW de la fenêtre scrapée. Une suppression n'est
 * affirmée que pour une écriture Baloo dont le `comptawebEcritureId` tombe
 * dans `[min(cwId), max(cwId)]` ET dont la date tombe dans l'exercice couvert
 * par le snapshot. Comptaweb ne liste que l'exercice du contexte de session,
 * mais ses ids entrelacent les exercices pendant la clôture (septembre : on
 * saisit l'ancien et le nouveau) — la plage d'ids seule attrapait des
 * écritures de l'autre exercice, jamais listées (cas 2026-09-11).
 */
export function reconcile(
  snapshot: CwSnapshotRow[],
  baloo: BalooRow[],
  opts: ReconcileOptions,
): ReconcilePlan {
  const plan: ReconcilePlan = {
    updates: [],
    promotions: [],
    deletions: [],
    imports: [],
    suggestions: [],
  };

  // Plage couverte : par id stable, bornée à l'exercice des dates listées.
  const ids = snapshot.map((r) => r.cwId);
  const hasRange = ids.length > 0;
  const minId = hasRange ? Math.min(...ids) : 0;
  const maxId = hasRange ? Math.max(...ids) : 0;
  const dates = snapshot.map((r) => r.date).sort();
  const minDate = hasRange ? `${exerciceStartYear(dates[0])}-09-01` : '';
  const maxDate = hasRange ? `${exerciceStartYear(dates[dates.length - 1]) + 1}-08-31` : '';

  const snapByCwId = new Map<number, CwSnapshotRow>();
  for (const row of snapshot) snapByCwId.set(row.cwId, row);

  // Lignes CW consommées par un match (stable ou promotion) → exclues de l'import.
  const consumedCwIds = new Set<number>();
  // cwIds impliqués dans une suggestion ambiguë → ni import ni promotion.
  const ambiguousCwIds = new Set<number>();

  // 1. Match par clé stable (mirror / pending_sync / divergent reliés).
  for (const row of baloo) {
    if (row.comptawebEcritureId == null) continue;
    const cw = snapByCwId.get(row.comptawebEcritureId);
    if (cw) {
      consumedCwIds.add(cw.cwId);
      plan.updates.push({
        ecritureId: row.id,
        cw,
        needsDetail: row.cwSignature !== cw.signature || !row.hasImputation,
      });
    } else if (
      hasRange &&
      !row.horsJournal &&
      row.comptawebEcritureId >= minId &&
      row.comptawebEcritureId <= maxId &&
      row.dateEcriture >= minDate &&
      row.dateEcriture <= maxDate
    ) {
      // Reliée, dans la plage couverte (ids + exercice), absente, ET pas
      // hors journal → vraie suppression.
      plan.deletions.push(row.id);
    }
    // Sinon (hors plage) : intouchée.
  }

  // 2. Match contenu des drafts (sans clé stable) contre les lignes CW
  //    encore libres. Garde-fou unicité : on ne promeut que si exactement
  //    une paire (1 draft ↔ 1 cw) correspond au critère.
  const drafts = baloo.filter(
    (r) => r.status === 'draft' && r.comptawebEcritureId == null && !r.ventilationGroupId,
  );
  const freeCw = snapshot.filter((c) => !consumedCwIds.has(c.cwId));

  // Le match de contenu ne franchit PAS la frontière d'exercice. La tolérance
  // de date est absolue (`daysBetween`), donc un brouillon du 30/08 et une
  // ligne CW du 02/09, de même montant et même type, s'apparieraient — alors
  // qu'ils vivent dans deux exercices différents. Depuis qu'un cycle lit les
  // deux exercices actifs (ADR-039), ce cas se présente réellement, et
  // précisément pendant la clôture (fenêtre 29/08–03/09). Un faux
  // `comptaweb_ecriture_id` posé là se défait mal.
  // On réutilise les bornes des suppressions (`minDate` / `maxDate`) : la
  // tolérance reste pleinement active À L'INTÉRIEUR de l'exercice lu, bornes
  // comprises.
  const matchesCriteria = (d: BalooRow, c: CwSnapshotRow): boolean =>
    d.amountCents === c.montantCents &&
    d.type === c.type &&
    d.dateEcriture >= minDate &&
    d.dateEcriture <= maxDate &&
    daysBetween(d.dateEcriture, c.date) <= opts.dateToleranceDays;

  for (const d of drafts) {
    const cwCandidates = freeCw.filter((c) => matchesCriteria(d, c) && !ambiguousCwIds.has(c.cwId));
    if (cwCandidates.length === 0) continue;
    if (cwCandidates.length > 1) {
      // Draft ambigu côté CW.
      for (const c of cwCandidates) {
        plan.suggestions.push({ ecritureId: d.id, cw: c });
        ambiguousCwIds.add(c.cwId);
      }
      continue;
    }
    const c = cwCandidates[0];
    // Vérifie l'unicité de l'autre côté : combien de drafts visent cette ligne CW ?
    const draftsForC = drafts.filter((dd) => matchesCriteria(dd, c));
    if (draftsForC.length > 1) {
      // Plusieurs drafts pour une même ligne CW → ambigu.
      for (const dd of draftsForC) plan.suggestions.push({ ecritureId: dd.id, cw: c });
      ambiguousCwIds.add(c.cwId);
      continue;
    }
    // 1 ↔ 1 : promotion confiante.
    plan.promotions.push({ ecritureId: d.id, cw: c });
    consumedCwIds.add(c.cwId);
  }

  // 3. Import : lignes CW jamais matchées (ni stable, ni promotion, ni
  //    suggestion ambiguë).
  for (const c of snapshot) {
    if (consumedCwIds.has(c.cwId)) continue;
    if (ambiguousCwIds.has(c.cwId)) continue;
    plan.imports.push(c);
  }

  return plan;
}
