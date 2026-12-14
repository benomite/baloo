// Une écriture globale `agrege_remplace` (ou `supprimee_cw`) et ses ventilations
// ne doivent compter qu'une fois dans le réel et le résultat.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';
import { getBudgetVsReel } from '../budget-vs-reel';

let testDb: DbWrapper;
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return { ...actual, getDb: () => testDb };
});

const SETUP_SQL = `
  CREATE TABLE unites (id TEXT PRIMARY KEY, group_id TEXT, code TEXT, name TEXT);
  CREATE TABLE budgets (id TEXT PRIMARY KEY, group_id TEXT, saison TEXT, statut TEXT, vote_le TEXT);
  CREATE TABLE budget_lignes (id TEXT PRIMARY KEY, budget_id TEXT, unite_id TEXT, type TEXT, amount_cents INTEGER);
  CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT);
  CREATE TABLE ecritures (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL, unite_id TEXT, date_ecriture TEXT NOT NULL,
    amount_cents INTEGER NOT NULL, type TEXT NOT NULL, category_id TEXT, status TEXT NOT NULL DEFAULT 'mirror'
  );
  INSERT INTO categories VALUES ('cat-cot', 'Cotisations');
  INSERT INTO ecritures VALUES
    ('G', 'g1', NULL, '2026-02-01', 10000, 'recette', 'cat-cot', 'agrege_remplace'),
    ('V1', 'g1', NULL, '2026-02-01', 6000, 'recette', 'cat-cot', 'mirror'),
    ('V2', 'g1', NULL, '2026-02-01', 4000, 'recette', 'cat-cot', 'mirror'),
    ('S', 'g1', NULL, '2026-02-02', 777, 'recette', 'cat-cot', 'supprimee_cw'),
    ('GD', 'g1', NULL, '2026-02-01', 3000, 'depense', 'cat-cot', 'agrege_remplace'),
    ('D1', 'g1', NULL, '2026-02-01', 3000, 'depense', 'cat-cot', 'mirror');
`;

beforeEach(async () => {
  const client = createClient({ url: 'file::memory:' });
  await client.executeMultiple(SETUP_SQL);
  testDb = wrapClient(client);
});

describe('écritures hors réel (agrege_remplace, supprimee_cw)', () => {
  it("getBudgetVsReel : la globale remplacée n'est pas comptée en plus de ses ventilations", async () => {
    const r = await getBudgetVsReel({ groupId: 'g1' }, { exercice: '2025-2026' }, testDb);
    expect(r.groupe.reel_recettes_cents).toBe(10000);
    expect(r.groupe.reel_depenses_cents).toBe(3000);
  });

  it('compteDeResultat : produits et charges comptés une fois', async () => {
    const { compteDeResultat } = await import('../rapport-ag');
    const cr = await compteDeResultat('g1', '2025-2026');
    expect(cr.total_produits_cents).toBe(10000);
    expect(cr.total_charges_cents).toBe(3000);
    expect(cr.resultat_cents).toBe(7000);
  });

  it('recettesParCategorie (section Intranet) : recettes comptées une fois', async () => {
    const { getSectionIntranet } = await import('../intranet-chiffres');
    const s = await getSectionIntranet('g1', '2025-2026', {
      recettes: async () => ({
        saison: '2025-2026',
        adhesions: { totalCents: 10000, lignes: [] },
        donsLocaux: { totalCents: 0, lignes: [] },
      }),
      valorisation: async () => ({
        saison: '2025-2026',
        benevolat_valorise: { montantCents: 0, elements: [] },
        prestation_activites: { montantCents: 0, elements: [] },
      }),
    } as never);
    expect(s.erreur).toBeNull();
    expect(s.adhesions?.comptaweb_cents).toBe(10000);
    expect(s.adhesions?.ecart_cents).toBe(0);
  });
});
