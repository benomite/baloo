// Parité /cloture ↔ MCP (#89) : le tool `cloture_mois` et la logique de la
// page (`getClotureReport`) lisent les mêmes données et rendent le même résultat.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '@/lib/db';
import { captureTools, parseToolResult } from './test-helpers';

let testDb: DbWrapper;

vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, getDb: () => testDb };
});
vi.mock('@/lib/context', () => ({
  getCurrentContext: async () => ({ groupId: 'g-test', userId: 'u', role: 'tresorier' }),
}));
vi.mock('@/lib/services/depots', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/services/depots')>();
  return { ...actual, ensureDepotsSchema: async () => {} };
});

import { registerClotureTools } from '../cloture';
import { getClotureReport } from '@/lib/queries/cloture';

beforeEach(async () => {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  testDb = wrapClient(client);
  await testDb.exec(`
    CREATE TABLE ecritures (
      id TEXT PRIMARY KEY, group_id TEXT, date_ecriture TEXT, description TEXT,
      amount_cents INTEGER, type TEXT, justif_attendu INTEGER DEFAULT 0, status TEXT
    );
    CREATE TABLE justificatifs (
      id TEXT PRIMARY KEY, group_id TEXT, file_path TEXT, original_filename TEXT,
      entity_type TEXT, entity_id TEXT, obsolete_at TEXT
    );
    CREATE TABLE depots_justificatifs (
      id TEXT PRIMARY KEY, group_id TEXT, titre TEXT, amount_cents INTEGER,
      date_estimee TEXT, statut TEXT, ecriture_id TEXT, remboursement_id TEXT,
      created_at TEXT
    );
    CREATE TABLE remboursements (
      id TEXT PRIMARY KEY, group_id TEXT, demandeur TEXT, total_cents INTEGER,
      date_depense TEXT, created_at TEXT, status TEXT
    );
    CREATE TABLE abandons_frais (
      id TEXT PRIMARY KEY, group_id TEXT, date_depense TEXT, status TEXT
    );
  `);
});

describe('cloture_mois (MCP)', () => {
  const tools = captureTools(registerClotureTools);

  it('expose le tool avec un paramètre mois optionnel', () => {
    expect(Object.keys(tools)).toEqual(['cloture_mois']);
    expect(tools.cloture_mois.schema).toHaveProperty('mois');
  });

  it('donne le même résultat que la page sur les mêmes données', async () => {
    await testDb.exec(`
      INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status)
        VALUES ('E1', 'g-test', '2026-03-10', 'Courses', 1000, 'depense', 1, 'mirror');
      INSERT INTO remboursements (id, group_id, demandeur, total_cents, date_depense, created_at, status)
        VALUES ('R1', 'g-test', 'X', 500, '2026-03-12', '2026-03-12', 'a_traiter'),
               ('R2', 'g-test', 'X', 500, '2026-03-13', '2026-03-13', 'termine'),
               ('R3', 'other', 'X', 500, '2026-03-13', '2026-03-13', 'a_traiter');
      INSERT INTO abandons_frais (id, group_id, date_depense, status)
        VALUES ('A1', 'g-test', '2026-03-20', 'a_traiter');
    `);

    const page = await getClotureReport(2026, 3);
    const mcp = parseToolResult(await tools.cloture_mois.handler({ mois: '2026-03' })) as Record<
      string,
      unknown
    >;

    const { cloturable, ...rest } = mcp;
    expect(rest).toEqual(page);
    expect(cloturable).toBe(false);
    expect(page.totalBlocked).toBeGreaterThan(0);
    expect(page.blockers.find((b) => b.kind === 'remb_non_termine')!.count).toBe(1);
  });

  it('est refusé hors trésorier / RG (comme requireAdmin sur la page)', async () => {
    const chef = captureTools(registerClotureTools, { role: 'chef' });
    const res = (await chef.cloture_mois.handler({ mois: '2026-03' })) as { isError?: boolean };
    expect(res.isError).toBe(true);
    expect(parseToolResult(res)).toContain('réservé aux trésoriers / RG');
  });

  it('un mois sans blocage est clôturable', async () => {
    const mcp = parseToolResult(await tools.cloture_mois.handler({ mois: '2026-03' })) as {
      cloturable: boolean;
      totalBlocked: number;
    };
    expect(mcp.totalBlocked).toBe(0);
    expect(mcp.cloturable).toBe(true);
  });
});
