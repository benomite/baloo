// #70 — Le MCP valide un brouillon bancaire et l'envoie à Comptaweb (aperçu,
// puis envoi réel sur confirmation explicite), et crée lui-même un brouillon
// annoncé avant sa ligne bancaire. Bout en bout par les tools MCP : le
// sync_run qui suit reconnaît l'écriture envoyée, et la ligne bancaire qui
// arrive est rattachée au brouillon annoncé — jamais de doublon.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../../db';
import { ensureSyncRunsSchema, ensureReconcileSchema } from '../../../db/business-schema';
import { runSyncCycle } from '../../../services/sync-cycle';
import type {
  CwEcritureRow,
  EcritureBancaireNonRapprochee,
  EcritureComptableNonRapprochee,
} from '../../../comptaweb/types';
import { formatAmount } from '../../../format';
import { registerAllTools } from '../../register-all';
import { captureTools, parseToolResult, type CapturedTool } from './test-helpers';

let testDb: DbWrapper;
vi.mock('../../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../db')>();
  return { ...actual, getDb: () => testDb };
});

// Comptaweb simulé : la création (aperçu ou réelle) et le rapprochement bancaire.
const cw = vi.hoisted(() => ({
  createEcriture: vi.fn(),
  bancaires: [] as unknown[],
  comptables: [] as unknown[],
}));
vi.mock('../../../comptaweb/env-loader', () => ({ ensureComptawebEnv: () => {} }));
vi.mock('../../../comptaweb', () => ({
  withAutoReLogin: async (cb: (cfg: unknown) => unknown) => cb({}),
  withComptaweb: async (_cwId: number, cb: (cfg: unknown) => unknown) => cb({}),
  createEcriture: (...args: unknown[]) => cw.createEcriture(...args),
  listRapprochementBancaire: async () => ({
    idCompte: 1,
    libelleCompte: 'Banque',
    ecrituresBancaires: cw.bancaires,
    ecrituresComptables: cw.comptables,
  }),
  scrapeListeEcritures: vi.fn(),
  scrapeEcritureDetail: vi.fn(),
  ComptawebSessionExpiredError: class extends Error {},
}));
vi.mock('../../../services/exercice-pour-ecriture', () => ({
  resoudreExercicePourDate: async () => ({ code: '2026-2027', cwId: 1, debut: '2026-09-01', fin: '2027-08-31' }),
}));

const G = 'g-test';

async function setup(): Promise<void> {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  testDb = wrapClient(client);
  await testDb.exec(`
    CREATE TABLE ecritures (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL, unite_id TEXT, date_ecriture TEXT NOT NULL,
      description TEXT NOT NULL, amount_cents INTEGER NOT NULL, type TEXT NOT NULL,
      mode_transfert TEXT, category_id TEXT, mode_paiement_id TEXT, activite_id TEXT, carte_id TEXT,
      numero_piece TEXT, cw_numero_piece TEXT, status TEXT NOT NULL DEFAULT 'draft',
      justif_attendu INTEGER NOT NULL DEFAULT 1, comptaweb_synced INTEGER NOT NULL DEFAULT 0,
      ligne_bancaire_id INTEGER, ligne_bancaire_sous_index INTEGER, comptaweb_ecriture_id INTEGER,
      ventilation_group_id TEXT, libelle_origine TEXT, fusionne_dans_id TEXT,
      attend_ligne_bancaire INTEGER, tiers_categ TEXT, tiers_structure TEXT, notes TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-10-01T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-10-01T00:00:00Z'
    );
    CREATE TABLE justificatifs (id TEXT PRIMARY KEY, group_id TEXT, file_path TEXT, original_filename TEXT,
      entity_type TEXT, entity_id TEXT, uploaded_at TEXT, obsolete_at TEXT);
    CREATE TABLE depots_justificatifs (id TEXT PRIMARY KEY, ecriture_id TEXT);
    CREATE TABLE depots_especes (id TEXT PRIMARY KEY, ecriture_id TEXT);
    CREATE TABLE remboursements (id TEXT PRIMARY KEY, ecriture_id TEXT, date_paiement TEXT);
    CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT, comptaweb_id INTEGER);
    CREATE TABLE unites (id TEXT PRIMARY KEY, group_id TEXT, code TEXT, name TEXT, comptaweb_id INTEGER,
      couleur TEXT);
    CREATE TABLE activites (id TEXT PRIMARY KEY, group_id TEXT, name TEXT, comptaweb_id INTEGER);
    CREATE TABLE modes_paiement (id TEXT PRIMARY KEY, name TEXT, comptaweb_id INTEGER);
    CREATE TABLE cartes (id TEXT PRIMARY KEY, group_id TEXT, type TEXT, porteur TEXT,
      comptaweb_id INTEGER, code_externe TEXT, statut TEXT);
    CREATE TABLE referentiels_cw_exercice (kind TEXT, local_id TEXT, exercice TEXT, group_id TEXT,
      comptaweb_id INTEGER, updated_at TEXT);
    INSERT INTO categories VALUES ('cat-cotis', 'Cotisations', 10);
    INSERT INTO unites VALUES ('u-lj', '${G}', 'LJ', 'Louveteaux-Jeannettes', 20, NULL),
      ('u-sg', '${G}', 'SG', 'Scouts-Guides', 21, NULL);
    INSERT INTO activites VALUES ('act-annee', '${G}', 'Année', 40);
    INSERT INTO modes_paiement VALUES ('mp-vir', 'Virement', 1);
    INSERT INTO referentiels_cw_exercice VALUES
      ('unite', 'u-lj', '2026-2027', '${G}', 20, ''), ('unite', 'u-sg', '2026-2027', '${G}', 21, ''),
      ('activite', 'act-annee', '2026-2027', '${G}', 40, '');
  `);
  await ensureSyncRunsSchema(testDb);
  await ensureReconcileSchema(testDb);
}

// Brouillon généré par le scan depuis une ligne bancaire, déjà imputé.
async function brouillonBancaire(id = 'ECR-2026-050') {
  await testDb
    .prepare(
      `INSERT INTO ecritures (id, group_id, unite_id, date_ecriture, description, libelle_origine,
         amount_cents, type, category_id, activite_id, mode_paiement_id, status, justif_attendu,
         ligne_bancaire_id, ligne_bancaire_sous_index)
       VALUES (?, ?, 'u-lj', '2026-10-05', 'Cotisation famille Martin', 'VIR FAMILLE MARTIN',
         15000, 'recette', 'cat-cotis', 'act-annee', 'mp-vir', 'draft', 0, 501, NULL)`,
    )
    .run(id, G);
}

function ligneBancaire(id: number, date: string, montant: number, intitule: string): EcritureBancaireNonRapprochee {
  return { id, dateOperation: date, montantCentimes: montant, intitule, sousLignes: [] };
}

function comptable(id: number, date: string, montant: number): EcritureComptableNonRapprochee {
  return {
    id, dateEcriture: date, type: 'recette', intitule: 'x', devise: 'EUR', montantCentimes: montant,
    numeroPiece: '', modeTransaction: 'Virement', tiers: '',
  };
}

function ligneCw(id: number, date: string, montant: number, intitule: string): CwEcritureRow {
  return {
    id, numeroPiece: '', dateEcriture: date, type: 'recette', intitule, montantCentimes: montant,
    compteBancaire: 'Banque', modeTransaction: 'Virement', categorieTiers: '', structureTiers: '',
    rapproche: false,
  };
}

async function syncRun(liste: CwEcritureRow[]) {
  return runSyncCycle(testDb, G, {
    trigger: 'mcp',
    force: true,
    loadConfig: async () => ({ baseUrl: 'http://cw', cookie: 'c' }),
    scrapeListe: async () => ({ ecritures: liste }),
    scrapeDetail: async (cwId: number) => {
      const row = liste.find((r) => r.id === cwId);
      return {
        ventilations: row
          ? [{ montantCents: row.montantCentimes, nature: null, activite: null, brancheprojet: null }]
          : [],
      };
    },
    resolveActiviteId: async () => null,
    resolveUniteId: async () => null,
    resolveCategoryId: async () => null,
    syncCaisse: async () => {
      throw new Error('caisse hors test');
    },
  });
}

async function ecritures() {
  return testDb
    .prepare(
      `SELECT id, status, comptaweb_ecriture_id, ligne_bancaire_id, comptaweb_synced, description
         FROM ecritures WHERE group_id = ? ORDER BY id`,
    )
    .all<{
      id: string; status: string; comptaweb_ecriture_id: number | null; ligne_bancaire_id: number | null;
      comptaweb_synced: number; description: string;
    }>(G);
}

type Push = {
  ok: boolean; dryRun: boolean; message: string; confirmation?: string; status?: string;
  comptawebEcritureId?: number; missingFields?: string[];
  apercu?: {
    type: string; date: string; titre: string; montant: string; mode_paiement: string | null;
    numero_piece: string | null; justificatifs: string[];
    ventilations: Array<{ montant: string; nature: string | null; unite: string | null; activite: string | null }>;
  };
};

async function appel(tool: CapturedTool, input: Record<string, unknown>): Promise<{ r: Push; isError: boolean }> {
  const raw = (await tool.handler(input)) as { isError?: boolean };
  return { r: parseToolResult(raw) as Push, isError: raw.isError === true };
}

describe('#70 — brouillon bancaire envoyé à Comptaweb par le MCP', () => {
  let tools: Record<string, CapturedTool>;
  beforeEach(async () => {
    await setup();
    cw.createEcriture.mockReset();
    cw.createEcriture.mockImplementation(async (_cfg: unknown, _input: unknown, opts: { dryRun?: boolean }) =>
      opts.dryRun === false ? { dryRun: false, ecritureId: 999, warnings: [] } : { dryRun: true, warnings: [] },
    );
    cw.bancaires = [];
    cw.comptables = [];
    tools = captureTools(registerAllTools, { groupId: G });
  });

  it('expose les tools de création de brouillon et d’envoi à Comptaweb', () => {
    expect(tools.create_brouillon_ecriture).toBeDefined();
    expect(tools.push_brouillon_comptaweb).toBeDefined();
  });

  it('aperçu : montre exactement ce qui sera créé, sans rien créer', async () => {
    await brouillonBancaire();
    const { r, isError } = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });

    expect(isError).toBe(false);
    expect(r.ok).toBe(true);
    expect(r.dryRun).toBe(true);
    expect(r.apercu).toMatchObject({
      type: 'recette',
      date: '2026-10-05',
      titre: 'Cotisation famille Martin',
      montant: formatAmount(15000),
      mode_paiement: 'Virement',
      numero_piece: null,
      justificatifs: [],
      ventilations: [
        { montant: formatAmount(15000), nature: 'Cotisations', unite: 'Louveteaux-Jeannettes', activite: 'Année' },
      ],
    });
    expect(r.confirmation).toMatch(/^[0-9a-f]{12}$/);
    // Comptaweb n'a vu qu'un aperçu, et le brouillon n'a pas bougé.
    expect(cw.createEcriture.mock.calls.every((c) => c[2]?.dryRun !== false)).toBe(true);
    expect((await ecritures())[0]).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
  });

  it('envoi réel refusé sans la confirmation de l’aperçu : rien n’est envoyé', async () => {
    await brouillonBancaire();
    const { r, isError } = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050', dry_run: false });

    expect(isError).toBe(true);
    expect(r.message).toMatch(/confirmation/i);
    expect(cw.createEcriture).not.toHaveBeenCalled();
    expect((await ecritures())[0].status).toBe('draft');
  });

  it('envoi réel refusé si le brouillon a changé depuis l’aperçu', async () => {
    await brouillonBancaire();
    const apercu = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    await tools.update_ecriture.handler({ id: 'ECR-2026-050', unite_id: 'u-sg' });

    const { r, isError } = await appel(tools.push_brouillon_comptaweb, {
      ecriture_id: 'ECR-2026-050', dry_run: false, confirmation: apercu.r.confirmation,
    });
    expect(isError).toBe(true);
    expect(r.message).toMatch(/a changé depuis l'aperçu/);
    expect(cw.createEcriture.mock.calls.some((c) => c[2]?.dryRun === false)).toBe(false);
  });

  it('confirmé : envoyé, pending_sync, puis reconnu par le sync_run suivant sans doublon', async () => {
    await brouillonBancaire();
    const apercu = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    const { r } = await appel(tools.push_brouillon_comptaweb, {
      ecriture_id: 'ECR-2026-050', dry_run: false, confirmation: apercu.r.confirmation,
    });

    expect(r.ok).toBe(true);
    expect(r.status).toBe('pending_sync');
    expect(r.comptawebEcritureId).toBe(999);
    expect(await ecritures()).toEqual([
      expect.objectContaining({ id: 'ECR-2026-050', status: 'pending_sync', comptaweb_ecriture_id: 999, comptaweb_synced: 0 }),
    ]);

    // La ligne bancaire n'est pas encore rapprochée dans Comptaweb : elle
    // remonte au scan, avec l'écriture CW créée.
    cw.bancaires = [ligneBancaire(501, '2026-10-05', 15000, 'VIR FAMILLE MARTIN')];
    cw.comptables = [comptable(999, '2026-10-05', 15000)];
    const run = await syncRun([ligneCw(999, '2026-10-05', 15000, 'Cotisation famille Martin')]);

    expect(run.status).toBe('ok');
    expect(run.new_drafts).toBe(0);
    expect(run.imported_from_cw).toBe(0);
    expect(await ecritures()).toEqual([
      expect.objectContaining({ id: 'ECR-2026-050', status: 'mirror', comptaweb_ecriture_id: 999, ligne_bancaire_id: 501 }),
    ]);
  });

  it('refus de Comptaweb : erreur claire et actionnable, brouillon laissé tel quel', async () => {
    await brouillonBancaire();
    const avant = await testDb.prepare("SELECT * FROM ecritures WHERE id = 'ECR-2026-050'").get();
    const apercu = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    cw.createEcriture.mockImplementation(async (_cfg: unknown, _input: unknown, opts: { dryRun?: boolean }) => {
      if (opts.dryRun === false) {
        throw new Error(
          'Création non confirmée par Comptaweb (redirection vers /recettedepense/nouveau). Vérifie que la date 05/10/2026 est dans l\'exercice ouvert dans Comptaweb.',
        );
      }
      return { dryRun: true, warnings: [] };
    });

    const { r, isError } = await appel(tools.push_brouillon_comptaweb, {
      ecriture_id: 'ECR-2026-050', dry_run: false, confirmation: apercu.r.confirmation,
    });

    expect(isError).toBe(true);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Envoi refusé : Création non confirmée par Comptaweb/);
    expect(r.message).toMatch(/Rien n'a été créé dans Comptaweb/);
    expect(r.message).toMatch(/exercice ouvert/);
    expect(await testDb.prepare("SELECT * FROM ecritures WHERE id = 'ECR-2026-050'").get()).toEqual(avant);
  });

  it('aperçu d’un brouillon incomplet : dit ce qui manque et comment le compléter', async () => {
    await brouillonBancaire();
    await testDb.prepare("UPDATE ecritures SET category_id = NULL WHERE id = 'ECR-2026-050'").run();

    const { r, isError } = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    expect(isError).toBe(true);
    expect(r.missingFields).toContain('nature');
    expect(r.message).toMatch(/update_ecriture/);
    expect(r.confirmation).toBeUndefined();
  });

  it('seul un brouillon s’envoie ; un chef d’unité n’envoie pas celui d’une autre unité', async () => {
    await brouillonBancaire();
    const chefSg = captureTools(registerAllTools, { groupId: G, scopeUniteIds: ['u-sg'] });
    const autreUnite = await appel(chefSg.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    expect(autreUnite.r.message).toMatch(/introuvable/);

    await testDb.prepare("UPDATE ecritures SET status = 'mirror', comptaweb_ecriture_id = 7 WHERE id = 'ECR-2026-050'").run();
    const miroir = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    expect(miroir.isError).toBe(true);
    expect(miroir.r.message).toMatch(/Seul un brouillon/);
    expect(cw.createEcriture).not.toHaveBeenCalled();
  });
});

describe('#70 — brouillon créé par le MCP avant sa ligne bancaire', () => {
  let tools: Record<string, CapturedTool>;
  beforeEach(async () => {
    await setup();
    cw.createEcriture.mockReset();
    cw.createEcriture.mockImplementation(async (_cfg: unknown, _input: unknown, opts: { dryRun?: boolean }) =>
      opts.dryRun === false ? { dryRun: false, ecritureId: 1000, warnings: [] } : { dryRun: true, warnings: [] },
    );
    cw.bancaires = [];
    cw.comptables = [];
    tools = captureTools(registerAllTools, { groupId: G });
  });

  async function creer() {
    const raw = await tools.create_brouillon_ecriture.handler({
      date_ecriture: '2026-10-05',
      description: 'Cotisation famille Durand',
      montant: '150,00',
      type: 'recette',
      category_id: 'cat-cotis',
      unite_id: 'u-lj',
      activite_id: 'act-annee',
      mode_paiement_id: 'mp-vir',
    });
    return parseToolResult(raw) as { ok: boolean; ecriture: { id: string; status: string; montant: string } };
  }

  it('crée un brouillon local, sans rien envoyer à Comptaweb', async () => {
    const r = await creer();
    expect(r.ok).toBe(true);
    expect(r.ecriture).toMatchObject({ status: 'draft', montant: formatAmount(15000) });
    expect(cw.createEcriture).not.toHaveBeenCalled();
    const row = await testDb
      .prepare('SELECT attend_ligne_bancaire, ligne_bancaire_id, justif_attendu FROM ecritures WHERE id = ?')
      .get(r.ecriture.id);
    expect(row).toEqual({ attend_ligne_bancaire: 1, ligne_bancaire_id: null, justif_attendu: 0 });
  });

  it('la ligne bancaire qui arrive est rattachée au brouillon : pas de second brouillon', async () => {
    const { ecriture } = await creer();

    cw.bancaires = [ligneBancaire(601, '2026-10-08', 15000, 'VIR M DURAND COTISATION')];
    const run1 = await syncRun([]);
    expect(run1.new_drafts).toBe(0);
    // Le sync suivant voit toujours la ligne (non rapprochée dans CW) : toujours un seul brouillon.
    const run2 = await syncRun([]);
    expect(run2.new_drafts).toBe(0);

    expect(await ecritures()).toEqual([
      expect.objectContaining({ id: ecriture.id, status: 'draft', ligne_bancaire_id: 601, description: 'Cotisation famille Durand' }),
    ]);
  });

  it('brouillon annoncé déjà envoyé puis miroir : la ligne qui arrive ensuite s’y rattache', async () => {
    const { ecriture } = await creer();
    const apercu = await appel(tools.push_brouillon_comptaweb, { ecriture_id: ecriture.id });
    await appel(tools.push_brouillon_comptaweb, {
      ecriture_id: ecriture.id, dry_run: false, confirmation: apercu.r.confirmation,
    });
    cw.comptables = [comptable(1000, '2026-10-05', 15000)];
    const liste = [ligneCw(1000, '2026-10-05', 15000, 'Cotisation famille Durand')];
    await syncRun(liste);
    expect((await ecritures())[0]).toMatchObject({ status: 'mirror', comptaweb_ecriture_id: 1000 });

    cw.bancaires = [ligneBancaire(602, '2026-10-09', 15000, 'VIR M DURAND')];
    const run = await syncRun(liste);
    expect(run.new_drafts).toBe(0);
    expect(await ecritures()).toEqual([
      expect.objectContaining({ id: ecriture.id, status: 'mirror', comptaweb_ecriture_id: 1000, ligne_bancaire_id: 602 }),
    ]);
  });
});

// #189 — Catégorie tiers : choisie sur le brouillon (update_ecriture,
// create_brouillon_ecriture), sinon proposée d'après le libellé bancaire,
// sinon « Autre : pas structure SGDF » ; l'aperçu la montre avant l'envoi et
// elle part telle quelle à Comptaweb.
describe('#189 — catégorie tiers envoyée à Comptaweb', () => {
  let tools: Record<string, CapturedTool>;
  beforeEach(async () => {
    await setup();
    cw.createEcriture.mockReset();
    cw.createEcriture.mockImplementation(async (_cfg: unknown, _input: unknown, opts: { dryRun?: boolean }) =>
      opts.dryRun === false ? { dryRun: false, ecritureId: 999, warnings: [] } : { dryRun: true, warnings: [] },
    );
    tools = captureTools(registerAllTools, { groupId: G });
  });

  type Tiers = { categorie: string; structure: string | null; source: string; raison?: string };
  const tiersDe = (r: Push) => (r.apercu as unknown as { tiers: Tiers }).tiers;
  // Input passé à Comptaweb lors du dernier appel (aperçu ou envoi).
  const dernierInput = () =>
    cw.createEcriture.mock.calls.at(-1)?.[1] as { tiersCategId: string; tiersCategLabel?: string; tiersStructureLabel?: string };

  async function envoyer(id = 'ECR-2026-050') {
    const apercu = await appel(tools.push_brouillon_comptaweb, { ecriture_id: id });
    const envoi = await appel(tools.push_brouillon_comptaweb, { ecriture_id: id, dry_run: false, confirmation: apercu.r.confirmation });
    return { apercu, envoi };
  }

  it('libellé inconnu, rien de choisi : défaut actuel, montré dans l’aperçu', async () => {
    await brouillonBancaire();
    const { apercu, envoi } = await envoyer();
    expect(tiersDe(apercu.r)).toEqual({ categorie: 'Autre : pas structure SGDF', structure: null, source: 'defaut' });
    expect(envoi.r.ok).toBe(true);
    expect(dernierInput().tiersCategId).toBe('10');
    expect(dernierInput().tiersCategLabel).toBeUndefined();
  });

  it('prélèvement SGDF : Echelon National proposé d’après le libellé, et envoyé', async () => {
    await brouillonBancaire();
    await testDb
      .prepare("UPDATE ecritures SET libelle_origine = 'PRLV SEPA/SCOUTS ET GUIDES DE F ECH/021026' WHERE id = 'ECR-2026-050'")
      .run();
    const { apercu, envoi } = await envoyer();
    expect(tiersDe(apercu.r)).toMatchObject({ categorie: 'Echelon National', source: 'propose', raison: expect.any(String) });
    expect(envoi.r.ok).toBe(true);
    expect(dernierInput().tiersCategLabel).toBe('Echelon National');
  });

  it('update_ecriture : le tiers choisi l’emporte, apparaît dans l’aperçu et part à Comptaweb', async () => {
    await brouillonBancaire();
    await testDb.prepare("UPDATE ecritures SET libelle_origine = 'PRLV COTISATIONS SGDF' WHERE id = 'ECR-2026-050'").run();
    const avant = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });

    const maj = parseToolResult(
      await tools.update_ecriture.handler({ id: 'ECR-2026-050', tiers_categ: 'Groupe de mon territoire', tiers_structure: 'Groupe Saint-Exupéry' }),
    ) as { applied: string[]; ecriture: { tiers_categ: string; tiers_structure: string } };
    expect(maj.applied).toEqual(expect.arrayContaining(['tiers_categ', 'tiers_structure']));
    expect(maj.ecriture).toMatchObject({ tiers_categ: 'Groupe de mon territoire', tiers_structure: 'Groupe Saint-Exupéry' });

    // Le jeton de l'aperçu d'avant ne vaut plus : le tiers a changé.
    const perime = await appel(tools.push_brouillon_comptaweb, {
      ecriture_id: 'ECR-2026-050', dry_run: false, confirmation: avant.r.confirmation,
    });
    expect(perime.r.message).toMatch(/a changé depuis l'aperçu/);

    const { apercu, envoi } = await envoyer();
    expect(tiersDe(apercu.r)).toEqual({ categorie: 'Groupe de mon territoire', structure: 'Groupe Saint-Exupéry', source: 'choisi' });
    expect(envoi.r.ok).toBe(true);
    expect(dernierInput()).toMatchObject({ tiersCategLabel: 'Groupe de mon territoire', tiersStructureLabel: 'Groupe Saint-Exupéry' });

    // Chaîne vide : retour à la proposition d'après le libellé.
    await testDb.prepare("UPDATE ecritures SET status = 'draft', comptaweb_ecriture_id = NULL WHERE id = 'ECR-2026-050'").run();
    await tools.update_ecriture.handler({ id: 'ECR-2026-050', tiers_categ: '', tiers_structure: '' });
    const retour = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    expect(tiersDe(retour.r)).toMatchObject({ categorie: 'Echelon National', source: 'propose' });
  });

  it('update_ecriture : tiers figé une fois l’écriture dans Comptaweb', async () => {
    await brouillonBancaire();
    await testDb.prepare("UPDATE ecritures SET status = 'mirror', comptaweb_ecriture_id = 7 WHERE id = 'ECR-2026-050'").run();
    const raw = (await tools.update_ecriture.handler({ id: 'ECR-2026-050', tiers_categ: 'Mon territoire' })) as { isError?: boolean };
    expect(raw.isError).toBe(true);
    const row = await testDb.prepare("SELECT tiers_categ FROM ecritures WHERE id = 'ECR-2026-050'").get();
    expect(row).toEqual({ tiers_categ: null });
  });

  it('create_brouillon_ecriture : le tiers choisi est gardé et envoyé', async () => {
    const created = parseToolResult(
      await tools.create_brouillon_ecriture.handler({
        date_ecriture: '2026-10-12',
        description: 'Foulards et insignes',
        montant: '42,50',
        type: 'depense',
        category_id: 'cat-cotis',
        unite_id: 'u-lj',
        activite_id: 'act-annee',
        mode_paiement_id: 'mp-vir',
        tiers_categ: 'Boutique (scoutik)',
      }),
    ) as { ok: boolean; ecriture: { id: string; tiers_categ: string | null } };
    expect(created.ok).toBe(true);
    expect(created.ecriture.tiers_categ).toBe('Boutique (scoutik)');

    const { apercu } = await envoyer(created.ecriture.id);
    expect(tiersDe(apercu.r)).toMatchObject({ categorie: 'Boutique (scoutik)', source: 'choisi' });
    expect(dernierInput().tiersCategLabel).toBe('Boutique (scoutik)');
  });

  it('tiers introuvable dans Comptaweb : l’aperçu le dit et dit comment corriger', async () => {
    await brouillonBancaire();
    await tools.update_ecriture.handler({ id: 'ECR-2026-050', tiers_categ: 'Boutique' });
    cw.createEcriture.mockImplementation(async () => {
      throw new Error('Catégorie tiers « Boutique » introuvable dans le formulaire Comptaweb. Options disponibles : « Boutique (Scoutik) ».');
    });
    const { r, isError } = await appel(tools.push_brouillon_comptaweb, { ecriture_id: 'ECR-2026-050' });
    expect(isError).toBe(true);
    expect(r.confirmation).toBeUndefined();
    expect(r.message).toMatch(/Boutique \(Scoutik\)/);
    expect(r.message).toMatch(/update_ecriture\(tiers_categ/);
  });
});
