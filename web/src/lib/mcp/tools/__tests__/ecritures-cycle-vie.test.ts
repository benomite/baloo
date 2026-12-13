// Tools MCP du cycle de vie d'une écriture (#86). Base libsql en mémoire
// réelle (le garde-fou « jamais de DELETE » se prouve sur les lignes), seul le
// resync Comptaweb (réseau) est simulé.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { captureTools, parseToolResult } from './test-helpers';
import type { DbWrapper } from '../../../db';

let testDb: DbWrapper;
vi.mock('@/lib/db', async () => {
  const actual = await vi.importActual<typeof import('../../../db')>('../../../db');
  return { ...actual, getDb: () => testDb };
});

const resyncMock = vi.fn();
vi.mock('@/lib/services/sync-cycle', () => ({
  resyncEcritureDetail: (...a: unknown[]) => resyncMock(...a),
}));

import { wrapClient } from '../../../db';
import { registerEcrituresCycleVieTools } from '../ecritures-cycle-vie';

const DDL = `
  CREATE TABLE ecritures (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL, unite_id TEXT,
    date_ecriture TEXT NOT NULL DEFAULT '2026-04-01', description TEXT NOT NULL DEFAULT 'x',
    amount_cents INTEGER NOT NULL DEFAULT 1000, type TEXT NOT NULL DEFAULT 'depense',
    comptaweb_ecriture_id INTEGER, status TEXT NOT NULL DEFAULT 'draft', updated_at TEXT
  );
  CREATE TABLE justificatifs (id TEXT PRIMARY KEY, entity_type TEXT, entity_id TEXT, obsolete_at TEXT);
  CREATE TABLE depots_justificatifs (id TEXT PRIMARY KEY, ecriture_id TEXT);
  CREATE TABLE depots_especes (id TEXT PRIMARY KEY, ecriture_id TEXT);
  CREATE TABLE remboursements (id TEXT PRIMARY KEY, ecriture_id TEXT);
  CREATE TABLE avances_camp (id TEXT PRIMARY KEY, ecriture_id TEXT);
`;

async function ins(id: string, status: string, over: { group_id?: string; unite_id?: string | null } = {}) {
  await testDb
    .prepare(`INSERT INTO ecritures (id, group_id, unite_id, status, comptaweb_ecriture_id) VALUES (?,?,?,?,42)`)
    .run(id, over.group_id ?? 'g-1', over.unite_id ?? null, status);
}
async function row(id: string) {
  return testDb
    .prepare('SELECT status, comptaweb_ecriture_id FROM ecritures WHERE id = ?')
    .get<{ status: string; comptaweb_ecriture_id: number | null }>(id);
}
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

describe('tools MCP cycle de vie des écritures', () => {
  const tools = captureTools(registerEcrituresCycleVieTools, { groupId: 'g-1', scopeUniteIds: [] });

  beforeEach(async () => {
    vi.clearAllMocks();
    const client = createClient({ url: 'file::memory:' });
    await client.execute('PRAGMA foreign_keys = OFF');
    testDb = wrapClient(client);
    await testDb.exec(DDL);
  });

  it('enregistre les 4 tools', () => {
    expect(Object.keys(tools).sort()).toEqual([
      'purger_ecritures_supprimees_cw',
      'restaurer_ecriture_en_brouillon',
      'resync_ecriture',
      'supprimer_brouillon',
    ]);
  });

  describe('supprimer_brouillon', () => {
    it('supprime un brouillon local nu', async () => {
      await ins('E1', 'draft');
      const r = await tools.supprimer_brouillon.handler({ ecriture_id: 'E1' });
      expect(isError(r)).toBe(false);
      expect(await row('E1')).toBeUndefined();
    });

    it.each(['pending_cw', 'pending_sync', 'mirror', 'divergent', 'supprimee_cw'])(
      'refuse (et ne supprime pas) une écriture au statut %s',
      async (status) => {
        await ins('E1', status);
        const r = await tools.supprimer_brouillon.handler({ ecriture_id: 'E1' });
        expect(isError(r)).toBe(true);
        expect(parseToolResult(r)).toMatch(/Seul un brouillon local/);
        expect((await row('E1'))?.status).toBe(status);
      },
    );

    it('refuse un brouillon qui porte une pièce', async () => {
      await ins('E1', 'draft');
      await testDb.prepare(`INSERT INTO justificatifs (id, entity_type, entity_id) VALUES ('J1','ecriture','E1')`).run();
      const r = await tools.supprimer_brouillon.handler({ ecriture_id: 'E1' });
      expect(isError(r)).toBe(true);
      expect(await row('E1')).toBeDefined();
    });

    it('refuse une écriture d’un autre groupe ou introuvable', async () => {
      await ins('E1', 'draft', { group_id: 'g-autre' });
      expect(isError(await tools.supprimer_brouillon.handler({ ecriture_id: 'E1' }))).toBe(true);
      expect(isError(await tools.supprimer_brouillon.handler({ ecriture_id: 'nope' }))).toBe(true);
      expect(await row('E1')).toBeDefined();
    });

    it('respecte le scope unité du chef', async () => {
      const scoped = captureTools(registerEcrituresCycleVieTools, { groupId: 'g-1', scopeUniteIds: ['U-1'] });
      await ins('E1', 'draft', { unite_id: 'U-2' });
      await ins('E2', 'draft', { unite_id: 'U-1' });
      expect(isError(await scoped.supprimer_brouillon.handler({ ecriture_id: 'E1' }))).toBe(true);
      expect(isError(await scoped.supprimer_brouillon.handler({ ecriture_id: 'E2' }))).toBe(false);
      expect(await row('E1')).toBeDefined();
      expect(await row('E2')).toBeUndefined();
    });
  });

  describe('rôle non compta', () => {
    it('refuse les 4 tools à un membre, lignes intactes en base', async () => {
      const membre = captureTools(registerEcrituresCycleVieTools, { groupId: 'g-1', role: 'membre' });
      await ins('D1', 'draft');
      await ins('S1', 'supprimee_cw');
      const r1 = await membre.supprimer_brouillon.handler({ ecriture_id: 'D1' });
      const r2 = await membre.purger_ecritures_supprimees_cw.handler({});
      const r3 = await membre.purger_ecritures_supprimees_cw.handler({ ecriture_id: 'S1' });
      const r4 = await membre.restaurer_ecriture_en_brouillon.handler({ ecriture_id: 'S1' });
      const r5 = await membre.resync_ecriture.handler({ ecriture_id: 'S1' });
      for (const r of [r1, r2, r3, r4, r5]) {
        expect(isError(r)).toBe(true);
        expect(parseToolResult(r)).toMatch(/Accès refusé/);
      }
      expect(await row('D1')).toBeDefined();
      expect(await row('S1')).toEqual({ status: 'supprimee_cw', comptaweb_ecriture_id: 42 });
      expect(resyncMock).not.toHaveBeenCalled();
    });
  });

  describe('restaurer_ecriture_en_brouillon', () => {
    it('remet une supprimée CW en brouillon, sans lien Comptaweb', async () => {
      await ins('E1', 'supprimee_cw');
      const r = await tools.restaurer_ecriture_en_brouillon.handler({ ecriture_id: 'E1' });
      expect(isError(r)).toBe(false);
      expect(await row('E1')).toEqual({ status: 'draft', comptaweb_ecriture_id: null });
    });

    it('refuse une écriture miroir', async () => {
      await ins('E1', 'mirror');
      const r = await tools.restaurer_ecriture_en_brouillon.handler({ ecriture_id: 'E1' });
      expect(isError(r)).toBe(true);
      expect((await row('E1'))?.status).toBe('mirror');
    });
  });

  describe('purger_ecritures_supprimees_cw', () => {
    it('purge toutes les supprimées CW sans pièce, épargne les autres et celles à pièce', async () => {
      await ins('S1', 'supprimee_cw');
      await ins('S2', 'supprimee_cw');
      await ins('S3', 'supprimee_cw');
      await ins('M1', 'mirror');
      await ins('D1', 'draft');
      await testDb.prepare(`INSERT INTO remboursements (id, ecriture_id) VALUES ('R1','S3')`).run();
      const r = await tools.purger_ecritures_supprimees_cw.handler({});
      expect(parseToolResult(r)).toEqual({ ok: true, deleted: 2, skipped: 1 });
      expect(await row('S1')).toBeUndefined();
      expect(await row('S2')).toBeUndefined();
      expect(await row('S3')).toBeDefined();
      expect(await row('M1')).toBeDefined();
      expect(await row('D1')).toBeDefined();
    });

    it('purge une seule écriture, refuse un miroir', async () => {
      await ins('S1', 'supprimee_cw');
      await ins('M1', 'mirror');
      expect(isError(await tools.purger_ecritures_supprimees_cw.handler({ ecriture_id: 'S1' }))).toBe(false);
      expect(await row('S1')).toBeUndefined();
      expect(isError(await tools.purger_ecritures_supprimees_cw.handler({ ecriture_id: 'M1' }))).toBe(true);
      expect(await row('M1')).toBeDefined();
    });
  });

  describe('resync_ecriture', () => {
    it('délègue au service de l’app avec le groupe', async () => {
      resyncMock.mockResolvedValue({ ok: true, updated: 1, created: 0, orphaned: 0 });
      const r = await tools.resync_ecriture.handler({ ecriture_id: 'E1' });
      expect(resyncMock).toHaveBeenCalledWith(testDb, 'g-1', 'E1');
      expect(parseToolResult(r)).toEqual({ ok: true, updated: 1, created: 0, orphaned: 0 });
    });

    it('refuse une écriture non reliée ou introuvable', async () => {
      resyncMock.mockResolvedValueOnce({ ok: false, reason: 'not_linked' });
      const r1 = await tools.resync_ecriture.handler({ ecriture_id: 'E1' });
      expect(isError(r1)).toBe(true);
      expect(parseToolResult(r1)).toMatch(/pas reliée à Comptaweb/);
      resyncMock.mockResolvedValueOnce({ ok: false, reason: 'not_found' });
      expect(parseToolResult(await tools.resync_ecriture.handler({ ecriture_id: 'x' }))).toBe('Écriture introuvable.');
    });
  });
});
