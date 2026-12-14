import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '@/lib/db';
import { captureTools, parseToolResult } from './test-helpers';
import { registerRapportAgTools } from '../rapport-ag';
import { formatAmount } from '@/lib/format';

let testDb: DbWrapper;
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, getDb: () => testDb };
});
// Si le tool touchait Comptaweb, ce mock ferait échouer le test.
vi.mock('@/lib/comptaweb', () => ({
  withAutoReLogin: () => {
    throw new Error('Comptaweb ne doit pas être appelé');
  },
  fetchSoldeRapprochement: () => {
    throw new Error('Comptaweb ne doit pas être appelé');
  },
  fetchCaisseGestion: () => {
    throw new Error('Comptaweb ne doit pas être appelé');
  },
}));

async function seed(): Promise<void> {
  testDb = wrapClient(createClient({ url: 'file::memory:' }));
  vi.resetModules();
  const { ensureBusinessSchema } = await import('@/lib/db/business-schema');
  await ensureBusinessSchema();
  await testDb.exec(`
    INSERT OR IGNORE INTO groupes (id, code, nom) VALUES ('g-test', 'g-test', 'Groupe test');
    INSERT INTO unites (id, group_id, code, name) VALUES ('u-lj', 'g-test', 'LJ', 'Louveteaux'), ('u-sg', 'g-test', 'SG', 'Scouts');
    INSERT INTO categories (id, name) VALUES ('cat-a', 'Activités'), ('cat-i', 'Inscriptions'),
      ('cat-depot-especes', 'Dépôt d''espèces'), ('cat-flux-structures', 'Flux entre structures');
    INSERT INTO comptes_bancaires (id, group_id, code, nom, type_compte, comptaweb_id, statut, solde_ouverture_cents, solde_ouverture_date)
      VALUES ('cpt-courant', 'g-test', 'courant', 'Compte courant', 'courant', 791, 'actif', 100000, '2025-01-01'),
             ('cpt-livret', 'g-test', 'livret', 'Livret', 'livret', 2, 'actif', NULL, NULL);
    INSERT INTO ecritures (id, group_id, unite_id, category_id, date_ecriture, description, amount_cents, type, status)
      VALUES ('E1', 'g-test', 'u-lj', 'cat-i', '2025-10-01', 'Inscriptions LJ', 50000, 'recette', 'mirror'),
             ('E2', 'g-test', 'u-lj', 'cat-a', '2025-11-01', 'Sortie LJ', 20000, 'depense', 'mirror'),
             ('E3', 'g-test', 'u-sg', 'cat-a', '2026-01-01', 'Camp SG', 15000, 'depense', 'mirror'),
             ('E4', 'g-test', NULL, 'cat-i', '2026-02-01', 'Don', 3000, 'recette', 'mirror'),
             ('E5', 'g-test', NULL, NULL, '2026-03-01', 'Divers', 1000, 'depense', 'draft'),
             ('E6', 'g-test', NULL, 'cat-depot-especes', '2026-03-02', 'Dépôt', 9999, 'depense', 'mirror'),
             ('E7', 'g-test', NULL, 'cat-flux-structures', '2026-03-03', 'Flux', 8888, 'recette', 'mirror'),
             ('E8', 'g-test', NULL, 'cat-a', '2026-03-04', 'Doublon', 7777, 'depense', 'fusionne'),
             ('E9', 'g-test', 'u-sg', 'cat-i', '2024-10-01', 'Précédent', 10000, 'recette', 'mirror'),
             ('E10', 'g-test', 'u-sg', 'cat-a', '2024-11-01', 'Précédent', 4000, 'depense', 'mirror');
    INSERT INTO budgets (id, group_id, saison, statut) VALUES ('b1', 'g-test', '2025-2026', 'vote');
    INSERT INTO budget_lignes (id, budget_id, unite_id, libelle, type, amount_cents)
      VALUES ('L1', 'b1', 'u-lj', 'Activités', 'depense', 25000), ('L2', 'b1', 'u-lj', 'Inscriptions', 'recette', 45000);
    INSERT INTO sync_runs (id, group_id, started_at, finished_at, status, trigger, created_at)
      VALUES ('s1', 'g-test', '2026-12-01T09:00:00Z', '2026-12-01T10:00:00Z', 'ok', 'manual', '2026-12-01T09:00:00Z');
  `);
}

type Rapport = {
  compte_de_resultat: {
    par_categorie: { categorie: string; charges_cents: number; produits_cents: number }[];
    total_charges_cents: number;
    total_produits_cents: number;
    resultat_cents: number;
  };
  resultat_par_unite: { nom: string; resultat_cents: number }[];
  tresorerie: { code: string; debut_cents: number | null; fin_cents: number | null; erreur: string | null }[];
  budget: { groupe: { prevu_depenses_cents: number; reel_depenses_cents: number }; unites: unknown[] };
  exercice_precedent: { exercice: string; compte_de_resultat: { resultat_cents: number } } | null;
  provenance: { last_sync_at: string; comptaweb_appele: boolean };
  reste_ouvert: { ecritures_non_validees: number };
  tableaux: { titre: string; colonnes: string[]; lignes: unknown[][] }[];
};

describe('rapport_ag', () => {
  const tools = captureTools(registerRapportAgTools);
  beforeEach(seed);

  it('la description dit ce qui appelle Comptaweb et ce qui ne l\'appelle pas', () => {
    const d = tools.rapport_ag.description;
    expect(d).toMatch(/n'appelle PAS Comptaweb/);
    expect(d).toMatch(/soldes_comptes/);
    expect(d).toMatch(/lecture seule/);
    expect(d).toMatch(/dernier sync_run/);
  });

  it('résultat = produits − charges, hors transferts et fusionnés', async () => {
    const r = parseToolResult(await tools.rapport_ag.handler({ exercice: '2025-2026' })) as Rapport;
    const cr = r.compte_de_resultat;
    // produits : 50000 + 3000 ; charges : 20000 + 15000 + 1000 (E6/E7 hors résultat, E8 fusionné)
    expect(cr.total_produits_cents).toBe(53000);
    expect(cr.total_charges_cents).toBe(36000);
    expect(cr.resultat_cents).toBe(cr.total_produits_cents - cr.total_charges_cents);
    expect(cr.resultat_cents).toBe(17000);
    expect(cr.par_categorie.reduce((s, l) => s + l.produits_cents - l.charges_cents, 0)).toBe(17000);
    expect(cr.par_categorie.map((l) => l.categorie)).toEqual(['Activités', 'Inscriptions', 'Sans catégorie']);
  });

  it('le résultat par unité se somme au résultat total', async () => {
    const r = parseToolResult(await tools.rapport_ag.handler({ exercice: '2025-2026' })) as Rapport;
    const somme = r.resultat_par_unite.reduce((s, u) => s + u.resultat_cents, 0);
    expect(somme).toBe(r.compte_de_resultat.resultat_cents);
    expect(r.resultat_par_unite.find((u) => u.nom === 'Louveteaux')?.resultat_cents).toBe(30000);
    expect(r.resultat_par_unite.find((u) => u.nom === 'Scouts')?.resultat_cents).toBe(-15000);
  });

  it('trésorerie début / fin, budget, exercice précédent, provenance, reste ouvert', async () => {
    const r = parseToolResult(await tools.rapport_ag.handler({ exercice: '2025-2026' })) as Rapport;
    const courant = r.tresorerie.find((t) => t.code === 'courant')!;
    // début (31/08/2025) : ouverture 100000, aucune écriture depuis le 01/01/2025.
    expect(courant.debut_cents).toBe(100000);
    // fin (31/08/2026) : mouvements bancaires réels, transferts compris, fusionné exclu.
    expect(courant.fin_cents).toBe(100000 + 50000 - 20000 - 15000 + 3000 - 1000 - 9999 + 8888);
    expect(r.tresorerie.find((t) => t.code === 'livret')?.erreur).toMatch(/solde d'ouverture/);
    expect(r.budget.groupe.prevu_depenses_cents).toBe(25000);
    expect(r.budget.groupe.reel_depenses_cents).toBe(36000);
    expect(r.exercice_precedent?.exercice).toBe('2024-2025');
    expect(r.exercice_precedent?.compte_de_resultat.resultat_cents).toBe(6000);
    expect(r.provenance).toMatchObject({ last_sync_at: '2026-12-01T10:00:00Z', comptaweb_appele: false });
    expect(r.reste_ouvert.ecritures_non_validees).toBe(1);
  });

  it('pas d\'exercice précédent → null ; tableaux nommés', async () => {
    const r = parseToolResult(await tools.rapport_ag.handler({ exercice: '2024-2025' })) as Rapport;
    expect(r.exercice_precedent).toBeNull();
    const r2 = parseToolResult(await tools.rapport_ag.handler({ exercice: '2025-2026' })) as Rapport;
    expect(r2.tableaux.map((t) => t.titre)).toEqual([
      'Compte de résultat 2025-2026',
      'Résultat par unité 2025-2026',
      'Trésorerie par compte 2025-2026',
      'Budget prévu / réel 2025-2026',
      'Comparaison 2025-2026 / 2024-2025',
    ]);
    const t = r2.tableaux[0];
    expect(t.colonnes).toEqual(['Catégorie', 'Charges', 'Produits']);
    for (const l of t.lignes) expect(l).toHaveLength(t.colonnes.length);
    expect(t.lignes.at(-1)).toEqual(['Résultat (produits − charges)', null, formatAmount(17000)]);
  });

  it.each(['2025', '2025-2027', 'abc'])('exercice mal formé %s → isError', async (ex) => {
    const r = (await tools.rapport_ag.handler({ exercice: ex })) as { isError?: boolean };
    expect(r.isError).toBe(true);
  });
});
