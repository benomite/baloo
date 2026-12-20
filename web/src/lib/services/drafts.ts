import { getDb, type DbWrapper } from '../db';
import { nextId, currentTimestamp } from '../ids';
import { logError } from '../log';
import { ensureComptawebEnv } from '../comptaweb/env-loader';
import {
  withAutoReLogin,
  withComptaweb,
  listRapprochementBancaire,
  createEcriture,
  ComptawebSessionExpiredError,
} from '../comptaweb';
import { resoudreExercicePourDate } from './exercice-pour-ecriture';
import { exerciceCodeForDate } from './exercices-affichage';
import { lookupReferentielCwId } from '../comptaweb/sync-referentiels-logic';
import type {
  EcritureBancaireNonRapprochee,
  EcritureComptableNonRapprochee,
  SousLigneDsp2,
  CreateEcritureInput,
} from '../comptaweb';
import type { ComptawebConfig } from '../comptaweb/types';
import { planLineHeal, type ExistingLineDraft } from './drafts-line-reconcile';
import { purgeRejetsPourEcriture } from './inbox-rejets';
import { buildCwInputFromPayload } from './ecritures-create-cw-adapter';
import { imputationTransfert, ACTIVITE_TRANSFERT_DEFAUT } from './transfert-interne-ventilation';
import type { ModeTransfert } from '../types';

ensureComptawebEnv();

export interface DraftsContext {
  groupId: string;
}

interface Candidate {
  ligneBancaireId: number;
  sousLigneIndex: number | null;
  dateOperation: string;
  montantCentimes: number;
  intituleParent: string;
  libelProposal: string;
}

function cleanLabel(label: string): string {
  return label.replace(/\s+\d{6,}\b/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
}

function inferComptawebModeId(intitule: string): number | null {
  const s = intitule.toUpperCase();
  if (s.startsWith('VIR ') || s.includes(' VIR ') || s.includes('VIREMENT') || s.includes('VIR DE ')) return 1;
  if (s.includes('PAIEMENT C. PROC') || s.includes('CARTE PROCUREMENT')) return 9;
  if (s.includes('PAIEMENT PAR CB') || s.includes('CARTE BANCAIRE')) return 3;
  return null;
}

// Code carte procurement visible dans les intitulés "PAIEMENT C. PROC XXXX".
// Les CB classiques n'ont pas d'identifiant dans l'intitulé bancaire, d'où
// pas de regex pour elles ici (sélection manuelle dans le form).
function extractCarteProcCode(intitule: string): string | null {
  const m = intitule.toUpperCase().match(/PAIEMENT C\. PROC\s+([A-Z0-9]{6,})/);
  return m ? m[1] : null;
}

// Candidats d'UNE ligne bancaire : un par sous-ligne DSP2 si présentes
// (grain réel de la dépense), sinon un seul pour la ligne entière. Ces deux
// formes sont MUTUELLEMENT EXCLUSIVES — cf. `drafts-line-reconcile.ts` pour la
// réconciliation quand la ventilation DSP2 d'une ligne change entre scrapes.
function candidatesForLine(l: EcritureBancaireNonRapprochee): Candidate[] {
  if (l.sousLignes.length > 0) {
    return l.sousLignes.map((sl: SousLigneDsp2, idx: number) => ({
      ligneBancaireId: l.id,
      sousLigneIndex: idx,
      dateOperation: l.dateOperation,
      montantCentimes: sl.montantCentimes,
      intituleParent: l.intitule,
      libelProposal: cleanLabel(sl.commercant),
    }));
  }
  return [
    {
      ligneBancaireId: l.id,
      sousLigneIndex: null,
      dateOperation: l.dateOperation,
      montantCentimes: l.montantCentimes,
      intituleParent: l.intitule,
      libelProposal: cleanLabel(l.intitule),
    },
  ];
}

// Recale le sens (type) + justif_attendu sur TOUTES les lignes du groupe de
// ventilation (self-heal). Sans `vg` (ligne non ventilée) → ne touche que
// `headId`. Ne touche QUE type + justif_attendu (identité bancaire/imputation
// /liens intacts), et seulement les lignes `draft` pas encore dans CW.
export async function correctGroupDraftType(
  db: DbWrapper,
  groupId: string,
  headId: string,
  vg: string | null,
  type: 'depense' | 'recette',
  justifAttendu: number,
): Promise<void> {
  const ts = currentTimestamp();
  if (vg) {
    await db
      .prepare(
        `UPDATE ecritures SET type = ?, justif_attendu = ?, updated_at = ?
          WHERE group_id = ? AND ventilation_group_id = ? AND status = 'draft' AND comptaweb_ecriture_id IS NULL`,
      )
      .run(type, justifAttendu, ts, groupId, vg);
  } else {
    await db
      .prepare(
        `UPDATE ecritures SET type = ?, justif_attendu = ?, updated_at = ?
          WHERE id = ? AND group_id = ? AND status = 'draft' AND comptaweb_ecriture_id IS NULL`,
      )
      .run(type, justifAttendu, ts, headId, groupId);
  }
}

export interface ScanDraftsResult {
  crees: number;
  existants: number;
  supprimes: number;
  // Lignes bancaires ignorées car le paiement est DÉJÀ comptabilisé dans CW
  // via une autre ligne identique (doublon du flux bancaire, ex. DSP2).
  doublons?: number;
  // Drafts NUS dont le type (dépense/recette) a été recalé sur le sens du
  // candidat courant — ex. sous-lignes DSP2 jadis créées à tort en recette
  // avant le fix de signe 2026-07-02.
  corriges?: number;
  // Drafts « ligne entière » DÉJÀ justifiés qui ont pris l'identité de la
  // sous-ligne DSP2 unique apparue depuis (heal en place, cf. planLineHeal).
  promus?: number;
  // Agrégats justifiés supplantés par PLUSIEURS sous-lignes : impossible à
  // trancher sans le trésorier (il doit reventiler), donc signalés, pas touchés.
  supplantes?: string[];
  // Lignes bancaires ignorées car déjà représentées par l'écriture d'un
  // remboursement créée avant sa remontée bancaire (fin d'exercice).
  anticipes?: number;
  // Lignes bancaires rattachées à une écriture annoncée avant elles (#70) :
  // pas de second brouillon.
  rattaches?: number;
  // Lignes bancaires dont le traitement a levé (détail en base via logError) :
  // le balayage continue, mais ces lignes n'ont ni draft créé ni réconciliation.
  lignes_en_erreur?: number;
  // Écritures comptables non rapprochées de CW (dont les transferts hors
  // résultat), transmises telles quelles pour l'import de la sync.
  ecrituresComptables?: EcritureComptableNonRapprochee[];
  erreur?: string;
}

// Écriture de virement d'un remboursement saisie AVANT que sa ligne bancaire
// ne remonte (bouton « Créer l'écriture correspondante », fin d'exercice :
// payé en N, débité en N+1). Quand la ligne arrive, elle n'est pas encore
// rapprochée dans CW → sans cette reconnaissance, le scan en ferait un draft
// en doublon de l'écriture déjà saisie.
export interface EcritureAnticipee {
  id: string;
  // Date de référence du débit attendu : date du virement de la demande liée
  // (l'écriture, elle, est datée de la dernière dépense — souvent des semaines
  // plus tôt), à défaut la date de l'écriture.
  date: string;
  totalCents: number;
}

// Fenêtre entre la date du virement et le débit bancaire.
const ANTICIPEE_JOURS_AVANT = 7;
const ANTICIPEE_JOURS_APRES = 60;

// Candidates : dépense liée à un remboursement, sans ligne bancaire, et pas
// encore rapprochée — soit locale (pas encore dans CW), soit présente parmi
// les écritures CW non rapprochées. Une écriture CW déjà rapprochée ne peut
// plus absorber de ligne (évite qu'un vieux remboursement mirror « mange »
// une nouvelle ligne au même montant).
async function loadEcrituresAnticipees(
  db: DbWrapper,
  groupId: string,
  cwNonRapprochees: Set<number>,
): Promise<EcritureAnticipee[]> {
  // Reconnaissance « confort » : si elle casse, le scan continue sans elle
  // (au pire un draft en doublon, arbitrable) plutôt que de perdre toutes les
  // lignes bancaires du cycle — cf. AGENTS.md « le scan est un balayage ».
  let rows: Array<{ id: string; date: string; status: string; cwId: number | null; totalCents: number }>;
  try {
    rows = await db
      .prepare(
        `SELECT e.id, e.status, e.comptaweb_ecriture_id AS cwId,
                COALESCE(
                  (SELECT MAX(r.date_paiement) FROM remboursements r WHERE r.ecriture_id = e.id),
                  e.date_ecriture) AS date,
                COALESCE(
                  (SELECT SUM(g.amount_cents) FROM ecritures g
                    WHERE g.group_id = e.group_id AND g.ventilation_group_id = e.ventilation_group_id),
                  e.amount_cents) AS totalCents
           FROM ecritures e
          WHERE e.group_id = ? AND e.type = 'depense' AND e.ligne_bancaire_id IS NULL
            AND EXISTS (SELECT 1 FROM remboursements r WHERE r.ecriture_id = e.id)`,
      )
      .all<{ id: string; date: string; status: string; cwId: number | null; totalCents: number }>(groupId);
  } catch (err) {
    logError('drafts-scan', 'écritures anticipées non chargées', err, { groupId });
    return [];
  }
  return rows
    .filter((r) =>
      r.cwId !== null
        ? cwNonRapprochees.has(r.cwId)
        : ['draft', 'pending_cw', 'pending_sync'].includes(r.status),
    )
    .map((r) => ({ id: r.id, date: r.date, totalCents: Math.abs(r.totalCents) }));
}

// Écriture ANNONCÉE (#70) : créée à la main (MCP `create_brouillon_ecriture`)
// avant que sa ligne bancaire n'existe — un chèque déposé, un virement promis.
// Quand la ligne arrive, le scan la rattache à cette écriture au lieu d'en
// faire un second brouillon. Même logique que l'écriture anticipée d'un
// remboursement, mais pour les deux sens, et avec rattachement : la ligne est
// posée sur l'écriture, qui est ensuite reconnue par la clé habituelle
// (ligne, sous_index, libellé brut).
export interface EcritureAnnoncee extends EcritureAnticipee {
  type: 'depense' | 'recette';
  ventilationGroupId: string | null;
}

// Candidates : drapeau `attend_ligne_bancaire`, pas encore de ligne, et pas
// encore rapprochée — locale (brouillon / envoi en cours), ou déjà dans CW
// mais présente parmi ses écritures non rapprochées (une écriture envoyée
// puis promue `mirror` attend toujours sa ligne). Bornée à l'exercice scanné
// quand il est fourni : le brouillon rattaché doit rester visible du scan de
// cet exercice (cf. `ScanDraftsDeps.exercice`).
async function loadEcrituresAnnoncees(
  db: DbWrapper,
  groupId: string,
  cwNonRapprochees: Set<number>,
  bornes: { debut: string; fin: string } | undefined,
): Promise<EcritureAnnoncee[]> {
  type Row = {
    id: string; type: string; status: string; cwId: number | null; date: string;
    vg: string | null; totalCents: number;
  };
  let rows: Row[];
  try {
    rows = await db
      .prepare(
        `SELECT e.id, e.type, e.status, e.comptaweb_ecriture_id AS cwId, e.date_ecriture AS date,
                e.ventilation_group_id AS vg,
                COALESCE(
                  (SELECT SUM(g.amount_cents) FROM ecritures g
                    WHERE g.group_id = e.group_id AND g.ventilation_group_id = e.ventilation_group_id),
                  e.amount_cents) AS totalCents
           FROM ecritures e
          WHERE e.group_id = ? AND e.attend_ligne_bancaire = 1 AND e.ligne_bancaire_id IS NULL
            AND e.type IN ('depense', 'recette')
            ${bornes ? 'AND e.date_ecriture BETWEEN ? AND ?' : ''}
          ORDER BY e.id`,
      )
      .all<Row>(groupId, ...(bornes ? [bornes.debut, bornes.fin] : []));
  } catch (err) {
    // Confort, comme les écritures anticipées : le scan continue sans elles.
    logError('drafts-scan', 'écritures annoncées non chargées', err, { groupId });
    return [];
  }
  const vus = new Set<string>();
  return rows
    .filter((r) =>
      r.cwId !== null
        ? cwNonRapprochees.has(r.cwId)
        : ['draft', 'pending_cw', 'pending_sync'].includes(r.status),
    )
    .filter((r) => {
      // Un groupe de ventilation = une seule écriture annoncée.
      if (!r.vg) return true;
      if (vus.has(r.vg)) return false;
      vus.add(r.vg);
      return true;
    })
    .map((r) => ({
      id: r.id,
      date: r.date,
      totalCents: Math.abs(r.totalCents),
      type: r.type as 'depense' | 'recette',
      ventilationGroupId: r.vg,
    }));
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(toIso.slice(0, 10)) - Date.parse(fromIso.slice(0, 10))) / 86400000);
}

// Pur : l'écriture anticipée que représente une ligne bancaire de dépense
// (même montant, débit dans la fenêtre), hors celles déjà consommées par une
// autre ligne de ce scan. La plus proche en date d'abord.
export function findEcritureAnticipee(
  pool: EcritureAnticipee[],
  dateOperation: string,
  amountAbs: number,
  dejaUtilisees: Set<string>,
): string | null {
  const match = pool
    .filter((e) => !dejaUtilisees.has(e.id) && e.totalCents === amountAbs)
    .map((e) => ({ id: e.id, d: daysBetween(e.date, dateOperation) }))
    .filter((e) => e.d >= -ANTICIPEE_JOURS_AVANT && e.d <= ANTICIPEE_JOURS_APRES)
    .sort((a, b) => Math.abs(a.d) - Math.abs(b.d))[0];
  return match?.id ?? null;
}

export interface ScanDraftsDeps {
  /**
   * Session Comptaweb à utiliser. Côté CW l'exercice est le contexte de la
   * SESSION : le rapprochement bancaire est donc découpé par exercice (rien
   * après le 31/08 en contexte 25/26). La sync passe ici la session de
   * l'exercice qu'elle balaie (ADR-039). Absente, on ouvre la session par
   * défaut comme avant — comportement des appels manuels (`/api/drafts/scan`).
   */
  config?: ComptawebConfig;
  /**
   * Bornes ISO de l'exercice scanné. Fournies, elles limitent le périmètre des
   * brouillons examinés pour une ligne bancaire : les ids de lignes sont
   * RECYCLÉS par Comptaweb entre transactions, et depuis qu'un cycle scanne
   * chaque exercice (ADR-039), un brouillon d'août pourrait être confronté à
   * l'ensemble canonique d'une ligne de septembre portant le même id — puis
   * détruit comme « périmé ». Absentes, le comportement est inchangé.
   */
  exercice?: { debut: string; fin: string };
}

export async function scanDraftsFromComptaweb(
  { groupId }: DraftsContext,
  db: DbWrapper = getDb(),
  deps: ScanDraftsDeps = {},
): Promise<ScanDraftsResult> {
  try {
    const data = deps.config
      ? await listRapprochementBancaire(deps.config)
      : await withAutoReLogin((cfg) => listRapprochementBancaire(cfg));

    // Jumeau déjà comptabilisé dans CW : même contenu exact (date+montant+type
    // +description, la description embarquant la réf de transaction unique →
    // identité fiable) ET relié à CW (comptaweb_ecriture_id non nul). Si présent,
    // la ligne bancaire courante est un DOUBLON du flux (le paiement est déjà
    // saisi via une autre ligne) : ne pas régénérer un draft qui serait aussitôt
    // re-flaggé `agrege_remplace` → boucle d'arbitrage sans fin (bug 2026-06-30,
    // ligne GABORIAUD remontée 2× en DSP2 pour 1 seul paiement réel).
    const findCwAccountedTwin = db.prepare(
      `SELECT id FROM ecritures
        WHERE group_id = ? AND date_ecriture = ? AND amount_cents = ? AND type = ?
          AND description = ? AND description <> ''
          AND comptaweb_ecriture_id IS NOT NULL
        LIMIT 1`,
    );
    const findMode = db.prepare('SELECT id FROM modes_paiement WHERE comptaweb_id = ? LIMIT 1');
    const findCarte = db.prepare(
      "SELECT id FROM cartes WHERE group_id = ? AND code_externe = ? AND statut = 'active' LIMIT 1",
    );
    const insert = db.prepare(
      `INSERT INTO ecritures (
         id, group_id, unite_id, date_ecriture, description, libelle_origine, amount_cents, type,
         category_id, mode_paiement_id, activite_id, numero_piece, status, justif_attendu,
         comptaweb_synced, ligne_bancaire_id, ligne_bancaire_sous_index,
         comptaweb_ecriture_id, carte_id, notes, created_at, updated_at
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL, 'draft', ?, 0, ?, ?, NULL, ?, ?, ?, ?)`,
    );
    // Drafts existants d'une ligne, avec les flags du garde-fou de suppression
    // (statut, lien CW, imputation, pièce attachée) — cf. deleteDraftEcriture.
    // Le périmètre est borné à l'exercice scanné quand la sync le fournit : sans
    // cette borne, un id de ligne recyclé met face à face des brouillons de deux
    // exercices, ce qui casse l'hypothèse « ces brouillons décrivent la même
    // transaction » sur laquelle repose `planStaleLineDrafts`.
    const bornes = deps.exercice;
    const filtreExercice = bornes ? 'AND e.date_ecriture BETWEEN ? AND ?' : '';
    const findLineDrafts = db.prepare(
      `SELECT e.id AS id,
              e.ligne_bancaire_sous_index AS sousIndex,
              e.status AS status,
              e.type AS type,
              e.libelle_origine AS libelleOrigine,
              e.description AS description,
              e.comptaweb_ecriture_id AS cwId,
              e.ventilation_group_id AS ventilationGroupId,
              (CASE WHEN e.category_id IS NOT NULL OR e.unite_id IS NOT NULL OR e.activite_id IS NOT NULL
                    THEN 1 ELSE 0 END) AS hasImput,
              (CASE WHEN EXISTS(SELECT 1 FROM justificatifs j WHERE j.entity_type = 'ecriture' AND j.entity_id = e.id)
                      OR EXISTS(SELECT 1 FROM depots_justificatifs d WHERE d.ecriture_id = e.id)
                      OR EXISTS(SELECT 1 FROM remboursements r WHERE r.ecriture_id = e.id)
                    THEN 1 ELSE 0 END) AS hasAttach
       FROM ecritures e
       WHERE e.group_id = ? AND e.ligne_bancaire_id = ?
         ${filtreExercice}`,
    );
    const deleteStaleDraft = db.prepare(
      `DELETE FROM ecritures WHERE id = ? AND group_id = ? AND status = 'draft'`,
    );
    // Promotion d'un agrégat justifié en sous-ligne (cf. planLineHeal). Heal EN
    // PLACE : l'id ne bouge pas, donc justifs / dépôts / remboursements restent
    // rattachés. `description` ne suit le nouveau libellé brut que si le
    // trésorier ne l'a jamais renommée, et `notes` que si elle est encore celle
    // générée à la création — jamais d'écrasement d'une saisie.
    const promoteAggregate = db.prepare(
      `UPDATE ecritures
          SET ligne_bancaire_sous_index = ?,
              libelle_origine = ?,
              description = CASE WHEN description = libelle_origine THEN ? ELSE description END,
              notes = CASE WHEN notes = ? THEN ? ELSE notes END,
              updated_at = ?
        WHERE id = ? AND group_id = ? AND status = 'draft' AND comptaweb_ecriture_id IS NULL`,
    );
    let crees = 0;
    let existants = 0;
    let supprimes = 0;
    let doublons = 0;
    let corriges = 0;
    let promus = 0;
    let lignesEnErreur = 0;
    let anticipes = 0;
    const supplantes: string[] = [];
    const anticipees = await loadEcrituresAnticipees(
      db,
      groupId,
      new Set((data.ecrituresComptables ?? []).map((c) => c.id)),
    );
    const anticipeesUtilisees = new Set<string>();
    const annoncees = await loadEcrituresAnnoncees(
      db,
      groupId,
      new Set((data.ecrituresComptables ?? []).map((c) => c.id)),
      bornes,
    );
    const annonceesUtilisees = new Set<string>();
    let rattaches = 0;
    // Pose la ligne bancaire sur l'écriture annoncée (toutes les lignes de son
    // groupe de ventilation). `description` n'est jamais touchée ; le libellé
    // brut devient `libelle_origine`, clé de reconnaissance des scans suivants.
    const rattacherAnnoncee = db.prepare(
      `UPDATE ecritures
          SET ligne_bancaire_id = ?, ligne_bancaire_sous_index = ?,
              libelle_origine = COALESCE(libelle_origine, ?),
              attend_ligne_bancaire = 0, updated_at = ?
        WHERE group_id = ? AND ligne_bancaire_id IS NULL
          AND (id = ? OR (ventilation_group_id IS NOT NULL AND ventilation_group_id = ?))`,
    );

    for (const ligne of data.ecrituresBancaires) {
      // Une ligne bancaire qui casse ne doit pas emporter les suivantes : le
      // scan est un balayage, pas une transaction. Sans ce catch, une seule
      // exception (FK résiduelle sur un agrégat, ligne CW malformée…) laissait
      // toutes les lignes suivantes sans drafts, silencieusement.
      try {
        const candidates = candidatesForLine(ligne);

        // 1. Réconciliation : retire les drafts fantômes de la ligne dont le
        //    sous_index n'est plus canonique (ex. draft « ligne entière »
        //    survivant après l'apparition des sous-lignes DSP2 → son montant =
        //    somme des sous-lignes → double comptage). Brouillons NUS seulement
        //    (le garde-fou est dans planLineHeal / planStaleLineDrafts).
        const existingRows = await findLineDrafts.all<{
          id: string; sousIndex: number | null; status: string; type: string;
          libelleOrigine: string | null; description: string;
          cwId: number | null; ventilationGroupId: string | null; hasImput: number; hasAttach: number;
        }>(groupId, ligne.id, ...(bornes ? [bornes.debut, bornes.fin] : []));
        const existing: ExistingLineDraft[] = existingRows.map((r) => ({
          id: r.id,
          sousLigneIndex: r.sousIndex,
          status: r.status,
          comptawebEcritureId: r.cwId,
          hasImputation: r.hasImput === 1,
          hasAttachment: r.hasAttach === 1,
        }));
        const canonical = candidates.map((c) => c.sousLigneIndex);
        const heal = planLineHeal(canonical, existing);
        const staleIds = new Set(heal.toDelete);
        for (const staleId of staleIds) {
          // Le rejet inbox éventuel porte sur une paire qui disparaît avec
          // l'écriture — et sa FK ferait échouer le DELETE.
          await purgeRejetsPourEcriture(db, groupId, staleId);
          await deleteStaleDraft.run(staleId, groupId);
          supprimes++;
        }

        // 1 bis. Agrégat porteur de pièces supplanté par une sous-ligne unique :
        //        il prend l'identité de la sous-ligne au lieu de rester en doublon
        //        (cas ECR-2026-472 / ECR-2026-524, ligne 19130340, 2026-08-17).
        for (const p of heal.toPromote) {
          const cand = candidates.find((c) => c.sousLigneIndex === p.sousLigneIndex);
          const row = existingRows.find((r) => r.id === p.id);
          if (!cand || !row) continue;
          const notesAvant = `Draft généré depuis ligne bancaire ${ligne.id}.`;
          const notesApres = `Draft généré depuis ligne bancaire ${cand.ligneBancaireId} sous-ligne ${p.sousLigneIndex} (intitulé parent: ${cand.intituleParent.slice(0, 80)}).`;
          await promoteAggregate.run(
            p.sousLigneIndex, cand.libelProposal, cand.libelProposal,
            notesAvant, notesApres, currentTimestamp(), p.id, groupId,
          );
          // Refléter la promotion en mémoire : sinon l'étape 2 ne reconnaît pas
          // l'écriture (clé sous_index + libelle_origine) et recrée le doublon
          // qu'on vient justement de résorber.
          if (row.description === row.libelleOrigine) row.description = cand.libelProposal;
          row.sousIndex = p.sousLigneIndex;
          row.libelleOrigine = cand.libelProposal;
          promus++;
        }
        supplantes.push(...heal.toFlag);

        // Écritures encore vivantes de la ligne (hors stales retirés ce cycle).
        const liveRows = existingRows.filter((r) => !staleIds.has(r.id));

        // 2. Création des candidats manquants (clé (ligne, sous_index)).
        for (const c of candidates) {
          const type = c.montantCentimes < 0 ? 'depense' : 'recette';
          const amountAbs = Math.abs(c.montantCentimes);
          // Une entrée d'argent (recette) n'attend pas de justificatif : pas de
          // « à justifier », et au push pas de n° pièce de rattachement bidon.
          const justifAttendu = type === 'recette' ? 0 : 1;
          // Reconnaissance « déjà représentée » par `sous_index + libellé brut`,
          // PAS par le `ligne_bancaire_id` seul (ids CW recyclés entre
          // transactions : bug DEGOMME 2026-07-03, id 19105752 réutilisé,
          // GABORIAUD validé masquait la nouvelle ligne DEGOMME) NI par le
          // montant. Le montant d'un draft bancaire est ÉDITABLE (l'utilisateur
          // corrige les erreurs de relevé — cas LECLERCGENAY 2026-07-04 : banque
          // 217,10, dépense réelle 217,12) : l'inclure dans la clé recréait un
          // doublon dès qu'on corrigeait le montant. `libelle_origine` = libellé
          // bancaire brut figé (== libelProposal à la création), stable, survit au
          // renommage « titre parlant » → seul discriminant fiable des transactions.
          const existingCand = liveRows.find(
            (r) =>
              r.sousIndex === c.sousLigneIndex &&
              (r.libelleOrigine === c.libelProposal || r.description === c.libelProposal),
          );
          if (existingCand) {
            // Self-heal : recale le sens d'un draft LOCAL dont le type ne colle
            // plus au candidat recalculé (cas des sous-lignes DSP2 créées en
            // recette avant le fix de signe 2026-07-02). Sûr même sur un draft
            // imputé/rattaché : le `type` d'une écriture bancaire est 100% généré
            // (jamais éditable à la main), et la correction ne touche QUE
            // type + justif_attendu — imputation, lien dépôt, justifs, montant
            // absolu restent intacts (pas de suppression/recréation, donc rien à
            // réassocier). Seule barrière : ne jamais toucher une écriture déjà
            // matérialisée dans Comptaweb (status ≠ draft ou déjà liée à CW).
            // Exception : un brouillon qualifié en transfert interne (#51) par
            // le trésorier n'est ni dépense ni recette — son type est une
            // saisie, pas un sens bancaire à recaler.
            const corrigeable =
              existingCand.status === 'draft' && existingCand.cwId === null &&
              existingCand.type !== 'transfert_interne';
            if (corrigeable && existingCand.type !== type) {
              // Groupe de ventilation (split manuel) : les N lignes partagent la
              // même sous-ligne bancaire → le sens se recale sur TOUTES, pas
              // seulement sur la ligne reconnue par `.find`.
              await correctGroupDraftType(db, groupId, existingCand.id, existingCand.ventilationGroupId, type, justifAttendu);
              corriges++;
            } else {
              existants++;
            }
            continue;
          }
          // Doublon du flux bancaire : paiement déjà comptabilisé dans CW via une
          // autre ligne identique → ne pas régénérer (sinon boucle d'arbitrage).
          const twin = await findCwAccountedTwin.get(groupId, c.dateOperation, amountAbs, type, c.libelProposal);
          if (twin) { doublons++; continue; }
          // Écriture annoncée (#70) : la ligne arrive, on l'y rattache.
          const annoncee = findEcritureAnticipee(
            annoncees.filter((a) => a.type === type),
            c.dateOperation,
            amountAbs,
            annonceesUtilisees,
          );
          if (annoncee) {
            annonceesUtilisees.add(annoncee);
            const vg = annoncees.find((a) => a.id === annoncee)?.ventilationGroupId ?? null;
            await rattacherAnnoncee.run(
              c.ligneBancaireId, c.sousLigneIndex, c.libelProposal, currentTimestamp(),
              groupId, annoncee, vg,
            );
            rattaches++;
            continue;
          }
          // Virement de remboursement déjà saisi avant sa remontée bancaire.
          if (type === 'depense') {
            const anticipee = findEcritureAnticipee(anticipees, c.dateOperation, amountAbs, anticipeesUtilisees);
            if (anticipee) { anticipeesUtilisees.add(anticipee); anticipes++; continue; }
          }
          const cwMode = inferComptawebModeId(c.intituleParent);
          const modeLocal = cwMode !== null
            ? (await findMode.get<{ id: string }>(cwMode))?.id ?? null
            : null;
          const carteCode = extractCarteProcCode(c.intituleParent);
          const carteLocal = carteCode
            ? (await findCarte.get<{ id: string }>(groupId, carteCode))?.id ?? null
            : null;
          const id = await nextId('ECR');
          const now = currentTimestamp();
          const notes = c.sousLigneIndex !== null
            ? `Draft généré depuis ligne bancaire ${c.ligneBancaireId} sous-ligne ${c.sousLigneIndex} (intitulé parent: ${c.intituleParent.slice(0, 80)}).`
            : `Draft généré depuis ligne bancaire ${c.ligneBancaireId}.`;
          // libelle_origine = libellé brut figé (= description initiale) : sert
          // au nudge « titre à renommer » et au rapprochement.
          await insert.run(id, groupId, c.dateOperation, c.libelProposal, c.libelProposal, amountAbs, type, modeLocal, justifAttendu, c.ligneBancaireId, c.sousLigneIndex, carteLocal, notes, now, now);
          crees++;
        }
      } catch (err) {
        lignesEnErreur++;
        logError('drafts-scan', 'ligne bancaire non traitée', err, { groupId, ligneBancaireId: ligne.id });
      }
    }

    return {
      crees, existants, supprimes, doublons, corriges, promus, supplantes, anticipes, rattaches,
      lignes_en_erreur: lignesEnErreur,
      ecrituresComptables: data.ecrituresComptables,
    };
  } catch (err) {
    if (err instanceof ComptawebSessionExpiredError) {
      return { crees: 0, existants: 0, supprimes: 0, erreur: 'Session Comptaweb expirée.' };
    }
    return { crees: 0, existants: 0, supprimes: 0, erreur: err instanceof Error ? err.message : String(err) };
  }
}

// tierscateg=10 = 'Autre : pas structure SGDF' : cas nominal pour toute
// écriture Baloo (dépense chez un fournisseur, recette d'une famille, frais
// bancaires...). 'Mon groupe' (4) est réservé aux mouvements internes purs —
// à gérer explicitement quand on en aura besoin.
const DEFAULT_TIERS_CATEG_ID = '10';
const DEFAULT_TIERS_STRUCTURE_ID = ''; // vide quand catég = 'Autre'
const DEFAULT_COMPTE_BANCAIRE_ID = '791';

interface DraftRow {
  id: string;
  group_id: string;
  date_ecriture: string;
  description: string;
  amount_cents: number;
  type: 'depense' | 'recette' | 'transfert_interne';
  mode_transfert: ModeTransfert | null;
  unite_id: string | null;
  category_id: string | null;
  activite_id: string | null;
  mode_paiement_id: string | null;
  numero_piece: string | null;
  status: string;
  justif_attendu: number;
  carte_id: string | null;
  comptaweb_ecriture_id: number | null;
  ventilation_group_id: string | null;
}

interface CarteRow {
  id: string;
  type: 'cb' | 'procurement';
  comptaweb_id: number | null;
}

function isoToFr(iso: string): string {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) throw new Error(`Date ISO invalide : ${iso}`);
  return `${m[3]}/${m[2]}/${m[1]}`;
}

// Unités et activités : ID de l'exercice demandé (Comptaweb les renumérote à
// chaque exercice, ADR-041). Natures et modes : ID stable, colonne directe.
async function lookupComptawebId(table: string, id: string | null, exercice: string): Promise<number | null> {
  if (!id) return null;
  if (table === 'unites') return lookupReferentielCwId(getDb(), 'unite', id, exercice);
  if (table === 'activites') return lookupReferentielCwId(getDb(), 'activite', id, exercice);
  const row = await getDb().prepare(`SELECT comptaweb_id FROM ${table} WHERE id = ?`).get<{ comptaweb_id: number | null }>(id);
  return row?.comptaweb_id ?? null;
}

export interface SyncDraftResult {
  ok: boolean;
  message: string;
  dryRun: boolean;
  ecritureId?: number;
  missingFields?: string[];
}

export interface SyncDraftOptions {
  dryRun?: boolean;
  /**
   * Statut après l'envoi d'une dépense / recette. `mirror` (défaut) : chemin
   * historique du bouton « Valider ». `pending_sync` (envoi MCP, #70) :
   * l'écriture garde l'id Comptaweb créé et attend que le prochain sync_run
   * la reconnaisse par cet id (clé stable) pour la passer en `mirror`.
   * Un transfert interne passe toujours en `mirror` : il n'apparaît pas dans
   * la liste recettes/dépenses que lit le sync, qui ne le promouvrait jamais.
   */
  statutApresEnvoi?: 'mirror' | 'pending_sync';
}

// N° de pièce envoyé à Comptaweb pour une dépense / recette : celui du
// brouillon, sinon son premier justificatif, sinon son id — ce dernier repli
// SEULEMENT si un justif est attendu ou présent (le n° pièce sert alors de
// code de rattachement de la pièce). Une recette sans justif attendu part
// SANS n° pièce (pas de pièce bidon orpheline côté Comptaweb, demande terrain
// 2026-06-30). Partagé avec l'aperçu de l'envoi MCP (#70).
export async function numeroPieceAEnvoyer(
  db: DbWrapper,
  ecr: { id: string; numero_piece: string | null; justif_attendu: number },
): Promise<string> {
  if (ecr.numero_piece) return ecr.numero_piece;
  const j = await db
    .prepare("SELECT id FROM justificatifs WHERE entity_type = 'ecriture' AND entity_id = ? ORDER BY uploaded_at LIMIT 1")
    .get<{ id: string }>(ecr.id);
  if (j) return j.id;
  return ecr.justif_attendu ? ecr.id : '';
}

export async function syncDraftToComptaweb(
  { groupId }: DraftsContext,
  ecritureId: string,
  opts: SyncDraftOptions = {},
): Promise<SyncDraftResult> {
  try {
    const db = getDb();
    // `SELECT *` : `mode_transfert` (#51) n'existe que sur les tables migrées ;
    // absent, il est lu `undefined` et seul un transfert interne s'en sert.
    const ecr = await db.prepare(
      `SELECT * FROM ecritures WHERE id = ? AND group_id = ?`,
    ).get<DraftRow>(ecritureId, groupId);
    if (!ecr) return { ok: false, message: `Écriture ${ecritureId} introuvable.`, dryRun: opts.dryRun !== false };

    // Grain envoyé à Comptaweb = le GROUPE de ventilation entier (pas la
    // seule ligne cliquée) : une écriture CW porte N ventilations en 1 pièce.
    // Sans groupe (cas mono-ventilation, largement majoritaire), on retombe
    // sur une liste à 1 élément = la tête — comportement strictement identique
    // à avant.
    const groupRows = ecr.ventilation_group_id
      ? await db.prepare(
          `SELECT id, amount_cents, category_id, activite_id, unite_id
             FROM ecritures WHERE group_id = ? AND ventilation_group_id = ?`,
        ).all<{ id: string; amount_cents: number; category_id: string | null; activite_id: string | null; unite_id: string | null }>(groupId, ecr.ventilation_group_id)
      : [{ id: ecr.id, amount_cents: ecr.amount_cents, category_id: ecr.category_id, activite_id: ecr.activite_id, unite_id: ecr.unite_id }];
    const totalCents = groupRows.reduce((s, r) => s + r.amount_cents, 0);

    // IDs d'unités/activités de l'exercice de LA DATE (ADR-041) — le même
    // que celui de la session d'envoi, résolue plus bas (ADR-039).
    const exerciceCode = exerciceCodeForDate(ecr.date_ecriture);
    const dryRun = opts.dryRun !== false;

    // Transfert interne (#51) : ni mode de paiement ni carte ; une seule
    // ventilation (nature / activité / unité), par défaut celle d'un dépôt. Même adaptateur que la création directe
    // (buildCwInputFromPayload) ; le n° de pièce est toujours envoyé (celui du
    // brouillon, sinon son id) : c'est la clé qui relie la ligne caisse de
    // Comptaweb au mouvement de caisse Baloo (cf. caisse-sync).
    if (ecr.type === 'transfert_interne') {
      const missingTransfert: string[] = [];
      if (ecr.comptaweb_ecriture_id !== null) {
        missingTransfert.push(`déjà créée dans Comptaweb (id ${ecr.comptaweb_ecriture_id})`);
      }
      if (!ecr.mode_transfert) missingTransfert.push('mode de transfert');
      if (groupRows.length > 1) missingTransfert.push('un transfert interne ne se ventile pas');
      // Comptaweb veut une ventilation complète même pour un transfert :
      // celle du brouillon, sinon les valeurs par défaut (dépôt / retrait).
      const imput = await imputationTransfert(db, groupId, {
        category_id: ecr.category_id,
        activite_id: ecr.activite_id,
        unite_id: ecr.unite_id,
      });
      if (!imput.category_id) missingTransfert.push('nature');
      else if ((await lookupComptawebId('categories', imput.category_id, exerciceCode)) === null) missingTransfert.push('mapping nature');
      if (!imput.activite_id) missingTransfert.push(`activité (« ${ACTIVITE_TRANSFERT_DEFAUT} » introuvable)`);
      else if ((await lookupComptawebId('activites', imput.activite_id, exerciceCode)) === null) missingTransfert.push(`mapping activité ${exerciceCode}`);
      if (!imput.unite_id) missingTransfert.push('unité (Groupe introuvable)');
      else if ((await lookupComptawebId('unites', imput.unite_id, exerciceCode)) === null) missingTransfert.push(`mapping unité ${exerciceCode}`);
      if (missingTransfert.length) {
        return dryRun
          ? { ok: false, message: `Preview : il manque ${missingTransfert.join(', ')}.`, dryRun: true, missingFields: missingTransfert }
          : { ok: false, message: `Validation : ${missingTransfert.join(', ')}.`, dryRun: false, missingFields: missingTransfert };
      }
      const numeropieceTransfert = ecr.numero_piece || ecr.id;
      const inputTransfert = await buildCwInputFromPayload({
        date_ecriture: ecr.date_ecriture,
        description: ecr.description,
        amount_cents: totalCents,
        type: 'transfert_interne',
        mode_transfert: ecr.mode_transfert,
        numero_piece: numeropieceTransfert,
        ventilations: [{ amount_cents: totalCents, ...imput }],
      });
      const exerciceT = await resoudreExercicePourDate(groupId, ecr.date_ecriture);
      const resT = await withComptaweb(exerciceT.cwId, (cfg) => createEcriture(cfg, inputTransfert, { dryRun }));
      if (resT.dryRun) {
        return { ok: true, message: 'Preview OK, prêt à synchroniser.', dryRun: true, missingFields: [] };
      }
      await db.prepare(
        `UPDATE ecritures SET status = 'mirror', comptaweb_synced = 1,
         comptaweb_ecriture_id = ?, numero_piece = ?, updated_at = ? WHERE id = ?`,
      ).run(resT.ecritureId ?? null, numeropieceTransfert, currentTimestamp(), ecr.id);
      return { ok: true, message: `Synchronisé vers Comptaweb (id ${resT.ecritureId}).`, dryRun: false, ecritureId: resT.ecritureId };
    }

    const modeCw = await lookupComptawebId('modes_paiement', ecr.mode_paiement_id, exerciceCode);

    const missing: string[] = [];
    // L'écriture est sync-bloquée seulement si elle est DÉJÀ dans Comptaweb
    // (comptaweb_ecriture_id renseigné). Le status seul (draft / pending_*
    // / mirror) ne suffit pas : un user a pu marquer "miroir" manuellement
    // par erreur sans avoir réellement créé la ligne côté CW. On veut
    // quand même lui permettre de la sync ensuite.
    if (ecr.comptaweb_ecriture_id !== null) {
      missing.push(`déjà créée dans Comptaweb (id ${ecr.comptaweb_ecriture_id})`);
    }
    if (!ecr.mode_paiement_id) missing.push('mode');
    else if (modeCw === null) missing.push('mapping mode');

    // Résolution des mappings CW par LIGNE du groupe (nature/activité/unité
    // peuvent différer d'une ligne à l'autre), agrégées en ventilations CW.
    // Préfixe « Ventilation N — » sur les erreurs seulement s'il y a
    // effectivement plusieurs lignes (pas de bruit sur le cas mono-ligne).
    const ventilations: CreateEcritureInput['ventilations'] = [];
    for (const [i, r] of groupRows.entries()) {
      const natureCw = await lookupComptawebId('categories', r.category_id, exerciceCode);
      const activiteCw = await lookupComptawebId('activites', r.activite_id, exerciceCode);
      const uniteCw = await lookupComptawebId('unites', r.unite_id, exerciceCode);
      const prefix = groupRows.length > 1 ? `Ventilation ${i + 1} — ` : '';
      if (!r.category_id) missing.push(`${prefix}nature`);
      else if (natureCw === null) missing.push(`${prefix}mapping nature`);
      if (!r.activite_id) missing.push(`${prefix}activité`);
      else if (activiteCw === null) missing.push(`${prefix}mapping activité ${exerciceCode}`);
      if (!r.unite_id) missing.push(`${prefix}unité`);
      else if (uniteCw === null) missing.push(`${prefix}mapping unité ${exerciceCode}`);
      ventilations.push({
        montant: (r.amount_cents / 100).toFixed(2).replace('.', ','),
        natureId: natureCw !== null ? String(natureCw) : '',
        activiteId: activiteCw !== null ? String(activiteCw) : '',
        brancheprojetId: uniteCw !== null ? String(uniteCw) : '',
      });
    }
    // Le justif physique n'est plus requis pour sync : Comptaweb ne gère pas
    // les fichiers, seul un code suffit. Si on n'a rien, on retombe sur l'ID
    // de l'écriture (stable, unique, permet de rattacher le justif plus tard).

    if (missing.length && !dryRun) {
      return { ok: false, message: `Validation : ${missing.join(', ')}.`, dryRun: false, missingFields: missing };
    }

    const numeropiece = await numeroPieceAEnvoyer(db, ecr);

    // Carte associée : selon son type, on envoie vers cartebancaire ou
    // carteprocurement.
    const carte = ecr.carte_id
      ? await db.prepare('SELECT id, type, comptaweb_id FROM cartes WHERE id = ?').get<CarteRow>(ecr.carte_id)
      : undefined;
    const cartebancaireId = carte?.type === 'cb' && carte.comptaweb_id ? String(carte.comptaweb_id) : undefined;
    const carteprocurementId = carte?.type === 'procurement' && carte.comptaweb_id ? String(carte.comptaweb_id) : undefined;

    const input: CreateEcritureInput = {
      type: ecr.type,
      libel: ecr.description,
      dateecriture: isoToFr(ecr.date_ecriture),
      montant: (totalCents / 100).toFixed(2).replace('.', ','),
      numeropiece: numeropiece || undefined,
      modetransactionId: modeCw !== null ? String(modeCw) : '',
      comptebancaireId: DEFAULT_COMPTE_BANCAIRE_ID,
      cartebancaireId,
      carteprocurementId,
      tiersCategId: DEFAULT_TIERS_CATEG_ID,
      tiersStructureId: DEFAULT_TIERS_STRUCTURE_ID,
      ventilations,
    };

    // Route vers la connexion CW de l'exercice de LA DATE de l'écriture (pas
    // celui du jour) : ADR-039, cas 2026-09-11. Refuse avant tout appel
    // réseau si cet exercice est clos ou absent de Comptaweb.
    const exercice = await resoudreExercicePourDate(groupId, ecr.date_ecriture);
    const result = await withComptaweb(exercice.cwId, (cfg) => createEcriture(cfg, input, { dryRun }));
    if (result.dryRun) {
      return { ok: missing.length === 0, message: missing.length ? `Preview : il manque ${missing.join(', ')}.` : 'Preview OK, prêt à synchroniser.', dryRun: true, missingFields: missing };
    }
    // On persiste le numero_piece utilisé (y compris le fallback auto) pour
    // rester cohérent avec ce qu'on a envoyé côté Comptaweb.
    // Statut cible : `mirror` (le sync direct via UI ancien place déjà
    // l'écriture dans CW, donc on entre dans le miroir CW propre).
    // Phase 2 introduira `pending_cw` → `mirror` via le sync de retour ;
    // pour l'instant on reste sur le mapping 1:1 ancien `saisie_comptaweb`
    // → `mirror`.
    // Envoi MCP (#70) : `pending_sync`, `comptaweb_synced` reste à 0 jusqu'à la
    // promotion `mirror` par le sync_run (même contrat que la création directe).
    const statut = opts.statutApresEnvoi ?? 'mirror';
    const synced = statut === 'mirror' ? 1 : 0;
    if (groupRows.length > 1) {
      // Groupe de ventilation : les N lignes forment 1 SEULE pièce CW, donc
      // elles doivent basculer ENSEMBLE ou pas du tout — d'où la
      // transaction. (Le cas mono-ligne, très largement majoritaire et déjà
      // couvert par les tests existants, reste un UPDATE simple ci-dessous :
      // `db.transaction()` sur une BDD `file::memory:` nue ouvrirait sinon une
      // connexion vide, cf. AGENTS.md.)
      await db.transaction(async (txDb) => {
        for (const r of groupRows) {
          await txDb.prepare(
            `UPDATE ecritures SET status = ?, comptaweb_synced = ?,
             comptaweb_ecriture_id = ?, numero_piece = ?, updated_at = ? WHERE id = ? AND group_id = ?`,
          ).run(statut, synced, result.ecritureId ?? null, numeropiece, currentTimestamp(), r.id, groupId);
        }
      });
    } else {
      await db.prepare(
        `UPDATE ecritures SET status = ?, comptaweb_synced = ?,
         comptaweb_ecriture_id = ?, numero_piece = ?, updated_at = ? WHERE id = ?`,
      ).run(statut, synced, result.ecritureId ?? null, numeropiece, currentTimestamp(), ecr.id);
    }
    return { ok: true, message: `Synchronisé vers Comptaweb (id ${result.ecritureId}).`, dryRun: false, ecritureId: result.ecritureId };
  } catch (err) {
    if (err instanceof ComptawebSessionExpiredError) return { ok: false, message: 'Session Comptaweb expirée.', dryRun: opts.dryRun !== false };
    return { ok: false, message: err instanceof Error ? err.message : String(err), dryRun: opts.dryRun !== false };
  }
}
