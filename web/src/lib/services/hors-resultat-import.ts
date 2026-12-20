import type { DbWrapper } from '../db';
import { nextIdOn, currentTimestamp } from '../ids';

// Catégorie « hors résultat » (flux inter-structures) : exclut l'écriture du
// résultat et des budgets (cf. CATEGORIES_HORS_RESULTAT dans overview.ts) tout
// en la gardant dans la trésorerie. Existe en base (comptaweb_id 94).
const CAT_FLUX_STRUCTURES = 'cat-flux-structures';
// Même tolérance que le match contenu du reconcile (drafts.ts / sync-cycle.ts).
const DATE_TOLERANCE_DAYS = 3;

export interface TransferInput {
  cwId: number;
  dateEcriture: string; // ISO YYYY-MM-DD
  montantCentimes: number; // signé (négatif = dépense) — ou non signé, cf. `type`
  intitule: string;
  /**
   * Colonne « Type de transaction » du rapprochement Comptaweb (« Dépense »,
   * « Recette »). Elle porte le sens de l'écriture : le montant de cette table
   * peut s'afficher sans signe, et un montant positif lu comme une recette
   * apparie une dépense du national à un CRÉDIT bancaire (#192).
   */
  type?: string;
}

export interface ImportTransfersResult {
  promoted: number;
  created: number;
  skipped: number;
}

/**
 * Sens d'un transfert : la colonne type de Comptaweb d'abord, le signe du
 * montant seulement si elle est absente ou illisible.
 */
export function sensDuTransfert(t: Pick<TransferInput, 'type' | 'montantCentimes'>): 'depense' | 'recette' {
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
 * Importe les transferts inter-structures (Echelon National) déjà comptabilisés
 * dans Comptaweb mais absents du journal `/recettedepense`, comme lignes
 * VALIDÉES (mirror) dans Baloo. Pour chaque transfert :
 *   1. déjà mirroré (par contenu) → skip (l'id du rapprochement ≠ id du journal,
 *      donc dédup par contenu, jamais par id) ;
 *   2. un seul brouillon bancaire candidat, de même sens, hors groupe de
 *      ventilation → promotion en ligne validée (adopte le titre CW) ;
 *   3. sinon → création directe d'une ligne validée.
 * Ne supprime jamais rien (règle CLAUDE.md). Marque `cat-flux-structures` →
 * hors résultat + exclusion de la détection « supprimée dans CW » du reconcile.
 */
export async function importHorsResultatTransfers(
  db: DbWrapper,
  { groupId }: { groupId: string },
  transfers: TransferInput[],
): Promise<ImportTransfersResult> {
  let promoted = 0;
  let created = 0;
  let skipped = 0;

  for (const t of transfers) {
    const type = sensDuTransfert(t);
    const amountAbs = Math.abs(t.montantCentimes);

    // 1. Déjà mirrorée (par CONTENU : montant + type + date proche).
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

    const now = currentTimestamp();

    // 2. Brouillons candidats, comptés par MOUVEMENT BANCAIRE (#192) : un
    //    brouillon ventilé représente sa ligne bancaire par la SOMME de son
    //    groupe, pas par chacune de ses lignes. Le sens fait partie du critère :
    //    jamais une dépense contre un crédit, ni l'inverse.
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
             comptaweb_ecriture_id = ?, description = ?, category_id = ?,
             justif_attendu = 0, updated_at = ?
           WHERE id = ? AND group_id = ?`,
        )
        .run(t.cwId, t.intitule, CAT_FLUX_STRUCTURES, now, drafts[0].id, groupId);
      promoted++;
      continue;
    }

    // 3. Sinon (aucun candidat, plusieurs = ambigu, ou brouillon ventilé : on
    //    ne choisit pas, l'arbitrage reste manuel) → création directe.
    //    Garantit qu'au bout du compte la ligne validée existe.
    // Sur la base reçue (celle du cycle), pas sur la base globale.
    const id = await nextIdOn(db, 'ECR', { tables: ['ecritures'] });
    await db
      .prepare(
        `INSERT INTO ecritures
           (id, group_id, date_ecriture, description, amount_cents, type,
            category_id, status, comptaweb_synced, comptaweb_ecriture_id,
            justif_attendu, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'mirror', 1, ?, 0, ?, ?)`,
      )
      .run(id, groupId, t.dateEcriture, t.intitule, amountAbs, type, CAT_FLUX_STRUCTURES, t.cwId, now, now);
    created++;
  }

  return { promoted, created, skipped };
}
