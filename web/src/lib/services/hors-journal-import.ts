import type { DbWrapper } from '../db';
import { nextIdOn, currentTimestamp } from '../ids';
import type { EcritureComptableNonRapprochee } from '../comptaweb/types';

// Catégorie « hors résultat » (flux inter-structures) : exclut l'écriture du
// résultat et des budgets (cf. CATEGORIES_HORS_RESULTAT dans overview.ts) tout
// en la gardant dans la trésorerie. Existe en base (comptaweb_id 94).
const CAT_FLUX_STRUCTURES = 'cat-flux-structures';
const TIERS_ECHELON_NATIONAL = 'Echelon National';
// Même tolérance que le match contenu du reconcile (drafts.ts / sync-cycle.ts).
const DATE_TOLERANCE_DAYS = 3;

export interface ImportHorsJournalResult {
  promoted: number;
  created: number;
  skipped: number;
  reportees: number;
}

export interface VentilationHorsJournal {
  disponible: () => boolean;
  ventiler: (ecriture: EcritureComptableNonRapprochee, type: 'depense' | 'recette') => Promise<void>;
}

/**
 * Sens d'une écriture du rapprochement : la colonne « Type de transaction »
 * de Comptaweb d'abord, le signe du montant seulement si elle est absente ou
 * illisible. Le montant de cette table peut s'afficher sans signe, et un
 * montant positif lu comme une recette apparie une dépense du national à un
 * CRÉDIT bancaire (#192).
 */
export function sensDuTransfert(
  t: Pick<EcritureComptableNonRapprochee, 'montantCentimes'> & { type?: string },
): 'depense' | 'recette' {
  const type = (t.type ?? '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()
    .toLowerCase();
  if (type.startsWith('depense')) return 'depense';
  if (type.startsWith('recette')) return 'recette';
  return t.montantCentimes < 0 ? 'depense' : 'recette';
}

/**
 * Importe comme lignes VALIDÉES (mirror) les écritures Comptaweb non
 * rapprochées absentes du journal `/recettedepense` : celles qu'une autre
 * structure (territoire, national) a saisies pour le groupe. Pour chacune :
 *   1. déjà reliée à une écriture Baloo, ou déjà mirrorée par contenu → skip ;
 *   2. un seul brouillon bancaire candidat, de même sens, hors groupe de
 *      ventilation → promotion en ligne validée (adopte le titre CW) ;
 *   3. sinon → création d'une ligne validée qui attend sa ligne bancaire.
 * Le tiers Echelon National reste hors résultat (`cat-flux-structures`) ; les
 * autres prennent la ventilation lue dans Comptaweb, reportée au cycle suivant
 * quand le budget de lectures est épuisé. Ne supprime jamais rien.
 */
export async function importEcrituresHorsJournal(
  db: DbWrapper,
  { groupId }: { groupId: string },
  ecritures: EcritureComptableNonRapprochee[],
  ventilation: VentilationHorsJournal,
): Promise<ImportHorsJournalResult> {
  let promoted = 0;
  let created = 0;
  let skipped = 0;
  let reportees = 0;

  for (const t of ecritures) {
    const type = sensDuTransfert(t);
    const amountAbs = Math.abs(t.montantCentimes);
    const horsResultat = t.tiers.trim() === TIERS_ECHELON_NATIONAL;

    const dejaReliee = await db
      .prepare(`SELECT id FROM ecritures WHERE group_id = ? AND comptaweb_ecriture_id = ? LIMIT 1`)
      .get<{ id: string }>(groupId, t.id);
    if (dejaReliee) { skipped++; continue; }

    const existing = await db
      .prepare(
        `SELECT id FROM ecritures
          WHERE group_id = ? AND status IN ('mirror','pending_sync','pending_cw','divergent')
            AND amount_cents = ? AND type = ?
            AND ABS(julianday(date_ecriture) - julianday(?)) <= ?
          LIMIT 1`,
      )
      .get<{ id: string }>(groupId, amountAbs, type, t.dateEcriture, DATE_TOLERANCE_DAYS);
    if (existing) { skipped++; continue; }

    if (!horsResultat && !ventilation.disponible()) { reportees++; continue; }

    const now = currentTimestamp();
    const categorieImposee = horsResultat ? CAT_FLUX_STRUCTURES : null;
    const justifImpose = horsResultat ? 0 : null;
    const tiers = t.tiers.trim() || null;

    // Brouillons candidats, comptés par MOUVEMENT BANCAIRE (#192) : un
    // brouillon ventilé représente sa ligne bancaire par la SOMME de son
    // groupe, pas par chacune de ses lignes. Le sens fait partie du critère :
    // jamais une dépense contre un crédit, ni l'inverse.
    const drafts = await db
      .prepare(
        `SELECT e.id, e.ventilation_group_id AS vg FROM ecritures e
          WHERE e.group_id = ? AND e.status = 'draft' AND e.comptaweb_ecriture_id IS NULL
            AND e.type = ?
            AND ABS(julianday(e.date_ecriture) - julianday(?)) <= ?
            AND (
              (e.ventilation_group_id IS NULL AND e.amount_cents = ?)
              OR (e.ventilation_group_id IS NOT NULL AND (
                SELECT SUM(g.amount_cents) FROM ecritures g
                 WHERE g.group_id = e.group_id AND g.ventilation_group_id = e.ventilation_group_id
              ) = ?)
            )`,
      )
      .all<{ id: string; vg: string | null }>(
        groupId, type, t.dateEcriture, DATE_TOLERANCE_DAYS, amountAbs, amountAbs,
      );
    const mouvements = new Set(drafts.map((d) => d.vg ?? d.id));

    // Promotion seulement si le candidat est UNIQUE et n'est pas ventilé : une
    // écriture miroir ne doit jamais entrer dans le groupe de ventilation d'un
    // brouillon (#192 : `ventiler_ecriture` ne pourrait plus refaire le groupe).
    if (mouvements.size === 1 && drafts[0].vg === null) {
      await db
        .prepare(
          `UPDATE ecritures SET status = 'mirror', comptaweb_synced = 1,
             comptaweb_ecriture_id = ?, description = ?,
             category_id = COALESCE(?, category_id),
             justif_attendu = COALESCE(?, justif_attendu),
             tiers_categ = COALESCE(tiers_categ, ?),
             cw_hors_journal = 1, updated_at = ?
           WHERE id = ? AND group_id = ?`,
        )
        .run(t.id, t.intitule, categorieImposee, justifImpose, tiers, now, drafts[0].id, groupId);
      if (!horsResultat) await ventilation.ventiler(t, type);
      promoted++;
      continue;
    }

    if (!horsResultat) await ventilation.ventiler(t, type);
    const ventilees = await db
      .prepare(`SELECT COUNT(*) AS n FROM ecritures WHERE group_id = ? AND comptaweb_ecriture_id = ?`)
      .get<{ n: number }>(groupId, t.id);
    if (!ventilees?.n) {
      const id = await nextIdOn(db, 'ECR', { tables: ['ecritures'] });
      await db
        .prepare(
          `INSERT INTO ecritures
             (id, group_id, date_ecriture, description, amount_cents, type,
              numero_piece, category_id, status, comptaweb_synced, comptaweb_ecriture_id,
              cw_hors_journal, justif_attendu, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'mirror', 1, ?, 1, ?, ?, ?)`,
        )
        .run(
          id, groupId, t.dateEcriture, t.intitule, amountAbs, type, t.numeroPiece.trim() || null,
          categorieImposee, t.id, justifImpose ?? (type === 'recette' ? 0 : 1), now, now,
        );
    }
    const enAttente = await db
      .prepare(
        `UPDATE ecritures SET attend_ligne_bancaire = 1, cw_hors_journal = 1,
           tiers_categ = COALESCE(tiers_categ, ?), updated_at = ?
         WHERE group_id = ? AND comptaweb_ecriture_id = ? AND ligne_bancaire_id IS NULL
           AND status = 'mirror'`,
      )
      .run(tiers, now, groupId, t.id);
    created += enAttente.changes;
  }

  return { promoted, created, skipped, reportees };
}
