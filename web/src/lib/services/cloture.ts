import { getDb } from '../db';
import { ensureDepotsSchema } from './depots';
import type { DbWrapper } from '../db';
import {
  controleEcrituresSansJustif,
  controleDepotsOrphelins,
  controleEcrituresNonRapprochees,
  controleEcrituresBrouillon,
  controleEcartsMiroir,
  type LigneControle,
} from './export/controles';
import { bornesPourExercice, type BornesExercice } from './export/bornes';

// Contrôle "mois clôturable" : source unique pour la page /cloture et le tool
// MCP `cloture_mois` (parité ADR-038). Lecture pure, sans effet de bord.

export interface ClotureBlocker {
  kind: 'ecriture_sans_justif' | 'justif_orphelin' | 'remb_non_termine' | 'abandon_non_termine';
  count: number;
  href: string;
  label: string;
  hint: string;
}

export interface ClotureReport {
  year: number;
  month: number; // 1-12
  monthLabel: string;
  blockers: ClotureBlocker[];
  totalBlocked: number;
}

export const FRENCH_MONTHS = [
  'janvier',
  'février',
  'mars',
  'avril',
  'mai',
  'juin',
  'juillet',
  'août',
  'septembre',
  'octobre',
  'novembre',
  'décembre',
];

export function previousMonth(today = new Date()): { year: number; month: number } {
  const year = today.getFullYear();
  const month = today.getMonth() + 1; // courant 1-12
  if (month === 1) return { year: year - 1, month: 12 };
  return { year, month: month - 1 };
}

export async function computeClotureReport(
  groupId: string,
  year: number,
  month: number,
): Promise<ClotureReport> {
  await ensureDepotsSchema();
  const db = getDb();

  const monthIdx = month - 1;
  const startDate = `${year}-${pad2(month)}-01`;
  const endDate = endOfMonthIso(year, month);

  // Un mois est une borne comme une autre : les contrôles de l'export
  // prennent leurs bornes en paramètre, donc la même règle métier sert ici
  // et là. Sans ça, "écriture sans justif" aurait deux définitions SQL
  // divergeables. `exercice` reste un libellé libre (pas un code d'exercice
  // comptable "2025-2026") : on le préfixe pour ne pas induire en erreur si
  // la valeur affleure un jour dans un affichage.
  const bornesMois: BornesExercice = {
    exercice: `mois ${year}-${pad2(month)}`,
    debut: startDate,
    fin: endDate,
    finInclusiveTs: `${endDate}T23:59:59Z`,
  };

  const [ecrSansJustif, depotsOrphelins, rembsNonTermine, abandonsNonTermine] =
    await Promise.all([
      controleEcrituresSansJustif(db, groupId, bornesMois),
      // Cumulatif : un dépôt orphelin jamais rattaché doit continuer de
      // bloquer la clôture, même s'il date d'un mois antérieur (cf. I4 —
      // une page "mois clôturable" vit de ce cumul, contrairement au
      // contrôle "écriture sans justif" qui reste mensuel à juste titre).
      controleDepotsOrphelins(db, groupId, bornesMois, { cumulatif: true }),
      lignesRembsNonTermines(db, groupId, bornesMois),
      lignesAbandonsNonTermines(db, groupId, bornesMois),
    ]);

  const blockers: ClotureBlocker[] = [
    {
      kind: 'ecriture_sans_justif',
      count: ecrSansJustif.lignes.length,
      href: '/inbox?period=tout',
      label: 'écriture(s) sans justif',
      hint: 'Lie un justif depuis l’inbox, ou marque "Pas de justif attendu".',
    },
    {
      kind: 'justif_orphelin',
      count: depotsOrphelins.lignes.length,
      href: '/inbox?period=tout',
      label: 'justif(s) orphelin(s)',
      hint: 'Rattache à une écriture ou rejette depuis l’inbox.',
    },
    {
      kind: 'remb_non_termine',
      count: rembsNonTermine.length,
      href: '/remboursements?status=a_traiter',
      label: 'remboursement(s) non terminé(s)',
      hint: 'Valide ou refuse depuis la fiche.',
    },
    {
      kind: 'abandon_non_termine',
      count: abandonsNonTermine.length,
      href: '/abandons?status=a_traiter',
      label: 'abandon(s) non envoyé(s) au national',
      hint: 'Valide puis envoie au national.',
    },
  ];

  const totalBlocked = blockers.reduce((sum, b) => sum + b.count, 0);
  const monthLabel = `${FRENCH_MONTHS[monthIdx]} ${year}`;

  return { year, month, monthLabel, blockers, totalBlocked };
}

// Remboursements / abandons que la clôture attend encore, sur des bornes
// quelconques (mois ou exercice) : une seule définition SQL pour les deux.
export async function lignesRembsNonTermines(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
): Promise<LigneControle[]> {
  const rows = await db
    .prepare(
      `SELECT id, demandeur, total_cents, date_depense, created_at, status
         FROM remboursements
        WHERE group_id = ?
          AND status NOT IN ('termine', 'refuse')
          AND COALESCE(date_depense, created_at) >= ?
          AND COALESCE(date_depense, created_at) <= ?
        ORDER BY COALESCE(date_depense, created_at), id`,
    )
    .all<{
      id: string;
      demandeur: string | null;
      total_cents: number;
      date_depense: string | null;
      created_at: string | null;
      status: string;
    }>(groupId, bornes.debut, bornes.finInclusiveTs);
  return rows.map((r) => ({
    id: r.id,
    date: r.date_depense ?? (r.created_at ? r.created_at.slice(0, 10) : null),
    libelle: r.demandeur ?? '',
    montantCents: r.total_cents,
    detail: `statut ${r.status}`,
  }));
}

export async function lignesAbandonsNonTermines(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
): Promise<LigneControle[]> {
  const rows = await db
    .prepare(
      `SELECT id, donateur, amount_cents, date_depense, status
         FROM abandons_frais
        WHERE group_id = ?
          AND status NOT IN ('envoye_national', 'refuse')
          AND date_depense >= ?
          AND date_depense <= ?
        ORDER BY date_depense, id`,
    )
    .all<{
      id: string;
      donateur: string | null;
      amount_cents: number;
      date_depense: string;
      status: string;
    }>(groupId, bornes.debut, bornes.fin);
  return rows.map((r) => ({
    id: r.id,
    date: r.date_depense,
    libelle: r.donateur ?? '',
    montantCents: r.amount_cents,
    detail: `statut ${r.status}`,
  }));
}

export interface SectionClotureExercice {
  cle:
    | 'ecritures_non_rapprochees'
    | 'ecritures_sans_justif'
    | 'ecritures_brouillon'
    | 'ecritures_non_envoyees_cw'
    | 'remboursements_non_termines'
    | 'abandons_non_termines'
    | 'justifs_orphelins';
  titre: string;
  /** true quand la section a au moins un élément : elle empêche la clôture. */
  bloque: boolean;
  count: number;
  elements: LigneControle[];
}

export interface ClotureExerciceReport {
  exercice: string;
  debut: string;
  fin: string;
  sections: SectionClotureExercice[];
  totalBlocked: number;
  cloturable: boolean;
}

// Checklist de fin d'exercice : les mêmes contrôles que la clôture mensuelle
// et que l'export d'archive, appliqués aux bornes de l'exercice. Lecture pure.
export async function computeClotureExercice(
  groupId: string,
  exercice: string,
): Promise<ClotureExerciceReport> {
  await ensureDepotsSchema();
  const db = getDb();
  const bornes = bornesPourExercice(exercice);

  const [nonRapprochees, sansJustif, brouillons, miroir, rembs, abandons, orphelins] =
    await Promise.all([
      controleEcrituresNonRapprochees(db, groupId, bornes),
      controleEcrituresSansJustif(db, groupId, bornes),
      controleEcrituresBrouillon(db, groupId, bornes),
      controleEcartsMiroir(db, groupId, bornes),
      lignesRembsNonTermines(db, groupId, bornes),
      lignesAbandonsNonTermines(db, groupId, bornes),
      controleDepotsOrphelins(db, groupId, bornes),
    ]);

  // « Non envoyée à Comptaweb » = pas encore matérialisée côté CW, hors
  // brouillons (déjà dans leur propre section : pas de double compte) et hors
  // divergentes (elles existent dans CW, l'écart est un autre sujet).
  const dejaCompte = new Set(
    [...brouillons.lignes, ...nonRapprochees.lignes].map((l) => l.id),
  );
  const nonEnvoyees = miroir[0].lignes.filter(
    (l) => !dejaCompte.has(l.id) && l.detail !== 'statut divergent',
  );

  const section = (
    cle: SectionClotureExercice['cle'],
    titre: string,
    elements: LigneControle[],
  ): SectionClotureExercice => ({
    cle,
    titre,
    bloque: elements.length > 0,
    count: elements.length,
    elements,
  });

  const sections = [
    section('ecritures_non_rapprochees', nonRapprochees.titre, nonRapprochees.lignes),
    section('ecritures_sans_justif', sansJustif.titre, sansJustif.lignes),
    section('ecritures_brouillon', brouillons.titre, brouillons.lignes),
    section('ecritures_non_envoyees_cw', 'Écritures non envoyées à Comptaweb', nonEnvoyees),
    section('remboursements_non_termines', 'Remboursements non terminés', rembs),
    section('abandons_non_termines', 'Abandons non envoyés au national', abandons),
    section('justifs_orphelins', orphelins.titre, orphelins.lignes),
  ];
  const totalBlocked = sections.reduce((n, s) => n + s.count, 0);
  return {
    exercice,
    debut: bornes.debut,
    fin: bornes.fin,
    sections,
    totalBlocked,
    cloturable: totalBlocked === 0,
  };
}

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

function endOfMonthIso(year: number, month: number): string {
  // Dernier jour du mois : new Date(y, m, 0) où m est 1-12 (0 = mois précédent)
  const last = new Date(year, month, 0).getDate();
  return `${year}-${pad2(month)}-${pad2(last)}`;
}
