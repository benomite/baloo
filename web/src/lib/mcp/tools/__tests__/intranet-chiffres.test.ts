import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '@/lib/db';
import { captureTools, parseToolResult } from './test-helpers';
import { registerRapportAgTools } from '../rapport-ag';
import { registerOverviewTools } from '../overview';

let testDb: DbWrapper;
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, getDb: () => testDb };
});

// Faux client Intranet : aucune requête réseau.
const intranet = vi.hoisted(() => ({
  recettes: vi.fn(),
  valorisation: vi.fn(),
}));
vi.mock('@/lib/intranet/pilotage-recettes', () => ({ pilotageRecettes: intranet.recettes }));
vi.mock('@/lib/intranet/valorisation', () => ({ lireValorisation: intranet.valorisation }));

const RECETTES = {
  saison: '2025-2026',
  adhesions: { totalCents: 60000, lignes: [] },
  donsLocaux: { totalCents: 5000, lignes: [] },
};
const VALORISATION = {
  saison: '2025-2026',
  benevolat_valorise: { montantCents: 123400, elements: [] },
  prestation_activites: { montantCents: 20000, elements: [] },
};

async function seed(): Promise<void> {
  testDb = wrapClient(createClient({ url: 'file::memory:' }));
  vi.resetModules();
  const { ensureBusinessSchema } = await import('@/lib/db/business-schema');
  await ensureBusinessSchema();
  await testDb.exec(`
    INSERT OR IGNORE INTO groupes (id, code, nom) VALUES ('g-test', 'g-test', 'Groupe test');
    INSERT INTO categories (id, name) VALUES ('cat-cot', 'Cotisations'), ('cat-don', 'Dons'),
      ('cat-caf', 'Prestation de service CAF'), ('cat-act', 'Activités'),
      ('cat-abandon', 'Abandon de frais'),
      ('cat-depot-especes', 'Dépôt d''espèces'), ('cat-flux-structures', 'Flux entre structures');
    INSERT INTO ecritures (id, group_id, category_id, date_ecriture, description, amount_cents, type, status)
      VALUES ('E1', 'g-test', 'cat-cot', '2025-10-01', 'Cotisations', 50000, 'recette', 'mirror'),
             ('E2', 'g-test', 'cat-cot', '2026-01-01', 'Cotisations 2', 4000, 'recette', 'mirror'),
             ('E3', 'g-test', 'cat-don', '2026-02-01', 'Don', 3000, 'recette', 'mirror'),
             ('E4', 'g-test', 'cat-caf', '2026-03-01', 'CAF', 25000, 'recette', 'mirror'),
             ('E5', 'g-test', 'cat-act', '2026-03-01', 'Sortie', 9000, 'depense', 'mirror'),
             ('E6', 'g-test', 'cat-abandon', '2026-03-01', 'Abandon', 700, 'recette', 'mirror'),
             ('E7', 'g-test', 'cat-cot', '2026-03-01', 'Doublon', 999, 'recette', 'fusionne'),
             ('E8', 'g-test', 'cat-cot', '2024-10-01', 'Autre exercice', 888, 'recette', 'mirror');
  `);
}

type Intranet = {
  saison: string;
  erreur: string | null;
  adhesions: { intranet_cents: number; comptaweb_cents: number; ecart_cents: number; categories: string[] } | null;
  dons_locaux: { intranet_cents: number; comptaweb_cents: number; ecart_cents: number } | null;
  prestation_activites: { intranet_cents: number; comptaweb_cents: number; ecart_cents: number } | null;
  benevolat_valorise: {
    intranet_cents: number;
    comptaweb_cents: null;
    ecart_cents: null;
    hors_comptabilite: boolean;
  } | null;
};

describe.each([
  ['rapport_ag', registerRapportAgTools, 'rapport_ag'],
  ['vue_ensemble', registerOverviewTools, 'vue_ensemble'],
] as const)('section intranet de %s', (_nom, register, tool) => {
  const tools = captureTools(register);
  const appeler = (params: Record<string, unknown>) =>
    tools[tool].handler({ exercice: '2025-2026', ...params });
  beforeEach(async () => {
    vi.clearAllMocks();
    intranet.recettes.mockResolvedValue(RECETTES);
    intranet.valorisation.mockResolvedValue(VALORISATION);
    await seed();
  });

  it("les descriptions disent qu'avec l'option, l'Intranet est lu en direct", () => {
    expect(tools[tool].description).toMatch(/avec_intranet: true/);
    expect(tools[tool].description).toMatch(/Intranet SGDF EN DIRECT/);
  });

  it('sans option : pas de section intranet, Intranet non appelé', async () => {
    const r = parseToolResult(await appeler({})) as { intranet?: unknown };
    expect(r.intranet).toBeUndefined();
    expect(intranet.recettes).not.toHaveBeenCalled();
    expect(intranet.valorisation).not.toHaveBeenCalled();
  });

  it('calcule les écarts Intranet − Comptaweb, bénévolat hors comptabilité', async () => {
    const r = parseToolResult(await appeler({ avec_intranet: true })) as { intranet: Intranet };
    const i = r.intranet;
    expect(i.erreur).toBeNull();
    expect(intranet.recettes).toHaveBeenCalledWith('2025-2026');
    // Comptaweb : 50000 + 4000 (fusionné et autre exercice exclus)
    expect(i.adhesions).toMatchObject({
      intranet_cents: 60000,
      comptaweb_cents: 54000,
      ecart_cents: 6000,
      categories: ['Cotisations'],
    });
    // « Abandon de frais » n'est pas un don
    expect(i.dons_locaux).toMatchObject({ intranet_cents: 5000, comptaweb_cents: 3000, ecart_cents: 2000 });
    expect(i.prestation_activites).toMatchObject({
      intranet_cents: 20000,
      comptaweb_cents: 25000,
      ecart_cents: -5000,
    });
    expect(i.benevolat_valorise).toEqual(
      expect.objectContaining({
        intranet_cents: 123400,
        comptaweb_cents: null,
        ecart_cents: null,
        hors_comptabilite: true,
      }),
    );
  });

  it("Intranet en panne : le reste sort, la section porte l'erreur", async () => {
    intranet.recettes.mockRejectedValue(new Error('Session expirée'));
    const res = (await appeler({ avec_intranet: true })) as { isError?: boolean };
    expect(res.isError).toBeUndefined();
    const r = parseToolResult(res) as { exercice?: string; intranet: Intranet };
    expect(r.intranet.erreur).toMatch(/Session expirée/);
    expect(r.intranet.adhesions).toBeNull();
    expect(r.intranet.benevolat_valorise).toBeNull();
    if (tool === 'rapport_ag') expect(r).toHaveProperty('compte_de_resultat');
    else expect(r.exercice).toBe('2025-2026');
  });
});
