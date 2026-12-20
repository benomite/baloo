// #191 — Écart entre cotisations encaissées (recettes de nature Cotisations
// SGDF) et cotisations prélevées par le national (dépenses de même nature) sur
// une saison. Un écart important signale des paiements de familles non saisis
// ou non déclarés dans l'Intranet, ou des prélèvements non rapprochés.
// Lecture seule, base Baloo uniquement. Fonction à injection de `db`.
import type { DbWrapper } from '../db';
import { formatAmount } from '../format';
import { CATEGORIES_HORS_RESULTAT, exerciceBounds } from './overview';
import { horsReelSql } from './ecritures-status';

/** Seuil d'alerte par défaut : 100,00 € d'écart (en valeur absolue). */
export const SEUIL_ECART_COTISATIONS_DEFAUT_CENTS = 10_000;

/**
 * Seuil configurable : variable d'environnement `COTISATIONS_ECART_SEUIL_CENTS`
 * (entier en centimes), sinon le défaut. Valeur illisible → défaut.
 */
export function seuilEcartCotisationsCents(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env.COTISATIONS_ECART_SEUIL_CENTS;
  if (raw == null || raw.trim() === '') return SEUIL_ECART_COTISATIONS_DEFAUT_CENTS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : SEUIL_ECART_COTISATIONS_DEFAUT_CENTS;
}

const COTISATIONS_RE = /cotisation/;
const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

export interface CotisationsSaison {
  saison: string;
  /** Recettes nature Cotisations (centimes). */
  encaisse_cents: number;
  /** Dépenses nature Cotisations, prélevées par le national (centimes). */
  preleve_cents: number;
  /** encaissé − prélevé (centimes). */
  ecart_cents: number;
  encaisse: string;
  preleve: string;
  ecart: string;
  seuil_cents: number;
  /** |écart| > seuil. */
  alerte: boolean;
  /** Catégories Baloo additionnées (noms). */
  categories: string[];
  /** Cotisations encaissées encore à l'état de brouillon (pas envoyées à Comptaweb). */
  brouillons_adhesion_non_envoyes: number;
  /** Présent seulement si `alerte` : où chercher. */
  pistes: string[];
}

export async function getCotisationsSaison(
  db: DbWrapper,
  groupId: string,
  saison: string,
  opts: { seuilCents?: number } = {},
): Promise<CotisationsSaison> {
  const { start, end } = exerciceBounds(saison);
  const exclus = CATEGORIES_HORS_RESULTAT.map(() => '?').join(',');
  // Brouillons absorbés par une fusion (et supprimés CW) exclus : leur montant
  // est déjà compté ailleurs.
  const rows = await db
    .prepare(
      `SELECT c.name AS categorie, e.type AS type, e.status AS status,
              COALESCE(SUM(e.amount_cents), 0) AS total, COUNT(*) AS n
       FROM ecritures e JOIN categories c ON c.id = e.category_id
       WHERE e.group_id = ? AND e.type IN ('recette', 'depense')
         AND e.date_ecriture >= ? AND e.date_ecriture <= ?${horsReelSql()}
         AND e.category_id NOT IN (${exclus})
       GROUP BY c.name, e.type, e.status`,
    )
    .all<{ categorie: string; type: string; status: string; total: number; n: number }>(
      groupId, start, end, ...CATEGORIES_HORS_RESULTAT,
    );

  let encaisse = 0;
  let preleve = 0;
  let brouillons = 0;
  const categories = new Set<string>();
  for (const r of rows) {
    if (!COTISATIONS_RE.test(norm(r.categorie))) continue;
    categories.add(r.categorie);
    if (r.type === 'recette') {
      encaisse += r.total;
      if (r.status === 'draft') brouillons += r.n;
    } else {
      preleve += r.total;
    }
  }

  const seuil = opts.seuilCents ?? seuilEcartCotisationsCents();
  const ecart = encaisse - preleve;
  const alerte = Math.abs(ecart) > seuil;

  const pistes: string[] = [];
  if (alerte) {
    pistes.push(
      brouillons > 0
        ? `${brouillons} brouillon(s) d'adhésion non envoyé(s) à Comptaweb : list_ecritures(status='draft'), puis push_brouillon_comptaweb.`
        : "Brouillons d'adhésion non envoyés : aucun en cours (list_ecritures(status='draft')).",
    );
    pistes.push(
      `Paiements de familles non saisis ou à déclarer à l'Intranet : intranet_proposer_declarations(saison='${saison}').`,
    );
    pistes.push(
      'Prélèvements du national non rapprochés : rapprocher_prelevements_national(date_debut, date_fin).',
    );
  }

  return {
    saison,
    encaisse_cents: encaisse,
    preleve_cents: preleve,
    ecart_cents: ecart,
    encaisse: formatAmount(encaisse),
    preleve: formatAmount(preleve),
    ecart: formatAmount(ecart),
    seuil_cents: seuil,
    alerte,
    categories: [...categories].sort(),
    brouillons_adhesion_non_envoyes: brouillons,
    pistes,
  };
}
