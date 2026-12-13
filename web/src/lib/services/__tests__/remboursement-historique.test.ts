// #150 — l'historique d'un remboursement garde chaque refus et chaque
// resoumission, même si `motif_refus` est réécrit par le refus suivant.

import { describe, it, expect, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';

let testDb: DbWrapper;
let current: Record<string, unknown>;

vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return { ...actual, getDb: () => testDb };
});
vi.mock('../remboursements', () => ({
  getRemboursement: vi.fn(async () => ({ ...current })),
  updateRemboursement: vi.fn(async (_c: unknown, _id: string, patch: Record<string, unknown>) => {
    current = { ...current, ...patch };
    return current;
  }),
}));
vi.mock('../remboursement-signing', () => ({
  signAndRefreshRemboursementPdf: vi.fn(async () => {}),
  expireValidationSignaturesAndRefresh: vi.fn(async () => {}),
}));
vi.mock('../../email/remboursement', () => ({
  sendRemboursementStatusChangedEmail: vi.fn(async () => {}),
}));
vi.mock('../demande-notifications', () => ({
  notifierRgAContresigner: vi.fn(async () => {}),
  notifierRemboursementRessoumis: vi.fn(async () => {}),
}));
vi.mock('../../app-url', () => ({ resolveAppUrl: async () => 'https://baloo.test' }));
vi.mock('../../log', () => ({ logError: vi.fn() }));

import { applyRemboursementTransition } from '../remboursement-transition';
import { listRemboursementHistorique } from '../remboursement-historique';

const tresorier = {
  groupId: 'g', role: 'tresorier', userId: 'u-treso', email: 't@x.org', name: 'T', scopeUniteIds: [],
};
const owner = { ...tresorier, role: 'chef', userId: 'u-owner', email: 'o@x.org', name: 'O' };

describe('historique des refus d’un remboursement (#150)', () => {
  it('refusé, resoumis puis refusé à nouveau : les deux motifs sont conservés', async () => {
    const client = createClient({ url: 'file::memory:' });
    await client.execute('PRAGMA foreign_keys = OFF');
    testDb = wrapClient(client);
    await testDb.exec(`
      CREATE TABLE remboursements_historique (
        id TEXT PRIMARY KEY, remboursement_id TEXT NOT NULL, evenement TEXT NOT NULL,
        motif TEXT, acteur_user_id TEXT, created_at TEXT NOT NULL
      );
    `);
    current = {
      id: 'RBT-1', group_id: 'g', status: 'a_traiter', motif_refus: null,
      submitted_by_user_id: 'u-owner', nature: 'Transport', total_cents: 1000,
      amount_cents: 1000, ecriture_id: null,
    };

    expect(
      await applyRemboursementTransition(tresorier, 'RBT-1', 'refuse', { motif: 'Justif illisible' }),
    ).toEqual({ ok: true });
    expect(await applyRemboursementTransition(owner, 'RBT-1', 'a_traiter')).toEqual({ ok: true });
    expect(
      await applyRemboursementTransition(tresorier, 'RBT-1', 'refuse', { motif: 'Montant erroné' }),
    ).toEqual({ ok: true });

    // La fiche ne porte que le dernier motif…
    expect(current.motif_refus).toBe('Montant erroné');
    // …l'historique garde les deux, plus la resoumission.
    const h = await listRemboursementHistorique('RBT-1');
    expect(h.map((e) => [e.evenement, e.motif, e.acteur_user_id])).toEqual([
      ['refuse', 'Justif illisible', 'u-treso'],
      ['resoumis', 'Justif illisible', 'u-owner'],
      ['refuse', 'Montant erroné', 'u-treso'],
    ]);
  });
});
