// #126 — Le libellé d'un crédit bancaire est le libellé bancaire brut
// (libelle_origine) : une écriture renommée reste un virement non déclaré.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient } from '../db';

const m = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../db', async (orig) => ({ ...(await orig<typeof import('../db')>()), getDb: () => m.db }));

import { chargerDonneesBaloo } from './paiements-familles-baloo';

describe('chargerDonneesBaloo — libellé des crédits', () => {
  beforeEach(async () => {
    const db = wrapClient(createClient({ url: 'file::memory:' }));
    await db.exec(`
      CREATE TABLE ecritures (id TEXT PRIMARY KEY, group_id TEXT, date_ecriture TEXT, description TEXT,
        libelle_origine TEXT, amount_cents INTEGER, type TEXT, status TEXT DEFAULT 'draft');
      CREATE TABLE depots_cheques (id TEXT, group_id TEXT, date_depot TEXT, type_depot TEXT, total_amount_cents INTEGER, notes TEXT);
      CREATE TABLE depots_especes (id TEXT, group_id TEXT, date_depot TEXT, total_amount_cents INTEGER, notes TEXT, archived_at TEXT);
    `);
    m.db = db;
  });

  it('lit libelle_origine pour une écriture renommée, description à défaut', async () => {
    const db = m.db as ReturnType<typeof wrapClient>;
    const ins = db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, libelle_origine, amount_cents, type)
       VALUES (?, 'g', '2026-10-05', ?, ?, 5000, 'recette')`,
    );
    await ins.run('a', 'Inscription famille Dupont', 'VIR SEPA DUPONT');
    await ins.run('b', 'Inscription famille Martin', 'VIR HELLOASSO');
    await ins.run('c', 'VIR SEPA DURAND', null);
    const { credits_bancaires } = await chargerDonneesBaloo('g', '2026-10-01', '2026-10-31');
    const parId = Object.fromEntries(credits_bancaires.map((c) => [c.id, c.libelle]));
    expect(parId).toEqual({ a: 'VIR SEPA DUPONT', b: 'VIR HELLOASSO', c: 'VIR SEPA DURAND' });
  });
});
