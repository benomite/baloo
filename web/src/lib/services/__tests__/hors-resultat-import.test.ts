// Import des transferts inter-structures (hors résultat) comme lignes validées.
// Promotion d'un draft matchant (adopte le titre CW + cat-flux-structures) ;
// sinon création ; dédup par contenu contre les écritures non-draft.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';

let idc = 0;
vi.mock('../../ids', () => ({
  nextIdOn: async (_db: unknown, p: string) => `${p}-NEW-${++idc}`,
  currentTimestamp: () => '2026-07-03T10:00:00Z',
}));

import { importHorsResultatTransfers } from '../hors-resultat-import';

async function setup(): Promise<DbWrapper> {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  const db = wrapClient(client);
  await db.exec(`
    CREATE TABLE ecritures (
      id TEXT PRIMARY KEY, group_id TEXT, date_ecriture TEXT, description TEXT,
      amount_cents INTEGER, type TEXT, category_id TEXT, status TEXT,
      comptaweb_synced INTEGER DEFAULT 0, comptaweb_ecriture_id INTEGER,
      justif_attendu INTEGER DEFAULT 1, updated_at TEXT, created_at TEXT,
      ventilation_group_id TEXT
    );
  `);
  return db;
}

const TRANSFER = {
  cwId: 2403659,
  dateEcriture: '2026-06-01',
  montantCentimes: -15900,
  intitule: 'Regroupement de 2 prélèvements nationaux du 01/06/2026 pour la structure',
};

describe('importHorsResultatTransfers', () => {
  beforeEach(() => { idc = 0; });

  it('promeut un draft matchant en ligne validée (titre CW + cat-flux-structures)', async () => {
    const db = await setup();
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status)
       VALUES ('ECR-368', 'g', '2026-06-03', 'PRLV SEPA/SCOUTS ET GUIDES DE F ...', 15900, 'depense', 'draft')`,
    ).run();

    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [TRANSFER]);

    expect(res).toEqual({ promoted: 1, created: 0, skipped: 0 });
    const e = await db.prepare(
      'SELECT status, description, category_id, comptaweb_ecriture_id, comptaweb_synced FROM ecritures WHERE id = ?',
    ).get('ECR-368');
    expect(e).toMatchObject({
      status: 'mirror',
      description: TRANSFER.intitule,
      category_id: 'cat-flux-structures',
      comptaweb_ecriture_id: 2403659,
      comptaweb_synced: 1,
    });
  });

  it('crée une ligne validée quand aucun draft ne matche', async () => {
    const db = await setup();
    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [TRANSFER]);
    expect(res).toEqual({ promoted: 0, created: 1, skipped: 0 });
    const e = await db.prepare(
      'SELECT status, type, amount_cents, category_id FROM ecritures WHERE comptaweb_ecriture_id = 2403659',
    ).get();
    expect(e).toMatchObject({ status: 'mirror', type: 'depense', amount_cents: 15900, category_id: 'cat-flux-structures' });
  });

  it('ne ré-importe pas un transfert déjà mirroré (dédup par contenu, pas par id)', async () => {
    const db = await setup();
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status, comptaweb_ecriture_id, comptaweb_synced)
       VALUES ('ECR-X', 'g', '2026-06-01', 'déjà là', 15900, 'depense', 'mirror', 999999, 1)`,
    ).run();
    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [TRANSFER]);
    expect(res).toEqual({ promoted: 0, created: 0, skipped: 1 });
    const n = await db.prepare('SELECT COUNT(*) AS n FROM ecritures').get<{ n: number }>();
    expect(n?.n).toBe(1);
  });
});

// #192 — le sens fait partie du critère, et on ne choisit pas entre plusieurs
// candidats. Comptaweb peut afficher le montant SANS signe dans la table des
// écritures comptables du rapprochement : le sens vit dans la colonne type.
describe('importHorsResultatTransfers — sens et candidats (#192)', () => {
  beforeEach(() => { idc = 0; });

  // Tel que lu dans le rapprochement : montant positif, type « Dépense ».
  const DEPENSE_NON_SIGNEE = { ...TRANSFER, montantCentimes: 15900, type: 'Dépense' };

  async function draft(
    db: DbWrapper,
    id: string,
    type: 'depense' | 'recette',
    amount: number,
    date = '2026-06-01',
    vg: string | null = null,
  ): Promise<void> {
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status, ventilation_group_id)
       VALUES (?, 'g', ?, 'VIR FAMILLE', ?, ?, 'draft', ?)`,
    ).run(id, date, amount, type, vg);
  }

  async function lire(db: DbWrapper, id: string) {
    return db.prepare(
      'SELECT status, comptaweb_ecriture_id, category_id, ventilation_group_id FROM ecritures WHERE id = ?',
    ).get<{ status: string; comptaweb_ecriture_id: number | null; category_id: string | null; ventilation_group_id: string | null }>(id);
  }

  it('dépense CW + crédit bancaire de même montant et même date → pas de lien', async () => {
    const db = await setup();
    await draft(db, 'ECR-CREDIT', 'recette', 15900);

    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [DEPENSE_NON_SIGNEE]);

    // Si ce test rougit, le sens du transfert est encore déduit du signe du
    // montant : lire la colonne type (`sensDuTransfert`).
    expect(await lire(db, 'ECR-CREDIT')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null, category_id: null });
    expect(res).toEqual({ promoted: 0, created: 1, skipped: 0 });
    const cree = await db.prepare(
      "SELECT type FROM ecritures WHERE comptaweb_ecriture_id = 2403659",
    ).get<{ type: string }>();
    expect(cree?.type).toBe('depense');
  });

  it('une recette CW (annulation) ne se lie pas à un débit bancaire', async () => {
    const db = await setup();
    await draft(db, 'ECR-DEBIT', 'depense', 15900);
    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [
      { ...TRANSFER, montantCentimes: 15900, type: 'Recette' },
    ]);
    expect(await lire(db, 'ECR-DEBIT')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
    expect(res.promoted).toBe(0);
  });

  it('deux crédits candidats de même montant → aucun choisi automatiquement', async () => {
    const db = await setup();
    await draft(db, 'ECR-C1', 'recette', 15900);
    await draft(db, 'ECR-C2', 'recette', 15900);

    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [
      { ...TRANSFER, montantCentimes: 15900, type: 'Recette' },
    ]);

    expect(res.promoted).toBe(0);
    expect(await lire(db, 'ECR-C1')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
    expect(await lire(db, 'ECR-C2')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
  });

  it('un brouillon ventilé de même total compte comme candidat : pas de choix entre lui et un autre', async () => {
    const db = await setup();
    await draft(db, 'ECR-SEUL', 'depense', 15900);
    await draft(db, 'ECR-V1', 'depense', 10000, '2026-06-01', 'vg_adh');
    await draft(db, 'ECR-V2', 'depense', 5900, '2026-06-01', 'vg_adh');

    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [DEPENSE_NON_SIGNEE]);

    expect(res.promoted).toBe(0);
    expect(await lire(db, 'ECR-SEUL')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
  });

  it("une écriture miroir n'entre jamais dans le groupe de ventilation d'un brouillon", async () => {
    const db = await setup();
    // Une LIGNE d'un groupe a le montant du transfert (groupe de 200 €).
    await draft(db, 'ECR-V1', 'depense', 15900, '2026-06-01', 'vg_adh');
    await draft(db, 'ECR-V2', 'depense', 4100, '2026-06-01', 'vg_adh');
    // Un autre groupe a ce montant pour TOTAL : seul candidat, mais ventilé.
    await draft(db, 'ECR-W1', 'depense', 10000, '2026-06-02', 'vg_tout');
    await draft(db, 'ECR-W2', 'depense', 5900, '2026-06-02', 'vg_tout');

    const res = await importHorsResultatTransfers(db, { groupId: 'g' }, [DEPENSE_NON_SIGNEE]);

    expect(res.promoted).toBe(0);
    for (const id of ['ECR-V1', 'ECR-V2', 'ECR-W1', 'ECR-W2']) {
      expect(await lire(db, id)).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
    }
    const n = await db.prepare(
      "SELECT COUNT(*) AS n FROM ecritures WHERE status = 'mirror' AND ventilation_group_id IS NOT NULL",
    ).get<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('sans colonne type, le signe du montant donne le sens', async () => {
    const { sensDuTransfert } = await import('../hors-resultat-import');
    expect(sensDuTransfert({ montantCentimes: -100 })).toBe('depense');
    expect(sensDuTransfert({ montantCentimes: 100 })).toBe('recette');
    expect(sensDuTransfert({ montantCentimes: 100, type: 'Dépense' })).toBe('depense');
    expect(sensDuTransfert({ montantCentimes: -100, type: 'Recette' })).toBe('recette');
    expect(sensDuTransfert({ montantCentimes: -100, type: '' })).toBe('depense');
  });
});
