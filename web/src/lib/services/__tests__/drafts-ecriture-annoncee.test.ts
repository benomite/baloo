// #70 — Un brouillon créé par le MCP AVANT sa ligne bancaire (écriture
// annoncée, `attend_ligne_bancaire = 1`) : quand la ligne arrive, le scan la
// rattache au brouillon au lieu d'en créer un second. Le rattachement ne doit
// jamais attraper une ligne qui n'est pas la sienne (autre sens, autre
// montant, hors fenêtre), ni toucher un brouillon qui n'est pas annoncé.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';

const bankLinesRef: { value: unknown[] } = { value: [] };
const cwComptablesRef: { value: unknown[] } = { value: [] };
vi.mock('../../comptaweb/env-loader', () => ({ ensureComptawebEnv: () => {} }));
vi.mock('../../comptaweb', () => ({
  withAutoReLogin: async () => ({
    ecrituresBancaires: bankLinesRef.value,
    ecrituresComptables: cwComptablesRef.value,
  }),
  listRapprochementBancaire: vi.fn(),
  createEcriture: vi.fn(),
  ComptawebSessionExpiredError: class extends Error {},
}));
let idCounter = 0;
vi.mock('../../ids', () => ({
  nextId: async (prefix: string) => `${prefix}-NEW-${++idCounter}`,
  currentTimestamp: () => '2026-10-10T09:00:00Z',
}));

import { scanDraftsFromComptaweb } from '../drafts';

const G = 'g1';

async function setupDb(): Promise<DbWrapper> {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  const db = wrapClient(client);
  await db.exec(`
    CREATE TABLE ecritures (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL, unite_id TEXT, date_ecriture TEXT NOT NULL,
      description TEXT NOT NULL, amount_cents INTEGER NOT NULL, type TEXT NOT NULL,
      category_id TEXT, mode_paiement_id TEXT, activite_id TEXT, numero_piece TEXT,
      status TEXT NOT NULL DEFAULT 'draft', justif_attendu INTEGER NOT NULL DEFAULT 1,
      comptaweb_synced INTEGER NOT NULL DEFAULT 0, ligne_bancaire_id INTEGER,
      ligne_bancaire_sous_index INTEGER, comptaweb_ecriture_id INTEGER, carte_id TEXT,
      libelle_origine TEXT, ventilation_group_id TEXT, attend_ligne_bancaire INTEGER, notes TEXT,
      created_at TEXT NOT NULL DEFAULT '2026-10-01T00:00:00Z',
      updated_at TEXT NOT NULL DEFAULT '2026-10-01T00:00:00Z'
    );
    CREATE TABLE justificatifs (id TEXT PRIMARY KEY, entity_type TEXT, entity_id TEXT, obsolete_at TEXT);
    CREATE TABLE depots_justificatifs (id TEXT PRIMARY KEY, ecriture_id TEXT);
    CREATE TABLE remboursements (id TEXT PRIMARY KEY, ecriture_id TEXT, date_paiement TEXT);
    CREATE TABLE modes_paiement (id TEXT PRIMARY KEY, comptaweb_id INTEGER);
    CREATE TABLE cartes (id TEXT PRIMARY KEY, group_id TEXT, code_externe TEXT, statut TEXT);
  `);
  return db;
}

// Cotisation annoncée : 150 € attendus le 05/10.
async function annoncee(
  db: DbWrapper,
  o: { id?: string; type?: string; attend?: number | null; vg?: string | null; montant?: number } = {},
) {
  await db
    .prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status,
         attend_ligne_bancaire, ventilation_group_id, category_id)
       VALUES (?, ?, '2026-10-05', 'Cotisation famille Durand', ?, ?, 'draft', ?, ?, 'cat-cotis')`,
    )
    .run(o.id ?? 'ECR-A', G, o.montant ?? 15000, o.type ?? 'recette', o.attend === undefined ? 1 : o.attend, o.vg ?? null);
}

function ligne(id: number, date = '2026-10-08', montant = 15000) {
  return { id, dateOperation: date, montantCentimes: montant, intitule: 'VIR M DURAND COTISATION', sousLignes: [] };
}

async function rows(db: DbWrapper) {
  return db
    .prepare('SELECT id, ligne_bancaire_id, libelle_origine, description, attend_ligne_bancaire FROM ecritures ORDER BY id')
    .all<{ id: string; ligne_bancaire_id: number | null; libelle_origine: string | null; description: string; attend_ligne_bancaire: number | null }>();
}

describe('scanDraftsFromComptaweb — écriture annoncée (#70)', () => {
  beforeEach(() => { idCounter = 0; bankLinesRef.value = []; cwComptablesRef.value = []; });

  it('la ligne qui arrive est posée sur le brouillon annoncé, sans second brouillon ni titre écrasé', async () => {
    const db = await setupDb();
    await annoncee(db);
    bankLinesRef.value = [ligne(601)];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 0, rattaches: 1 });
    expect(await rows(db)).toEqual([
      {
        id: 'ECR-A', ligne_bancaire_id: 601, libelle_origine: 'VIR M DURAND COTISATION',
        description: 'Cotisation famille Durand', attend_ligne_bancaire: 0,
      },
    ]);

    // Scan suivant : reconnu par la clé habituelle (ligne + libellé brut).
    const res2 = await scanDraftsFromComptaweb({ groupId: G }, db);
    expect(res2).toMatchObject({ crees: 0, existants: 1 });
  });

  it('autre sens, autre montant ou hors fenêtre : un brouillon est créé, l’annoncée attend toujours', async () => {
    const db = await setupDb();
    await annoncee(db);
    bankLinesRef.value = [
      ligne(701, '2026-10-08', -15000), // dépense
      ligne(702, '2026-10-08', 14900), // montant différent
      ligne(703, '2026-12-20', 15000), // > 60 j après
    ];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 3, rattaches: 0 });
    expect((await rows(db)).find((r) => r.id === 'ECR-A')).toMatchObject({ ligne_bancaire_id: null, attend_ligne_bancaire: 1 });
  });

  it('un brouillon qui n’est pas annoncé n’absorbe aucune ligne (comportement inchangé)', async () => {
    const db = await setupDb();
    await annoncee(db, { attend: null });
    bankLinesRef.value = [ligne(601)];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 1, rattaches: 0 });
  });

  it('une écriture annoncée n’absorbe qu’une ligne bancaire', async () => {
    const db = await setupDb();
    await annoncee(db);
    bankLinesRef.value = [ligne(601), ligne(602, '2026-10-09')];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 1, rattaches: 1 });
  });

  it('annoncée ventilée : rattachée sur le total du groupe, toutes ses lignes reçoivent la ligne bancaire', async () => {
    const db = await setupDb();
    await annoncee(db, { id: 'ECR-A', montant: 10000, vg: 'vg1' });
    await annoncee(db, { id: 'ECR-B', montant: 5000, vg: 'vg1', attend: null });
    bankLinesRef.value = [ligne(601)];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 0, rattaches: 1 });
    expect((await rows(db)).map((r) => r.ligne_bancaire_id)).toEqual([601, 601]);
  });
});

describe('scanDraftsFromComptaweb — miroir saisi par le territoire, sans ligne bancaire (#207)', () => {
  beforeEach(() => { idCounter = 0; bankLinesRef.value = []; cwComptablesRef.value = []; });

  const CW_FORMATION = 2511807;

  async function miroirVentile(db: DbWrapper) {
    for (const [id, montant] of [['ECR-F1', 20000], ['ECR-F2', 12000]] as const) {
      await db
        .prepare(
          `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status,
             comptaweb_ecriture_id, attend_ligne_bancaire)
           VALUES (?, ?, '2026-12-20', 'Participation formation territoriale BAFA', ?, 'depense', 'mirror', ?, 1)`,
        )
        .run(id, G, montant, CW_FORMATION);
    }
  }

  function virementTerritoire(id: number, date = '2027-01-08', montant = -32000) {
    return { id, dateOperation: date, montantCentimes: montant, intitule: 'VIR SEPA TERRITOIRE SGDF FORMATION', sousLignes: [] };
  }

  it('le virement de son montant total est rattaché à toutes ses ventilations, sans brouillon', async () => {
    const db = await setupDb();
    await miroirVentile(db);
    cwComptablesRef.value = [{ id: CW_FORMATION }];
    bankLinesRef.value = [virementTerritoire(801)];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 0, rattaches: 1 });
    expect((await rows(db)).map((r) => [r.id, r.ligne_bancaire_id, r.attend_ligne_bancaire])).toEqual([
      ['ECR-F1', 801, 0],
      ['ECR-F2', 801, 0],
    ]);

    const suivant = await scanDraftsFromComptaweb({ groupId: G }, db);
    expect(suivant.crees).toBe(0);
  });

  it('un crédit du même montant ne se rattache pas à une dépense du territoire', async () => {
    const db = await setupDb();
    await miroirVentile(db);
    cwComptablesRef.value = [{ id: CW_FORMATION }];
    bankLinesRef.value = [virementTerritoire(802, '2027-01-08', 32000)];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 1, rattaches: 0 });
  });

  it('une seule ventilation au montant de la ligne ne suffit pas : il faut le total de l’écriture', async () => {
    const db = await setupDb();
    await miroirVentile(db);
    cwComptablesRef.value = [{ id: CW_FORMATION }];
    bankLinesRef.value = [virementTerritoire(803, '2027-01-08', -20000)];

    const res = await scanDraftsFromComptaweb({ groupId: G }, db);

    expect(res).toMatchObject({ crees: 1, rattaches: 0 });
  });
});
