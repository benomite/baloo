import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';
import type { EcritureComptableNonRapprochee } from '../../comptaweb/types';

let idc = 0;
vi.mock('../../ids', () => ({
  nextIdOn: async (_db: unknown, p: string) => `${p}-NEW-${++idc}`,
  currentTimestamp: () => '2026-07-03T10:00:00Z',
}));

import { importEcrituresHorsJournal, sensDuTransfert, type VentilationHorsJournal } from '../hors-journal-import';

async function setup(): Promise<DbWrapper> {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  const db = wrapClient(client);
  await db.exec(`
    CREATE TABLE ecritures (
      id TEXT PRIMARY KEY, group_id TEXT, date_ecriture TEXT, description TEXT,
      amount_cents INTEGER, type TEXT, category_id TEXT, status TEXT, numero_piece TEXT,
      comptaweb_synced INTEGER DEFAULT 0, comptaweb_ecriture_id INTEGER,
      justif_attendu INTEGER DEFAULT 1, updated_at TEXT, created_at TEXT,
      ventilation_group_id TEXT, ligne_bancaire_id INTEGER, attend_ligne_bancaire INTEGER,
      cw_hors_journal INTEGER, tiers_categ TEXT
    );
  `);
  return db;
}

const TRANSFER: EcritureComptableNonRapprochee = {
  id: 2403659,
  dateEcriture: '2026-06-01',
  type: '',
  intitule: 'Regroupement de 2 prélèvements nationaux du 01/06/2026 pour la structure',
  devise: 'EUR',
  montantCentimes: -15900,
  numeroPiece: '',
  modeTransaction: 'Virement',
  tiers: 'Echelon National',
};

const FORMATION_TERRITOIRE: EcritureComptableNonRapprochee = {
  id: 2511807,
  dateEcriture: '2026-12-20',
  type: 'Dépense',
  intitule: 'Participation formation territoriale BAFA',
  devise: 'EUR',
  montantCentimes: 32000,
  numeroPiece: 'FT-2026-41',
  modeTransaction: 'Virement',
  tiers: 'Mon territoire',
};

const SANS_DETAIL: VentilationHorsJournal = { disponible: () => true, ventiler: async () => {} };

describe('importEcrituresHorsJournal — Echelon National', () => {
  beforeEach(() => { idc = 0; });

  it('promeut un draft matchant en ligne validée (titre CW + cat-flux-structures)', async () => {
    const db = await setup();
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status, ligne_bancaire_id)
       VALUES ('ECR-368', 'g', '2026-06-03', 'PRLV SEPA/SCOUTS ET GUIDES DE F ...', 15900, 'depense', 'draft', 19100001)`,
    ).run();

    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [TRANSFER], SANS_DETAIL);

    expect(res).toEqual({ promoted: 1, created: 0, skipped: 0, reportees: 0 });
    const e = await db.prepare(
      'SELECT status, description, category_id, comptaweb_ecriture_id, comptaweb_synced, cw_hors_journal FROM ecritures WHERE id = ?',
    ).get('ECR-368');
    expect(e).toMatchObject({
      status: 'mirror',
      description: TRANSFER.intitule,
      category_id: 'cat-flux-structures',
      comptaweb_ecriture_id: 2403659,
      comptaweb_synced: 1,
      cw_hors_journal: 1,
    });
  });

  it('crée une ligne validée qui attend sa ligne bancaire quand aucun draft ne matche', async () => {
    const db = await setup();
    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [TRANSFER], SANS_DETAIL);
    expect(res).toEqual({ promoted: 0, created: 1, skipped: 0, reportees: 0 });
    const e = await db.prepare(
      'SELECT status, type, amount_cents, category_id, attend_ligne_bancaire, cw_hors_journal, tiers_categ FROM ecritures WHERE comptaweb_ecriture_id = 2403659',
    ).get();
    expect(e).toMatchObject({
      status: 'mirror', type: 'depense', amount_cents: 15900, category_id: 'cat-flux-structures',
      attend_ligne_bancaire: 1, cw_hors_journal: 1, tiers_categ: 'Echelon National',
    });
  });

  it('ne ré-importe pas un transfert déjà mirroré (dédup par contenu)', async () => {
    const db = await setup();
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status, comptaweb_ecriture_id, comptaweb_synced)
       VALUES ('ECR-X', 'g', '2026-06-01', 'déjà là', 15900, 'depense', 'mirror', 999999, 1)`,
    ).run();
    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [TRANSFER], SANS_DETAIL);
    expect(res).toMatchObject({ promoted: 0, created: 0, skipped: 1 });
    const n = await db.prepare('SELECT COUNT(*) AS n FROM ecritures').get<{ n: number }>();
    expect(n?.n).toBe(1);
  });

  it("ne ré-importe pas une écriture déjà reliée à cet id Comptaweb, quel que soit son statut", async () => {
    const db = await setup();
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status, comptaweb_ecriture_id)
       VALUES ('ECR-FUS', 'g', '2026-05-01', 'fusionnée', 100, 'depense', 'fusionne', 2403659)`,
    ).run();
    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [TRANSFER], SANS_DETAIL);
    expect(res).toMatchObject({ created: 0, skipped: 1 });
  });
});

describe('importEcrituresHorsJournal — écritures saisies par le territoire (#207)', () => {
  beforeEach(() => { idc = 0; });

  async function lignesDe(db: DbWrapper, cwId: number) {
    return db.prepare(
      `SELECT id, status, description, amount_cents, type, category_id, numero_piece, justif_attendu,
              attend_ligne_bancaire, cw_hors_journal, tiers_categ
         FROM ecritures WHERE comptaweb_ecriture_id = ? ORDER BY id`,
    ).all<Record<string, unknown>>(cwId);
  }

  it('crée un miroir sans ligne bancaire (titre, date, montant, pièce, tiers) quand le détail ne ventile rien', async () => {
    const db = await setup();
    const lues: number[] = [];
    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [FORMATION_TERRITOIRE], {
      disponible: () => true,
      ventiler: async (c) => { lues.push(c.id); },
    });

    expect(lues).toEqual([2511807]);
    expect(res).toEqual({ promoted: 0, created: 1, skipped: 0, reportees: 0 });
    expect(await lignesDe(db, 2511807)).toEqual([{
      id: 'ECR-NEW-1', status: 'mirror', description: 'Participation formation territoriale BAFA',
      amount_cents: 32000, type: 'depense', category_id: null, numero_piece: 'FT-2026-41',
      justif_attendu: 1, attend_ligne_bancaire: 1, cw_hors_journal: 1, tiers_categ: 'Mon territoire',
    }]);
  });

  it('garde la ventilation lue dans Comptaweb : chaque ventilation attend la ligne bancaire', async () => {
    const db = await setup();
    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [FORMATION_TERRITOIRE], {
      disponible: () => true,
      ventiler: async (c, type) => {
        for (const [id, cents, cat] of [['ECR-V1', 20000, 'cat-formation'], ['ECR-V2', 12000, 'cat-cotisations']] as const) {
          await db.prepare(
            `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, category_id, status, comptaweb_ecriture_id, cw_hors_journal)
             VALUES (?, 'g', ?, ?, ?, ?, ?, 'mirror', ?, 1)`,
          ).run(id, c.dateEcriture, c.intitule, cents, type, cat, c.id);
        }
      },
    });

    expect(res.created).toBe(2);
    const lignes = await lignesDe(db, 2511807);
    expect(lignes.map((l) => [l.id, l.amount_cents, l.category_id, l.attend_ligne_bancaire, l.tiers_categ])).toEqual([
      ['ECR-V1', 20000, 'cat-formation', 1, 'Mon territoire'],
      ['ECR-V2', 12000, 'cat-cotisations', 1, 'Mon territoire'],
    ]);
  });

  it('promeut le brouillon bancaire unique sans lui imposer de catégorie, puis le ventile', async () => {
    const db = await setup();
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status, category_id, ligne_bancaire_id)
       VALUES ('ECR-BR', 'g', '2026-12-22', 'VIR SEPA TERRITOIRE', 32000, 'depense', 'draft', 'cat-formation', 19200001)`,
    ).run();
    const lues: number[] = [];

    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [FORMATION_TERRITOIRE], {
      disponible: () => true,
      ventiler: async (c) => { lues.push(c.id); },
    });

    expect(res).toMatchObject({ promoted: 1, created: 0 });
    expect(lues).toEqual([2511807]);
    expect(await lignesDe(db, 2511807)).toEqual([expect.objectContaining({
      id: 'ECR-BR', status: 'mirror', description: 'Participation formation territoriale BAFA',
      category_id: 'cat-formation', cw_hors_journal: 1, attend_ligne_bancaire: null, tiers_categ: 'Mon territoire',
    })]);
  });

  it('budget de lectures épuisé : rien n’est créé ni promu, l’écriture est reportée au cycle suivant', async () => {
    const db = await setup();
    await db.prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status)
       VALUES ('ECR-BR', 'g', '2026-12-22', 'VIR SEPA TERRITOIRE', 32000, 'depense', 'draft')`,
    ).run();
    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [FORMATION_TERRITOIRE], {
      disponible: () => false,
      ventiler: async () => { throw new Error('ne doit pas lire le détail'); },
    });

    expect(res).toEqual({ promoted: 0, created: 0, skipped: 0, reportees: 1 });
    expect(await lignesDe(db, 2511807)).toEqual([]);
    const br = await db.prepare("SELECT status FROM ecritures WHERE id = 'ECR-BR'").get<{ status: string }>();
    expect(br?.status).toBe('draft');
  });

  it('une recette du territoire n’attend pas de justificatif', async () => {
    const db = await setup();
    await importEcrituresHorsJournal(db, { groupId: 'g' }, [{ ...FORMATION_TERRITOIRE, type: 'Recette' }], SANS_DETAIL);
    expect(await lignesDe(db, 2511807)).toEqual([expect.objectContaining({ type: 'recette', justif_attendu: 0 })]);
  });
});

// #192 — le sens fait partie du critère, et on ne choisit pas entre plusieurs
// candidats. Comptaweb peut afficher le montant SANS signe dans la table des
// écritures comptables du rapprochement : le sens vit dans la colonne type.
describe('importEcrituresHorsJournal — sens et candidats (#192)', () => {
  beforeEach(() => { idc = 0; });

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

    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [DEPENSE_NON_SIGNEE], SANS_DETAIL);

    // Si ce test rougit, le sens du transfert est encore déduit du signe du
    // montant : lire la colonne type (`sensDuTransfert`).
    expect(await lire(db, 'ECR-CREDIT')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null, category_id: null });
    expect(res).toMatchObject({ promoted: 0, created: 1, skipped: 0 });
    const cree = await db.prepare(
      "SELECT type FROM ecritures WHERE comptaweb_ecriture_id = 2403659",
    ).get<{ type: string }>();
    expect(cree?.type).toBe('depense');
  });

  it('une recette CW (annulation) ne se lie pas à un débit bancaire', async () => {
    const db = await setup();
    await draft(db, 'ECR-DEBIT', 'depense', 15900);
    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [
      { ...TRANSFER, montantCentimes: 15900, type: 'Recette' },
    ], SANS_DETAIL);
    expect(await lire(db, 'ECR-DEBIT')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
    expect(res.promoted).toBe(0);
  });

  it('deux crédits candidats de même montant → aucun choisi automatiquement', async () => {
    const db = await setup();
    await draft(db, 'ECR-C1', 'recette', 15900);
    await draft(db, 'ECR-C2', 'recette', 15900);

    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [
      { ...TRANSFER, montantCentimes: 15900, type: 'Recette' },
    ], SANS_DETAIL);

    expect(res.promoted).toBe(0);
    expect(await lire(db, 'ECR-C1')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
    expect(await lire(db, 'ECR-C2')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
  });

  it('un brouillon ventilé de même total compte comme candidat : pas de choix entre lui et un autre', async () => {
    const db = await setup();
    await draft(db, 'ECR-SEUL', 'depense', 15900);
    await draft(db, 'ECR-V1', 'depense', 10000, '2026-06-01', 'vg_adh');
    await draft(db, 'ECR-V2', 'depense', 5900, '2026-06-01', 'vg_adh');

    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [DEPENSE_NON_SIGNEE], SANS_DETAIL);

    expect(res.promoted).toBe(0);
    expect(await lire(db, 'ECR-SEUL')).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
  });

  it("une écriture miroir n'entre jamais dans le groupe de ventilation d'un brouillon", async () => {
    const db = await setup();
    await draft(db, 'ECR-V1', 'depense', 15900, '2026-06-01', 'vg_adh');
    await draft(db, 'ECR-V2', 'depense', 4100, '2026-06-01', 'vg_adh');
    await draft(db, 'ECR-W1', 'depense', 10000, '2026-06-02', 'vg_tout');
    await draft(db, 'ECR-W2', 'depense', 5900, '2026-06-02', 'vg_tout');

    const res = await importEcrituresHorsJournal(db, { groupId: 'g' }, [DEPENSE_NON_SIGNEE], SANS_DETAIL);

    expect(res.promoted).toBe(0);
    for (const id of ['ECR-V1', 'ECR-V2', 'ECR-W1', 'ECR-W2']) {
      expect(await lire(db, id)).toMatchObject({ status: 'draft', comptaweb_ecriture_id: null });
    }
    const n = await db.prepare(
      "SELECT COUNT(*) AS n FROM ecritures WHERE status = 'mirror' AND ventilation_group_id IS NOT NULL",
    ).get<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('sans colonne type, le signe du montant donne le sens', () => {
    expect(sensDuTransfert({ montantCentimes: -100 })).toBe('depense');
    expect(sensDuTransfert({ montantCentimes: 100 })).toBe('recette');
    expect(sensDuTransfert({ montantCentimes: 100, type: 'Dépense' })).toBe('depense');
    expect(sensDuTransfert({ montantCentimes: -100, type: 'Recette' })).toBe('recette');
    expect(sensDuTransfert({ montantCentimes: -100, type: '' })).toBe('depense');
  });
});
