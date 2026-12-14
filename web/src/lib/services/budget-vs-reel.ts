import { getDb, type DbWrapper } from '../db';
import { exerciceBounds, CATEGORIES_HORS_RESULTAT } from './overview';
import { horsFusionnesSql } from './ecritures-status';

export interface BudgetVsReelTotaux {
  prevu_depenses_cents: number;
  prevu_recettes_cents: number;
  reel_depenses_cents: number;
  reel_recettes_cents: number;
  // Écart = réel − prévu. `_pct` = écart / prévu × 100 (1 décimale), null si prévu = 0.
  ecart_depenses_cents: number;
  ecart_depenses_pct: number | null;
  ecart_recettes_cents: number;
  ecart_recettes_pct: number | null;
}

export interface BudgetVsReelUnite extends BudgetVsReelTotaux {
  unite_id: string;
  code: string;
  name: string;
}

export interface BudgetVsReel {
  exercice: string;
  budget: { id: string; statut: string; vote_le: string | null } | null;
  // Tout le groupe : unités + « non affecté ».
  groupe: BudgetVsReelTotaux;
  // Lignes de budget et écritures sans unité (jamais perdues).
  groupe_non_affecte: BudgetVsReelTotaux;
  unites: BudgetVsReelUnite[];
}

type Brut = Pick<
  BudgetVsReelTotaux,
  'prevu_depenses_cents' | 'prevu_recettes_cents' | 'reel_depenses_cents' | 'reel_recettes_cents'
>;

const vide = (): Brut => ({
  prevu_depenses_cents: 0,
  prevu_recettes_cents: 0,
  reel_depenses_cents: 0,
  reel_recettes_cents: 0,
});

function pct(ecart: number, prevu: number): number | null {
  return prevu === 0 ? null : Math.round((ecart / prevu) * 1000) / 10;
}

export function avecEcarts(b: Brut): BudgetVsReelTotaux {
  const ecD = b.reel_depenses_cents - b.prevu_depenses_cents;
  const ecR = b.reel_recettes_cents - b.prevu_recettes_cents;
  return {
    ...b,
    ecart_depenses_cents: ecD,
    ecart_depenses_pct: pct(ecD, b.prevu_depenses_cents),
    ecart_recettes_cents: ecR,
    ecart_recettes_pct: pct(ecR, b.prevu_recettes_cents),
  };
}

// Budget prévu (budget_lignes de la saison) vs réel (écritures de l'exercice,
// hors brouillons fusionnés et hors CATEGORIES_HORS_RESULTAT) pour le groupe et
// chaque unité. Lecture seule, base Baloo uniquement. Pas de budget pour la
// saison → prévu à 0 et `budget: null`, pas une erreur.
export async function getBudgetVsReel(
  { groupId }: { groupId: string },
  { exercice }: { exercice: string },
  db: DbWrapper = getDb(),
): Promise<BudgetVsReel> {
  const { start, end } = exerciceBounds(exercice);

  const budget = await db
    .prepare('SELECT id, statut, vote_le FROM budgets WHERE group_id = ? AND saison = ?')
    .get<{ id: string; statut: string; vote_le: string | null }>(groupId, exercice);

  const unites = await db
    .prepare('SELECT id, code, name FROM unites WHERE group_id = ? ORDER BY code')
    .all<{ id: string; code: string; name: string }>(groupId);

  const prevus = budget
    ? await db
        .prepare(
          `SELECT bl.unite_id,
                  COALESCE(SUM(CASE WHEN bl.type = 'depense' THEN bl.amount_cents ELSE 0 END), 0) AS dep,
                  COALESCE(SUM(CASE WHEN bl.type = 'recette' THEN bl.amount_cents ELSE 0 END), 0) AS rec
           FROM budget_lignes bl WHERE bl.budget_id = ? GROUP BY bl.unite_id`,
        )
        .all<{ unite_id: string | null; dep: number; rec: number }>(budget.id)
    : [];

  const exclus = CATEGORIES_HORS_RESULTAT.map(() => '?').join(',');
  const reels = await db
    .prepare(
      `SELECT e.unite_id,
              COALESCE(SUM(CASE WHEN e.type = 'depense' THEN e.amount_cents ELSE 0 END), 0) AS dep,
              COALESCE(SUM(CASE WHEN e.type = 'recette' THEN e.amount_cents ELSE 0 END), 0) AS rec
       FROM ecritures e
       WHERE e.group_id = ? AND e.date_ecriture >= ? AND e.date_ecriture <= ?${horsFusionnesSql()}
         AND (e.category_id IS NULL OR e.category_id NOT IN (${exclus}))
       GROUP BY e.unite_id`,
    )
    .all<{ unite_id: string | null; dep: number; rec: number }>(
      groupId,
      start,
      end,
      ...CATEGORIES_HORS_RESULTAT,
    );

  const connues = new Set(unites.map((u) => u.id));
  const parUnite = new Map<string, Brut>();
  const nonAffecte = vide();
  // Une unité inconnue du groupe (supprimée, autre groupe) tombe aussi en non affecté.
  const cible = (uniteId: string | null): Brut => {
    if (uniteId === null || !connues.has(uniteId)) return nonAffecte;
    let b = parUnite.get(uniteId);
    if (!b) parUnite.set(uniteId, (b = vide()));
    return b;
  };
  for (const p of prevus) {
    const b = cible(p.unite_id);
    b.prevu_depenses_cents += p.dep;
    b.prevu_recettes_cents += p.rec;
  }
  for (const r of reels) {
    const b = cible(r.unite_id);
    b.reel_depenses_cents += r.dep;
    b.reel_recettes_cents += r.rec;
  }

  const groupe = vide();
  for (const b of [nonAffecte, ...parUnite.values()]) {
    groupe.prevu_depenses_cents += b.prevu_depenses_cents;
    groupe.prevu_recettes_cents += b.prevu_recettes_cents;
    groupe.reel_depenses_cents += b.reel_depenses_cents;
    groupe.reel_recettes_cents += b.reel_recettes_cents;
  }

  return {
    exercice,
    budget: budget ?? null,
    groupe: avecEcarts(groupe),
    groupe_non_affecte: avecEcarts(nonAffecte),
    unites: unites.map((u) => ({
      unite_id: u.id,
      code: u.code,
      name: u.name,
      ...avecEcarts(parUnite.get(u.id) ?? vide()),
    })),
  };
}
