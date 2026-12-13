// #143 — un dépôt rejeté est corrigé et resoumis par son déposeur (ou un admin) :
// retour « à traiter », rejet précédent gardé dans l'historique, trésoriers prévenus.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';

let testDb: DbWrapper;

vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return { ...actual, getDb: () => testDb };
});
vi.mock('../../ids', () => ({
  nextId: async (p: string) => `${p}-X`,
  currentTimestamp: () => '2026-07-08T10:00:00Z',
}));
vi.mock('../../app-url', () => ({ resolveAppUrl: async () => 'https://baloo.test' }));

const sent = vi.hoisted(() => [] as Array<Record<string, unknown>>);
vi.mock('../../email/depot', () => ({
  sendDepotCreatedEmail: vi.fn(),
  sendDepotRattacheEmail: vi.fn(),
  sendDepotRejeteEmail: vi.fn(),
  sendDepotResoumisEmail: async (p: Record<string, unknown>) => {
    sent.push(p);
  },
}));

import {
  canResubmitDepot,
  getDepot,
  listRejetsDepot,
  resoumettreDepot,
} from '../depots';

const INPUT = { titre: 'Ticket corrigé', amount_cents: 1250 };
const owner = { groupId: 'g', userId: 'u1', isAdmin: false };

async function setup(): Promise<DbWrapper> {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  const db = wrapClient(client);
  await db.exec(`
    CREATE TABLE depots_justificatifs (
      id TEXT PRIMARY KEY, group_id TEXT, submitted_by_user_id TEXT, titre TEXT NOT NULL,
      description TEXT, category_id TEXT, unite_id TEXT, amount_cents INTEGER,
      date_estimee TEXT, carte_id TEXT, activite_id TEXT, statut TEXT NOT NULL DEFAULT 'a_traiter',
      ecriture_id TEXT, remboursement_id TEXT, motif_rejet TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE depots_rejets (
      id INTEGER PRIMARY KEY AUTOINCREMENT, depot_id TEXT NOT NULL, motif TEXT, rejete_le TEXT,
      resoumis_le TEXT NOT NULL, resoumis_par_user_id TEXT
    );
    CREATE TABLE justificatifs (id TEXT, entity_type TEXT, entity_id TEXT, file_path TEXT,
      uploaded_at TEXT, obsolete_at TEXT);
    CREATE TABLE users (id TEXT PRIMARY KEY, group_id TEXT, nom_affichage TEXT, email TEXT,
      statut TEXT, role TEXT);
    CREATE TABLE unites (id TEXT PRIMARY KEY, code TEXT);
    CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE cartes (id TEXT PRIMARY KEY, porteur TEXT);
    INSERT INTO users VALUES
      ('u1', 'g', 'Alice', 'a@x.fr', 'actif', 'chef'),
      ('u2', 'g', 'Bob', 'b@x.fr', 'actif', 'chef'),
      ('t1', 'g', 'Tresorier', 't@x.fr', 'actif', 'tresorier'),
      ('t2', 'g', 'Ancien', 'old@x.fr', 'inactif', 'tresorier'),
      ('t3', 'autre', 'Autre', 'other@x.fr', 'actif', 'tresorier');
  `);
  return db;
}

async function insertRejete(db: DbWrapper, extra: { ecriture_id?: string; statut?: string } = {}) {
  await db
    .prepare(
      `INSERT INTO depots_justificatifs
         (id, group_id, submitted_by_user_id, titre, statut, motif_rejet, ecriture_id, created_at, updated_at)
       VALUES ('D1', 'g', 'u1', 'Ticket flou', ?, 'Photo illisible', ?, '2026-06-01T00:00:00Z', '2026-06-02T00:00:00Z')`,
    )
    .run(extra.statut ?? 'rejete', extra.ecriture_id ?? null);
}

describe('resoumission d’un dépôt rejeté (#143)', () => {
  beforeEach(async () => {
    sent.length = 0;
    testDb = await setup();
  });

  it('rejeté → à traiter, champs corrigés, motif courant effacé', async () => {
    await insertRejete(testDb);
    const d = await resoumettreDepot(owner, 'D1', INPUT);
    expect(d.statut).toBe('a_traiter');
    expect(d.titre).toBe('Ticket corrigé');
    expect(d.amount_cents).toBe(1250);
    expect(d.motif_rejet).toBeNull();
  });

  it('garde le rejet précédent et son motif dans l’historique', async () => {
    await insertRejete(testDb);
    await resoumettreDepot(owner, 'D1', INPUT);
    const rejets = await listRejetsDepot({ groupId: 'g' }, 'D1');
    expect(rejets).toHaveLength(1);
    expect(rejets[0]).toMatchObject({
      motif: 'Photo illisible',
      rejete_le: '2026-06-02T00:00:00Z',
      resoumis_par_user_id: 'u1',
    });
    // Un second cycle rejet → resoumission s'ajoute, ne remplace pas.
    await testDb
      .prepare(`UPDATE depots_justificatifs SET statut = 'rejete', motif_rejet = 'Encore flou' WHERE id = 'D1'`)
      .run();
    await resoumettreDepot(owner, 'D1', INPUT);
    const apres = await listRejetsDepot({ groupId: 'g' }, 'D1');
    expect(apres.map((r) => r.motif)).toEqual(['Photo illisible', 'Encore flou']);
    expect(await listRejetsDepot({ groupId: 'autre' }, 'D1')).toEqual([]);
  });

  it('prévient les trésoriers actifs du groupe (pas l’auteur, pas les autres groupes)', async () => {
    await insertRejete(testDb);
    await resoumettreDepot(owner, 'D1', INPUT);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      to: ['t@x.fr'],
      depotId: 'D1',
      ancienMotif: 'Photo illisible',
      deposeur: 'Alice',
    });
  });

  it('un trésorier qui resoumet n’est pas prévenu lui-même', async () => {
    await insertRejete(testDb);
    await resoumettreDepot({ groupId: 'g', userId: 't1', isAdmin: true }, 'D1', INPUT);
    expect(sent).toHaveLength(0);
  });

  it('refuse tout autre que le déposeur ou un admin, sans rien écrire', async () => {
    await insertRejete(testDb);
    await expect(resoumettreDepot({ groupId: 'g', userId: 'u2', isAdmin: false }, 'D1', INPUT)).rejects.toThrow(
      /déposeur/,
    );
    const d = await getDepot({ groupId: 'g' }, 'D1');
    expect(d?.statut).toBe('rejete');
    expect(await listRejetsDepot({ groupId: 'g' }, 'D1')).toEqual([]);
    expect(sent).toHaveLength(0);
  });

  it('refuse un dépôt rattaché, ou pas rejeté', async () => {
    await insertRejete(testDb, { statut: 'rattache', ecriture_id: 'E1' });
    await expect(resoumettreDepot(owner, 'D1', INPUT)).rejects.toThrow(/rattach/);
    await testDb.prepare(`UPDATE depots_justificatifs SET statut = 'a_traiter', ecriture_id = NULL`).run();
    await expect(resoumettreDepot(owner, 'D1', INPUT)).rejects.toThrow(/non rejeté/);
    // Statut périmé : « rejeté » mais avec un lien → refusé aussi.
    await testDb.prepare(`UPDATE depots_justificatifs SET statut = 'rejete', ecriture_id = 'E1'`).run();
    await expect(resoumettreDepot(owner, 'D1', INPUT)).rejects.toThrow(/rattaché/);
    expect(sent).toHaveLength(0);
  });

  it('canResubmitDepot : déposeur ou admin, rejeté et non rattaché seulement', () => {
    const d = { submitted_by_user_id: 'u1', statut: 'rejete' as const, ecriture_id: null, remboursement_id: null };
    expect(canResubmitDepot(d, { userId: 'u1', isAdmin: false })).toBe(true);
    expect(canResubmitDepot(d, { userId: 'x', isAdmin: true })).toBe(true);
    expect(canResubmitDepot(d, { userId: 'u2', isAdmin: false })).toBe(false);
    expect(canResubmitDepot({ ...d, statut: 'a_traiter' as never }, { userId: 'u1', isAdmin: false })).toBe(false);
    expect(canResubmitDepot({ ...d, ecriture_id: 'E1' }, { userId: 'u1', isAdmin: false })).toBe(false);
  });
});
