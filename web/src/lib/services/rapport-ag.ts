import { getDb } from '../db';
import { formatAmount } from '../format';
import { exerciceBounds, CATEGORIES_HORS_RESULTAT } from './overview';
import { horsFusionnesSql, horsReelSql } from './ecritures-status';
import { getBudgetVsReel, type BudgetVsReel } from './budget-vs-reel';
import { listComptesBancaires, type ComptesContext } from './comptes';
import { calculerSoldeBaloo } from './soldes-comptes';

// Chiffres du rapport financier de l'AG (#157) pour un exercice. LECTURE SEULE,
// base Baloo uniquement (copie Comptaweb du dernier sync_run) : aucun appel Comptaweb.

export interface LigneCategorie {
  categorie: string;
  charges_cents: number;
  produits_cents: number;
}

export interface CompteDeResultat {
  par_categorie: LigneCategorie[];
  total_charges_cents: number;
  total_produits_cents: number;
  /** produits − charges */
  resultat_cents: number;
}

export interface ResultatUnite {
  unite_id: string | null;
  code: string;
  nom: string;
  charges_cents: number;
  produits_cents: number;
  resultat_cents: number;
}

export interface TresorerieCompte {
  compte_id: string;
  code: string;
  nom: string;
  type_compte: string | null;
  debut_date: string;
  debut_cents: number | null;
  fin_date: string;
  fin_cents: number | null;
  erreur: string | null;
}

export interface TableauRapport {
  titre: string;
  colonnes: string[];
  lignes: (string | number | null)[][];
}

export interface RapportAg {
  exercice: string;
  periode: { debut: string; fin: string };
  compte_de_resultat: CompteDeResultat;
  resultat_par_unite: ResultatUnite[];
  tresorerie: TresorerieCompte[];
  budget: BudgetVsReel;
  exercice_precedent: {
    exercice: string;
    compte_de_resultat: CompteDeResultat;
    comparaison: {
      charges_ecart_cents: number;
      produits_ecart_cents: number;
      resultat_ecart_cents: number;
    };
  } | null;
  provenance: {
    source: 'base Baloo (copie Comptaweb du dernier sync_run)';
    last_sync_at: string | null;
    calcule_le: string;
    comptaweb_appele: false;
  };
  reste_ouvert: {
    ecritures_non_validees: number;
    detail: string;
  };
  tableaux: TableauRapport[];
}

const SANS_CATEGORIE = 'Sans catégorie';

function jourAvant(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

export function exercicePrecedent(exercice: string): string {
  const [a] = exercice.split('-').map(Number);
  return `${a - 1}-${a}`;
}

export async function compteDeResultat(groupId: string, exercice: string): Promise<CompteDeResultat> {
  const { start, end } = exerciceBounds(exercice);
  const exclus = CATEGORIES_HORS_RESULTAT.map(() => '?').join(',');
  const rows = await getDb()
    .prepare(
      `SELECT COALESCE(c.name, ?) AS categorie,
              COALESCE(SUM(CASE WHEN e.type = 'depense' THEN e.amount_cents ELSE 0 END), 0) AS charges,
              COALESCE(SUM(CASE WHEN e.type = 'recette' THEN e.amount_cents ELSE 0 END), 0) AS produits
       FROM ecritures e LEFT JOIN categories c ON c.id = e.category_id
       WHERE e.group_id = ? AND e.date_ecriture >= ? AND e.date_ecriture <= ?${horsReelSql()}
         AND (e.category_id IS NULL OR e.category_id NOT IN (${exclus}))
       GROUP BY COALESCE(c.name, ?) ORDER BY categorie`,
    )
    .all<{ categorie: string; charges: number; produits: number }>(
      SANS_CATEGORIE,
      groupId,
      start,
      end,
      ...CATEGORIES_HORS_RESULTAT,
      SANS_CATEGORIE,
    );
  const par_categorie = rows.map((r) => ({
    categorie: r.categorie,
    charges_cents: r.charges,
    produits_cents: r.produits,
  }));
  const charges = par_categorie.reduce((s, l) => s + l.charges_cents, 0);
  const produits = par_categorie.reduce((s, l) => s + l.produits_cents, 0);
  return {
    par_categorie,
    total_charges_cents: charges,
    total_produits_cents: produits,
    resultat_cents: produits - charges,
  };
}

async function ecrituresNonValidees(groupId: string, exercice: string): Promise<number> {
  const { start, end } = exerciceBounds(exercice);
  const row = await getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM ecritures
       WHERE group_id = ? AND date_ecriture >= ? AND date_ecriture <= ?
         AND status IN ('draft', 'pending_cw', 'pending_sync', 'divergent')`,
    )
    .get<{ n: number }>(groupId, start, end);
  return row?.n ?? 0;
}

async function aDesEcritures(groupId: string, exercice: string): Promise<boolean> {
  const { start, end } = exerciceBounds(exercice);
  const row = await getDb()
    .prepare(
      `SELECT COUNT(*) AS n FROM ecritures
       WHERE group_id = ? AND date_ecriture >= ? AND date_ecriture <= ?${horsFusionnesSql('')}`,
    )
    .get<{ n: number }>(groupId, start, end);
  return (row?.n ?? 0) > 0;
}

const eur = (c: number | null) => (c == null ? null : formatAmount(c));

export function construireTableaux(r: Omit<RapportAg, 'tableaux'>): TableauRapport[] {
  const cr = r.compte_de_resultat;
  const prec = r.exercice_precedent;
  const tableaux: TableauRapport[] = [
    {
      titre: `Compte de résultat ${r.exercice}`,
      colonnes: ['Catégorie', 'Charges', 'Produits'],
      lignes: [
        ...cr.par_categorie.map((l) => [l.categorie, eur(l.charges_cents), eur(l.produits_cents)]),
        ['Total', eur(cr.total_charges_cents), eur(cr.total_produits_cents)],
        ['Résultat (produits − charges)', null, eur(cr.resultat_cents)],
      ],
    },
    {
      titre: `Résultat par unité ${r.exercice}`,
      colonnes: ['Unité', 'Charges', 'Produits', 'Résultat'],
      lignes: [
        ...r.resultat_par_unite.map((u) => [
          u.nom,
          eur(u.charges_cents),
          eur(u.produits_cents),
          eur(u.resultat_cents),
        ]),
        ['Total', eur(cr.total_charges_cents), eur(cr.total_produits_cents), eur(cr.resultat_cents)],
      ],
    },
    {
      titre: `Trésorerie par compte ${r.exercice}`,
      colonnes: ['Compte', 'Début', 'Fin', 'Remarque'],
      lignes: r.tresorerie.map((t) => [
        t.nom,
        eur(t.debut_cents),
        eur(t.fin_cents),
        t.erreur,
      ]),
    },
    {
      titre: `Budget prévu / réel ${r.exercice}`,
      colonnes: [
        'Ensemble',
        'Dépenses prévues',
        'Dépenses réelles',
        'Écart dépenses',
        'Recettes prévues',
        'Recettes réelles',
        'Écart recettes',
      ],
      lignes: [
        ['Groupe', r.budget.groupe] as const,
        ...r.budget.unites.map((u) => [u.name, u] as const),
      ].map(([nom, b]) => [
        nom,
        eur(b.prevu_depenses_cents),
        eur(b.reel_depenses_cents),
        eur(b.ecart_depenses_cents),
        eur(b.prevu_recettes_cents),
        eur(b.reel_recettes_cents),
        eur(b.ecart_recettes_cents),
      ]),
    },
  ];
  if (prec) {
    const pcr = prec.compte_de_resultat;
    const noms = new Set([...cr.par_categorie, ...pcr.par_categorie].map((l) => l.categorie));
    const trouve = (c: CompteDeResultat, nom: string) =>
      c.par_categorie.find((l) => l.categorie === nom) ?? { charges_cents: 0, produits_cents: 0 };
    tableaux.push({
      titre: `Comparaison ${r.exercice} / ${prec.exercice}`,
      colonnes: [
        'Catégorie',
        `Charges ${r.exercice}`,
        `Charges ${prec.exercice}`,
        `Produits ${r.exercice}`,
        `Produits ${prec.exercice}`,
      ],
      lignes: [
        ...[...noms].sort().map((n) => [
          n,
          eur(trouve(cr, n).charges_cents),
          eur(trouve(pcr, n).charges_cents),
          eur(trouve(cr, n).produits_cents),
          eur(trouve(pcr, n).produits_cents),
        ]),
        [
          'Total',
          eur(cr.total_charges_cents),
          eur(pcr.total_charges_cents),
          eur(cr.total_produits_cents),
          eur(pcr.total_produits_cents),
        ],
        ['Résultat', eur(cr.resultat_cents), eur(pcr.resultat_cents), null, null],
      ],
    });
  }
  return tableaux;
}

export async function getRapportAg(
  ctx: ComptesContext,
  options: { exercice: string; lastSyncAt: string | null; maintenant: string },
): Promise<RapportAg> {
  const { exercice } = options;
  const { start, end } = exerciceBounds(exercice);
  const groupId = ctx.groupId;

  const [cr, budget, nonValidees] = await Promise.all([
    compteDeResultat(groupId, exercice),
    getBudgetVsReel({ groupId }, { exercice }),
    ecrituresNonValidees(groupId, exercice),
  ]);

  // Résultat par unité : mêmes écritures que le compte de résultat (le budget-vs-reel
  // applique le même filtre), plus une ligne « non affecté » pour que la somme tombe juste.
  const unites: ResultatUnite[] = budget.unites.map((u) => ({
    unite_id: u.unite_id,
    code: u.code,
    nom: u.name,
    charges_cents: u.reel_depenses_cents,
    produits_cents: u.reel_recettes_cents,
    resultat_cents: u.reel_recettes_cents - u.reel_depenses_cents,
  }));
  const na = budget.groupe_non_affecte;
  unites.push({
    unite_id: null,
    code: '',
    nom: 'Non affecté (sans unité)',
    charges_cents: na.reel_depenses_cents,
    produits_cents: na.reel_recettes_cents,
    resultat_cents: na.reel_recettes_cents - na.reel_depenses_cents,
  });

  // Trésorerie : solde Baloo au dernier jour avant l'exercice puis au dernier jour.
  const debutDate = jourAvant(start);
  const comptes = await listComptesBancaires(ctx, { statut: 'actif' });
  const tresorerie: TresorerieCompte[] = [];
  for (const c of comptes) {
    const debut = await calculerSoldeBaloo(c, comptes, groupId, debutDate, options.maintenant);
    const fin = await calculerSoldeBaloo(c, comptes, groupId, end, options.maintenant);
    tresorerie.push({
      compte_id: c.id,
      code: c.code,
      nom: c.nom,
      type_compte: c.type_compte,
      debut_date: debutDate,
      debut_cents: debut.solde_centimes,
      fin_date: end,
      fin_cents: fin.solde_centimes,
      erreur: debut.erreur ?? fin.erreur,
    });
  }

  const precNom = exercicePrecedent(exercice);
  let precedent: RapportAg['exercice_precedent'] = null;
  if (await aDesEcritures(groupId, precNom)) {
    const pcr = await compteDeResultat(groupId, precNom);
    precedent = {
      exercice: precNom,
      compte_de_resultat: pcr,
      comparaison: {
        charges_ecart_cents: cr.total_charges_cents - pcr.total_charges_cents,
        produits_ecart_cents: cr.total_produits_cents - pcr.total_produits_cents,
        resultat_ecart_cents: cr.resultat_cents - pcr.resultat_cents,
      },
    };
  }

  const base: Omit<RapportAg, 'tableaux'> = {
    exercice,
    periode: { debut: start, fin: end },
    compte_de_resultat: cr,
    resultat_par_unite: unites,
    tresorerie,
    budget,
    exercice_precedent: precedent,
    provenance: {
      source: 'base Baloo (copie Comptaweb du dernier sync_run)',
      last_sync_at: options.lastSyncAt,
      calcule_le: options.maintenant,
      comptaweb_appele: false,
    },
    reste_ouvert: {
      ecritures_non_validees: nonValidees,
      detail:
        "Écritures de l'exercice pas encore validées dans Comptaweb (brouillons, en cours d'envoi, en attente de sync, divergentes). " +
        "La checklist de fin d'exercice (totalBlocked) n'est pas encore disponible : ce nombre en tient lieu.",
    },
  };
  return { ...base, tableaux: construireTableaux(base) };
}
