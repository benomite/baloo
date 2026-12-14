import { getDb } from '../db';
import { exerciceBounds, CATEGORIES_HORS_RESULTAT } from './overview';
import { horsFusionnesSql } from './ecritures-status';
import { pilotageRecettes, type PilotageRecettes } from '../intranet/pilotage-recettes';
import { lireValorisation, type Valorisation } from '../intranet/valorisation';

// #158 — Chiffres de pilotage de l'Intranet SGDF à côté de ce que Comptaweb a
// enregistré (base Baloo), avec l'écart. Lu EN DIRECT dans l'Intranet (lent) :
// uniquement à la demande (`avec_intranet`). LECTURE SEULE, rien n'est stocké.

/** Ce que l'Intranet sait lire pour une saison (injectable : faux client en test). */
export interface LecteurIntranet {
  recettes: (saison: string) => Promise<PilotageRecettes>;
  valorisation: (saison: string) => Promise<Valorisation>;
}

export const LECTEUR_INTRANET: LecteurIntranet = {
  recettes: pilotageRecettes,
  valorisation: lireValorisation,
};

/**
 * TABLE DE CORRESPONDANCE chiffre Intranet → catégories Baloo (noms de
 * catégories Comptaweb, comparés sans accents ni casse). Seules les RECETTES
 * de l'exercice (hors catégories de transfert, hors brouillons fusionnés) sont
 * additionnées.
 *  - adhésions : « Cotisations » / inscriptions / adhésions des familles ;
 *  - dons locaux : catégories « Dons » (pas « abandon de frais » : mot entier) ;
 *  - prestation activités : la prestation de service activités versée par la
 *    CAF (« Prestation… », « CAF… »).
 *  - bénévolat valorisé : valorisation comptable extra-comptable, sans écriture
 *    (en général) → pas de comparaison, signalé « hors comptabilité ».
 */
export const CORRESPONDANCE_CATEGORIES = {
  adhesions: /cotisation|inscription|adhesion/,
  dons_locaux: /\bdons?\b/,
  prestation_activites: /prestation|\bcaf\b/,
} as const;

export type CleChiffre = keyof typeof CORRESPONDANCE_CATEGORIES;

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

export interface ChiffreComparaison {
  intranet_cents: number;
  comptaweb_cents: number;
  /** intranet − comptaweb */
  ecart_cents: number;
  /** Catégories Baloo additionnées côté Comptaweb. */
  categories: string[];
}

export interface ChiffreHorsComptabilite {
  intranet_cents: number;
  comptaweb_cents: null;
  ecart_cents: null;
  hors_comptabilite: true;
  note: string;
}

export interface SectionIntranet {
  saison: string;
  lecture: "directe dans l'Intranet SGDF (lecture seule, rien n'est stocké)";
  /** Renseigné si l'Intranet est injoignable ou illisible ; le reste de la réponse est servi. */
  erreur: string | null;
  adhesions: ChiffreComparaison | null;
  dons_locaux: ChiffreComparaison | null;
  benevolat_valorise: ChiffreHorsComptabilite | null;
  prestation_activites: ChiffreComparaison | null;
}

async function recettesParCategorie(groupId: string, exercice: string): Promise<Map<string, number>> {
  const { start, end } = exerciceBounds(exercice);
  const exclus = CATEGORIES_HORS_RESULTAT.map(() => '?').join(',');
  const rows = await getDb()
    .prepare(
      `SELECT c.name AS categorie, COALESCE(SUM(e.amount_cents), 0) AS total
       FROM ecritures e JOIN categories c ON c.id = e.category_id
       WHERE e.group_id = ? AND e.type = 'recette'
         AND e.date_ecriture >= ? AND e.date_ecriture <= ?${horsFusionnesSql()}
         AND e.category_id NOT IN (${exclus})
       GROUP BY c.name`,
    )
    .all<{ categorie: string; total: number }>(groupId, start, end, ...CATEGORIES_HORS_RESULTAT);
  return new Map(rows.map((r) => [r.categorie, r.total]));
}

function comparer(
  cle: CleChiffre,
  intranetCents: number,
  recettes: Map<string, number>,
): ChiffreComparaison {
  const categories = [...recettes.keys()].filter((n) => CORRESPONDANCE_CATEGORIES[cle].test(norm(n))).sort();
  const comptaweb = categories.reduce((s, n) => s + (recettes.get(n) ?? 0), 0);
  return {
    intranet_cents: intranetCents,
    comptaweb_cents: comptaweb,
    ecart_cents: intranetCents - comptaweb,
    categories,
  };
}

/** Ne lève jamais : une panne de l'Intranet se lit dans `erreur`. */
export async function getSectionIntranet(
  groupId: string,
  exercice: string,
  lecteur: LecteurIntranet = LECTEUR_INTRANET,
): Promise<SectionIntranet> {
  const section: SectionIntranet = {
    saison: exercice,
    lecture: "directe dans l'Intranet SGDF (lecture seule, rien n'est stocké)",
    erreur: null,
    adhesions: null,
    dons_locaux: null,
    benevolat_valorise: null,
    prestation_activites: null,
  };
  try {
    const [recettesIntranet, valorisation] = await Promise.all([
      lecteur.recettes(exercice),
      lecteur.valorisation(exercice),
    ]);
    const recettes = await recettesParCategorie(groupId, exercice);
    section.adhesions = comparer('adhesions', recettesIntranet.adhesions.totalCents, recettes);
    section.dons_locaux = comparer('dons_locaux', recettesIntranet.donsLocaux.totalCents, recettes);
    section.prestation_activites = comparer(
      'prestation_activites',
      valorisation.prestation_activites.montantCents,
      recettes,
    );
    section.benevolat_valorise = {
      intranet_cents: valorisation.benevolat_valorise.montantCents,
      comptaweb_cents: null,
      ecart_cents: null,
      hors_comptabilite: true,
      note: 'Hors comptabilité : le bénévolat valorisé n\'a en général pas d\'écriture ; ce n\'est pas un écart.',
    };
  } catch (err) {
    section.erreur = `Intranet injoignable ou illisible : ${err instanceof Error ? err.message : String(err)}`;
  }
  return section;
}
