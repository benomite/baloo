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
        libelle_origine TEXT, amount_cents INTEGER, type TEXT, status TEXT DEFAULT 'draft',
        ventilation_group_id TEXT, comptaweb_ecriture_id INTEGER, ligne_bancaire_id INTEGER, ligne_bancaire_sous_index INTEGER);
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

  it('#203 — une recette ventilée compte pour son total : groupe de ventilation, écriture Comptaweb ou ligne bancaire', async () => {
    const db = m.db as ReturnType<typeof wrapClient>;
    const ins = db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, libelle_origine, amount_cents, type,
         ventilation_group_id, comptaweb_ecriture_id, ligne_bancaire_id, ligne_bancaire_sous_index)
       VALUES (?, 'g', '2026-10-05', ?, ?, ?, 'recette', ?, ?, ?, ?)`,
    );
    await ins.run('v1', 'Cotisation', 'VIR SEPA DUPONT', 12000, 'VG-1', null, 501, null);
    await ins.run('v2', 'Don', 'VIR SEPA DUPONT', 3000, 'VG-1', null, 501, null);
    await ins.run('m1', 'Cotisation', 'VIR SEPA MARTIN', 9000, null, 77, null, null);
    await ins.run('m2', 'Camp', 'VIR SEPA MARTIN', 6000, null, 77, null, null);
    await ins.run('b1', 'Cotisation', 'VIR SEPA DURAND', 4000, null, null, 602, null);
    await ins.run('b2', 'Don', 'VIR SEPA DURAND', 1000, null, 78, 602, null);
    await ins.run('b3', 'Camp', 'VIR SEPA DURAND', 500, null, 78, null, null);
    await ins.run('s0', 'Remise', 'REMISE CHQ', 2000, null, null, 700, 0);
    await ins.run('s1', 'Remise', 'REMISE CHQ', 2500, null, null, 700, 1);
    const { credits_bancaires } = await chargerDonneesBaloo('g', '2026-10-01', '2026-10-31');
    const parId = Object.fromEntries(credits_bancaires.map((c) => [c.id, [c.montant_centimes, c.libelle]]));
    expect(parId).toEqual({
      v1: [15000, 'VIR SEPA DUPONT'],
      m1: [15000, 'VIR SEPA MARTIN'],
      b1: [5500, 'VIR SEPA DURAND'],
      s0: [2000, 'REMISE CHQ'],
      s1: [2500, 'REMISE CHQ'],
    });
  });
});
