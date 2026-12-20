// #191 — écart cotisations encaissées / prélevées : calcul sur une saison,
// seuil d'alerte, et item que_faire.
import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';
import {
  getCotisationsSaison,
  seuilEcartCotisationsCents,
  SEUIL_ECART_COTISATIONS_DEFAUT_CENTS,
} from '../cotisations-ecart';
import { getQueFaire } from '../que-faire';

const G = 'g1';
const SAISON = '2026-2027';

const SETUP_SQL = `
  CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT);
  CREATE TABLE ecritures (id TEXT PRIMARY KEY, group_id TEXT, description TEXT,
    libelle_origine TEXT, date_ecriture TEXT, amount_cents INTEGER, type TEXT,
    status TEXT, category_id TEXT, unite_id TEXT, mode_transfert TEXT,
    justif_attendu INTEGER DEFAULT 0, activite_id TEXT, comptaweb_ecriture_id INTEGER);
  CREATE TABLE todos (id TEXT PRIMARY KEY, group_id TEXT, title TEXT, status TEXT,
    due_date TEXT, created_at TEXT);
  CREATE TABLE justificatifs (id TEXT PRIMARY KEY, entity_type TEXT, entity_id TEXT, obsolete_at TEXT);
  CREATE TABLE remboursements (id TEXT PRIMARY KEY, group_id TEXT, demandeur TEXT, nature TEXT,
    status TEXT, amount_cents INTEGER DEFAULT 0, total_cents INTEGER DEFAULT 0, ecriture_id TEXT, created_at TEXT);
  CREATE TABLE abandons_frais (id TEXT PRIMARY KEY, group_id TEXT, donateur TEXT, nature TEXT,
    status TEXT, amount_cents INTEGER, created_at TEXT);
  CREATE TABLE depots_justificatifs (id TEXT PRIMARY KEY, group_id TEXT, titre TEXT, amount_cents INTEGER,
    date_estimee TEXT, statut TEXT, ecriture_id TEXT, created_at TEXT);
  CREATE TABLE mouvements_caisse (id TEXT PRIMARY KEY, group_id TEXT, status TEXT,
    comptaweb_ecriture_id INTEGER, archived_at TEXT);
  CREATE TABLE sync_runs (id TEXT PRIMARY KEY, group_id TEXT, started_at TEXT, finished_at TEXT,
    status TEXT, error_message TEXT);
  INSERT INTO categories VALUES ('cat-cotis', 'Cotisations SGDF'), ('cat-autre', 'Dons'),
    ('cat-depot-especes', 'Cotisations dépôt (hors résultat)');
  INSERT INTO sync_runs VALUES ('s1', 'g1', '2026-12-13T09:55:00Z', '2026-12-13T09:56:00Z', 'ok', NULL);
`;

let db: DbWrapper;
let n = 0;
async function ecr(
  type: 'recette' | 'depense',
  cents: number,
  over: { date?: string; status?: string; cat?: string } = {},
) {
  await db
    .prepare(
      `INSERT INTO ecritures (id, group_id, description, date_ecriture, amount_cents, type, status, category_id)
       VALUES (?, ?, 'x', ?, ?, ?, ?, ?)`,
    )
    .run(`e${++n}`, G, over.date ?? '2026-10-01', cents, type, over.status ?? 'mirror', over.cat ?? 'cat-cotis');
}

beforeEach(async () => {
  const client = createClient({ url: 'file::memory:' });
  await client.executeMultiple(SETUP_SQL);
  db = wrapClient(client);
  n = 0;
});

describe('getCotisationsSaison', () => {
  it('calcule encaissé, prélevé et écart sur la saison, hors brouillons fusionnés, autres natures et autres saisons', async () => {
    await ecr('recette', 50_000);
    await ecr('recette', 30_000, { status: 'draft' }); // brouillon non fusionné : compté
    await ecr('recette', 99_000, { status: 'fusionne' }); // absorbé : exclu
    await ecr('recette', 7_000, { cat: 'cat-autre' }); // autre nature
    await ecr('recette', 5_000, { cat: 'cat-depot-especes' }); // hors résultat
    await ecr('recette', 4_000, { date: '2026-08-31' }); // saison précédente
    await ecr('depense', 60_000);
    await ecr('depense', 1_000, { date: '2027-09-01' }); // saison suivante
    const c = await getCotisationsSaison(db, G, SAISON, { seuilCents: 10_000 });
    expect(c.encaisse_cents).toBe(80_000);
    expect(c.preleve_cents).toBe(60_000);
    expect(c.ecart_cents).toBe(20_000);
    expect(c.categories).toEqual(['Cotisations SGDF']);
    expect(c.brouillons_adhesion_non_envoyes).toBe(1);
  });

  it('alerte au-dessus du seuil, avec les pistes ; rien en dessous ni à égalité', async () => {
    await ecr('recette', 50_000);
    await ecr('depense', 60_000); // écart −10 000
    const egal = await getCotisationsSaison(db, G, SAISON, { seuilCents: 10_000 });
    expect(egal.ecart_cents).toBe(-10_000);
    expect(egal.alerte).toBe(false);
    expect(egal.pistes).toEqual([]);

    const au = await getCotisationsSaison(db, G, SAISON, { seuilCents: 9_999 });
    expect(au.alerte).toBe(true);
    expect(au.pistes.join(' ')).toContain('intranet_proposer_declarations');
    expect(au.pistes.join(' ')).toContain('rapprocher_prelevements_national');
    expect(au.pistes.join(' ')).toMatch(/brouillon/i);
  });

  it('seuil configurable par COTISATIONS_ECART_SEUIL_CENTS, défaut si absent ou illisible', () => {
    expect(seuilEcartCotisationsCents({ COTISATIONS_ECART_SEUIL_CENTS: '2500' } as never)).toBe(2500);
    expect(seuilEcartCotisationsCents({} as never)).toBe(SEUIL_ECART_COTISATIONS_DEFAUT_CENTS);
    expect(seuilEcartCotisationsCents({ COTISATIONS_ECART_SEUIL_CENTS: 'abc' } as never)).toBe(
      SEUIL_ECART_COTISATIONS_DEFAUT_CENTS,
    );
  });
});

describe('que_faire — écart cotisations', () => {
  const opts = { today: '2026-12-13', now: () => Date.parse('2026-12-13T10:00:00Z') };

  it('un item au-dessus du seuil par défaut, aucun en dessous', async () => {
    await ecr('recette', 100_000);
    await ecr('depense', 100_000 + SEUIL_ECART_COTISATIONS_DEFAUT_CENTS);
    const sous = await getQueFaire(db, G, opts);
    expect(sous.items.filter((i) => i.categorie === 'cotisations_ecart')).toEqual([]);

    await ecr('depense', 1);
    const r = await getQueFaire(db, G, opts);
    const it1 = r.items.find((i) => i.categorie === 'cotisations_ecart');
    expect(it1?.ref).toBe(SAISON);
    expect(it1?.attendu).toContain('intranet_proposer_declarations');
  });
});
