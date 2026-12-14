import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '@/lib/db';
import { captureTools, parseToolResult } from './test-helpers';
import { registerSoldesComptesTools } from '../soldes-comptes';

let testDb: DbWrapper;
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, getDb: () => testDb };
});

// Frontière Comptaweb : on remplace les lectures réseau, le reste est réel.
const cw = vi.hoisted(() => ({
  rapprochement: vi.fn(),
  caisse: vi.fn(),
}));
vi.mock('@/lib/comptaweb', () => ({
  withAutoReLogin: async (fn: (cfg: unknown) => unknown) => fn({}),
  fetchSoldeRapprochement: cw.rapprochement,
  fetchCaisseGestion: cw.caisse,
}));

const RAPPROCHEMENT_OK = {
  idCompte: 791,
  libelleCompte: 'Compte courant',
  comptesProposes: [{ id: 791, libelle: 'Compte courant' }],
  soldeCentimes: 100000,
  nature: 'comptable',
  dateSolde: null,
};

async function seed(): Promise<void> {
  testDb = wrapClient(createClient({ url: 'file::memory:' }));
  // ensureBusinessSchema mémorise qu'il a tourné : module neuf pour chaque base en mémoire.
  vi.resetModules();
  const { ensureBusinessSchema } = await import('@/lib/db/business-schema');
  await ensureBusinessSchema();
  await testDb.exec(`
    INSERT OR IGNORE INTO groupes (id, code, nom) VALUES ('g-test', 'g-test', 'Groupe test');
    INSERT INTO comptes_bancaires (id, group_id, code, nom, type_compte, comptaweb_id, statut, solde_ouverture_cents, solde_ouverture_date)
      VALUES ('cpt-courant', 'g-test', 'courant', 'Compte courant', 'courant', 791, 'actif', 100000, '2026-01-01'),
             ('cpt-caisse', 'g-test', 'caisse', 'Caisse', 'caisse', 141, 'actif', 5000, '2026-01-01'),
             ('cpt-ferme', 'g-test', 'vieux', 'Ancien', 'courant', 1, 'ferme', 0, '2020-01-01');
    INSERT INTO modes_paiement (id, name) VALUES ('mp-esp', 'Espèces'), ('mp-vir', 'Virement');
    INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status, mode_paiement_id)
      VALUES ('E1', 'g-test', '2026-02-01', 'Inscriptions', 30000, 'recette', 'mirror', 'mp-vir'),
             ('E2', 'g-test', '2026-03-01', 'Courses', 12000, 'depense', 'mirror', NULL),
             ('E6', 'g-test', '2026-02-20', 'Vente en espèces', 8000, 'recette', 'mirror', 'mp-esp'),
             ('E7', 'g-test', '2026-02-21', 'Achat en espèces', 3000, 'depense', 'mirror', 'mp-esp'),
             ('E3', 'g-test', '2025-12-31', 'Avant ouverture', 99999, 'recette', 'mirror', NULL),
             ('E4', 'g-test', '2026-04-01', 'Après la date', 77700, 'recette', 'mirror', NULL),
             ('E5', 'g-test', '2026-02-15', 'Doublon fusionné', 5000, 'recette', 'fusionne', NULL);
    INSERT INTO mouvements_caisse (id, group_id, date_mouvement, description, amount_cents, type, status)
      VALUES ('CAI-1', 'g-test', '2026-02-10', 'Vente', 2000, 'entree', 'saisi'),
             ('CAI-2', 'g-test', '2026-02-11', 'Achat', -500, 'sortie', 'saisi');
  `);
}

type Soldes = {
  date: string;
  methode_calcul_baloo: string;
  comptes: Array<{
    compte_id: string;
    baloo: { solde_centimes: number | null; erreur: string | null; calcule_le: string; a_la_date: string };
    comptaweb: { solde_centimes: number | null; erreur: string | null; lu_le: string };
    ecart_centimes: number | null;
    ecart_note: string | null;
  }>;
};

async function appeler(input: Record<string, unknown> = {}): Promise<Soldes> {
  const tools = captureTools(registerSoldesComptesTools);
  return parseToolResult(await tools.soldes_comptes.handler(input)) as Soldes;
}
const compte = (r: Soldes, id: string) => r.comptes.find((c) => c.compte_id === id)!;
const AUJOURDHUI = new Date().toISOString().slice(0, 10);

describe('#153 soldes_comptes', () => {
  beforeEach(async () => {
    await seed();
    cw.rapprochement.mockReset().mockResolvedValue(RAPPROCHEMENT_OK);
    cw.caisse.mockReset().mockResolvedValue({ soldeCentimes: 6500 });
  });

  it('description : appel Comptaweb en direct, lecture seule, rien écrit', () => {
    const tools = captureTools(registerSoldesComptesTools);
    const d = tools.soldes_comptes.description;
    expect(d).toMatch(/Comptaweb en direct/);
    expect(d).toMatch(/lecture seule/i);
    expect(d).toMatch(/n'écrit rien/);
  });

  it("calcule le solde Baloo (ouverture + mouvements), lit Comptaweb et donne l'écart avec les dates", async () => {
    const r = await appeler({ date: AUJOURDHUI });
    expect(r.comptes.map((c) => c.compte_id).sort()).toEqual(['cpt-caisse', 'cpt-courant']);

    // 100000 + 30000 − 12000 + 77700 (E4 est daté d'avant aujourd'hui) ; E3 (avant ouverture) et E5 (fusionné) exclus.
    const courant = compte(r, 'cpt-courant');
    expect(courant.baloo.solde_centimes).toBe(195700);
    expect(courant.comptaweb.solde_centimes).toBe(100000);
    expect(courant.ecart_centimes).toBe(95700);
    expect(courant.baloo.calcule_le).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(courant.comptaweb.lu_le).toMatch(/^\d{4}-\d{2}-\d{2}T/);

    const caisse = compte(r, 'cpt-caisse');
    expect(caisse.baloo.solde_centimes).toBe(6500);
    expect(caisse.comptaweb.solde_centimes).toBe(6500);
    expect(caisse.ecart_centimes).toBe(0);

    expect(r.methode_calcul_baloo).toMatch(/solde d'ouverture/);
    expect(r.methode_calcul_baloo).toMatch(/somme des mouvements/);
  });

  it("à une date passée, ne compte que les mouvements jusque-là et n'invente pas d'écart", async () => {
    const r = await appeler({ date: '2026-03-15' });
    const courant = compte(r, 'cpt-courant');
    expect(courant.baloo.solde_centimes).toBe(118000);
    expect(courant.baloo.a_la_date).toBe('2026-03-15');
    expect(courant.ecart_centimes).toBeNull();
    expect(courant.ecart_note).toMatch(/Comptaweb donne le solde d'aujourd'hui/);
  });

  it("sans solde d'ouverture, le dit au lieu d'un chiffre ; sans comptaweb_id aussi", async () => {
    await testDb.exec(
      "UPDATE comptes_bancaires SET solde_ouverture_cents = NULL, comptaweb_id = NULL WHERE id = 'cpt-courant'",
    );
    const r = await appeler({ date: AUJOURDHUI });
    const courant = compte(r, 'cpt-courant');
    expect(courant.baloo.solde_centimes).toBeNull();
    expect(courant.baloo.erreur).toMatch(/solde d'ouverture/);
    expect(courant.comptaweb.solde_centimes).toBeNull();
    expect(courant.comptaweb.erreur).toMatch(/comptaweb_id/);
    expect(courant.ecart_centimes).toBeNull();
    // l'autre compte reste calculé
    expect(compte(r, 'cpt-caisse').baloo.solde_centimes).toBe(6500);
  });

  it('Comptaweb injoignable : les soldes Baloo sont renvoyés, une erreur par compte', async () => {
    cw.rapprochement.mockRejectedValue(new Error('timeout'));
    cw.caisse.mockRejectedValue(new Error('timeout'));
    const r = await appeler({ date: AUJOURDHUI });
    expect(r.comptes).toHaveLength(2);
    for (const c of r.comptes) {
      expect(c.baloo.solde_centimes).not.toBeNull();
      expect(c.comptaweb.solde_centimes).toBeNull();
      expect(c.comptaweb.erreur).toMatch(/Comptaweb injoignable : timeout/);
      expect(c.ecart_centimes).toBeNull();
    }
  });

  it("un compte bancaire que la page de rapprochement n'affiche pas : erreur, pas le solde d'un autre compte", async () => {
    await testDb.exec("UPDATE comptes_bancaires SET comptaweb_id = 999 WHERE id = 'cpt-courant'");
    const r = await appeler({ date: AUJOURDHUI });
    const courant = compte(r, 'cpt-courant');
    expect(courant.comptaweb.solde_centimes).toBeNull();
    expect(courant.comptaweb.erreur).toMatch(/n'affiche que le compte 791/);
  });

  it("une page de rapprochement sans solde : erreur pour le compte, pas de zéro", async () => {
    cw.rapprochement.mockResolvedValue({ ...RAPPROCHEMENT_OK, soldeCentimes: null, nature: null });
    const courant = compte(await appeler({ date: AUJOURDHUI }), 'cpt-courant');
    expect(courant.comptaweb.solde_centimes).toBeNull();
    expect(courant.comptaweb.erreur).toMatch(/aucun solde/);
  });

  it("deux comptes courants actifs : les écritures ne sont rattachées à aucun, Baloo le dit", async () => {
    await testDb.exec(
      "INSERT INTO comptes_bancaires (id, group_id, code, nom, type_compte, statut, solde_ouverture_cents, solde_ouverture_date) VALUES ('cpt-b', 'g-test', 'b', 'Second', 'courant', 'actif', 0, '2026-01-01')",
    );
    const r = await appeler({ date: AUJOURDHUI });
    expect(compte(r, 'cpt-courant').baloo.solde_centimes).toBeNull();
    expect(compte(r, 'cpt-courant').baloo.erreur).toMatch(/pas rattachées/);
  });
});
