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
      amount_cents INTEGER, type TEXT, justif_attendu INTEGER DEFAULT 0, status TEXT,
      attend_ligne_bancaire INTEGER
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
      id TEXT PRIMARY KEY, group_id TEXT, donateur TEXT, amount_cents INTEGER,
      date_depense TEXT, status TEXT
    );
  `);
});

describe('cloture_mois (MCP)', () => {
  const tools = captureTools(registerClotureTools);

  it('expose le tool avec un paramètre mois optionnel', () => {
    expect(Object.keys(tools)).toEqual(['cloture_mois', 'cloture_exercice']);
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

type Section = { cle: string; bloque: boolean; count: number; elements: { id: string }[] };
type Rapport = { sections: Section[]; totalBlocked: number; cloturable: boolean };

async function exercice(ex = '2025-2026') {
  const t = captureTools(registerClotureTools);
  return parseToolResult(await t.cloture_exercice.handler({ exercice: ex })) as Rapport;
}

const SECTIONS = [
  'ecritures_non_rapprochees',
  'ecritures_sans_justif',
  'ecritures_brouillon',
  'ecritures_non_envoyees_cw',
  'remboursements_non_termines',
  'abandons_non_termines',
  'justifs_orphelins',
];

describe('cloture_exercice (MCP)', () => {
  it('un exercice propre est clôturable, avec les sept sections non bloquantes', async () => {
    await testDb.exec(`
      INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status)
        VALUES ('OK', 'g-test', '2026-01-10', 'Courses', 1000, 'depense', 0, 'mirror');
    `);
    const r = await exercice();
    expect(r.sections.map((s) => s.cle)).toEqual(SECTIONS);
    expect(r.sections.every((s) => !s.bloque && s.count === 0)).toBe(true);
    expect(r.totalBlocked).toBe(0);
    expect(r.cloturable).toBe(true);
  });

  const cas: Array<[string, string, string]> = [
    [
      'ecritures_non_rapprochees',
      'E1',
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status, attend_ligne_bancaire)
         VALUES ('E1', 'g-test', '2025-10-10', 'x', 100, 'depense', 0, 'draft', 1)`,
    ],
    [
      'ecritures_sans_justif',
      'E1',
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status)
         VALUES ('E1', 'g-test', '2025-10-10', 'x', 100, 'depense', 1, 'mirror')`,
    ],
    [
      'ecritures_brouillon',
      'E1',
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status)
         VALUES ('E1', 'g-test', '2025-10-10', 'x', 100, 'depense', 0, 'draft')`,
    ],
    [
      'ecritures_non_envoyees_cw',
      'E1',
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status)
         VALUES ('E1', 'g-test', '2025-10-10', 'x', 100, 'depense', 0, 'pending_cw')`,
    ],
    [
      'remboursements_non_termines',
      'R1',
      `INSERT INTO remboursements (id, group_id, demandeur, total_cents, date_depense, created_at, status)
         VALUES ('R1', 'g-test', 'X', 500, '2026-03-12', '2026-03-12', 'valide_rg')`,
    ],
    [
      'abandons_non_termines',
      'A1',
      `INSERT INTO abandons_frais (id, group_id, donateur, amount_cents, date_depense, status)
         VALUES ('A1', 'g-test', 'X', 500, '2026-03-20', 'a_traiter')`,
    ],
    [
      'justifs_orphelins',
      'D1',
      `INSERT INTO depots_justificatifs (id, group_id, titre, amount_cents, date_estimee, statut, created_at)
         VALUES ('D1', 'g-test', 'ticket', 500, '2026-02-01', 'a_traiter', '2026-02-01')`,
    ],
  ];

  it.each(cas)('la section %s bloque quand elle a un élément', async (cle, id, sql) => {
    await testDb.exec(sql);
    const r = await exercice();
    const s = r.sections.find((x) => x.cle === cle)!;
    expect(s.bloque).toBe(true);
    expect(s.elements.map((e) => e.id)).toEqual([id]);
    expect(r.totalBlocked).toBe(1); // aucun double compte avec les autres sections
    expect(r.cloturable).toBe(false);
  });

  it('ignore ce qui est hors de l’exercice, d’un autre groupe ou terminé', async () => {
    await testDb.exec(`
      INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status)
        VALUES ('AVANT', 'g-test', '2025-08-31', 'x', 1, 'depense', 1, 'draft'),
               ('APRES', 'g-test', '2026-09-01', 'x', 1, 'depense', 1, 'draft'),
               ('AUTRE', 'other', '2026-01-01', 'x', 1, 'depense', 1, 'draft');
      INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, justif_attendu, status, attend_ligne_bancaire)
        VALUES ('FUS', 'g-test', '2026-01-02', 'x', 1, 'depense', 0, 'fusionne', 1);
      INSERT INTO remboursements (id, group_id, demandeur, total_cents, date_depense, created_at, status)
        VALUES ('R2', 'g-test', 'X', 500, '2026-03-13', '2026-03-13', 'termine');
    `);
    expect((await exercice()).cloturable).toBe(true);
  });

  it('est refusé hors trésorier / RG', async () => {
    const chef = captureTools(registerClotureTools, { role: 'chef' });
    const res = (await chef.cloture_exercice.handler({ exercice: '2025-2026' })) as {
      isError?: boolean;
    };
    expect(res.isError).toBe(true);
  });

  it('dit dans sa description qu’il est en lecture seule, sans appel Comptaweb', () => {
    const t = captureTools(registerClotureTools);
    expect(t.cloture_exercice.description).toMatch(/lecture seule/);
    expect(t.cloture_exercice.description).toMatch(/aucun appel Comptaweb/);
  });
});
