import { describe, it, expect } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient } from '../../db';
import { getBudgetVsReel } from '../budget-vs-reel';

const SETUP_SQL = `
  CREATE TABLE unites (id TEXT PRIMARY KEY, group_id TEXT, code TEXT, name TEXT);
  CREATE TABLE budgets (id TEXT PRIMARY KEY, group_id TEXT, saison TEXT, statut TEXT, vote_le TEXT);
  CREATE TABLE budget_lignes (
    id TEXT PRIMARY KEY, budget_id TEXT, unite_id TEXT, type TEXT, amount_cents INTEGER
  );
  CREATE TABLE ecritures (
    id TEXT PRIMARY KEY, group_id TEXT NOT NULL, unite_id TEXT, date_ecriture TEXT NOT NULL,
    amount_cents INTEGER NOT NULL, type TEXT NOT NULL, category_id TEXT, status TEXT NOT NULL DEFAULT 'mirror'
  );
`;

async function setup() {
  const client = createClient({ url: 'file::memory:' });
  await client.executeMultiple(SETUP_SQL);
  const db = wrapClient(client);
  await db
    .prepare(
      "INSERT INTO unites VALUES ('u-lj','g1','LJ','Louveteaux'), ('u-sg','g1','SG','Scouts'), ('u-x','g2','XX','Autre')",
    )
    .run();
  return db;
}

type Db = Awaited<ReturnType<typeof setup>>;
let seq = 0;
async function ligne(db: Db, unite: string | null, type: string, amt: number, budget = 'b1') {
  seq += 1;
  await db.prepare('INSERT INTO budget_lignes VALUES (?,?,?,?,?)').run(`L${seq}`, budget, unite, type, amt);
}
async function ecr(
  db: Db,
  unite: string | null,
  type: string,
  amt: number,
  over: { date?: string; cat?: string | null; status?: string; gid?: string } = {},
) {
  seq += 1;
  await db
    .prepare('INSERT INTO ecritures VALUES (?,?,?,?,?,?,?,?)')
    .run(
      `E${seq}`,
      over.gid ?? 'g1',
      unite,
      over.date ?? '2026-02-01',
      amt,
      type,
      over.cat ?? null,
      over.status ?? 'mirror',
    );
}
const budget = (db: Db) =>
  db.prepare("INSERT INTO budgets VALUES ('b1','g1','2025-2026','vote','2025-10-01')").run();

describe('getBudgetVsReel', () => {
  it('budget absent : prévu à 0, budget null, le réel reste visible, pas d\'erreur', async () => {
    const db = await setup();
    await ecr(db, 'u-lj', 'depense', 5000);
    const r = await getBudgetVsReel({ groupId: 'g1' }, { exercice: '2025-2026' }, db);
    expect(r.budget).toBeNull();
    expect(r.groupe.prevu_depenses_cents).toBe(0);
    expect(r.groupe.reel_depenses_cents).toBe(5000);
    expect(r.groupe.ecart_depenses_cents).toBe(5000);
    expect(r.groupe.ecart_depenses_pct).toBeNull();
    expect(r.unites.map((u) => u.code)).toEqual(['LJ', 'SG']);
  });

  it('unité sans budget : prévu à 0 et réel compté ; budget sans réel : réel à 0, écart −100 %', async () => {
    const db = await setup();
    await budget(db);
    await ligne(db, 'u-lj', 'depense', 10000);
    await ligne(db, 'u-lj', 'recette', 4000);
    await ecr(db, 'u-sg', 'depense', 2500); // SG : réel sans budget
    const r = await getBudgetVsReel({ groupId: 'g1' }, { exercice: '2025-2026' }, db);
    expect(r.budget).toEqual({ id: 'b1', statut: 'vote', vote_le: '2025-10-01' });
    const lj = r.unites.find((u) => u.code === 'LJ')!;
    expect(lj).toMatchObject({
      prevu_depenses_cents: 10000,
      prevu_recettes_cents: 4000,
      reel_depenses_cents: 0,
      reel_recettes_cents: 0,
      ecart_depenses_cents: -10000,
      ecart_depenses_pct: -100,
      ecart_recettes_cents: -4000,
    });
    const sg = r.unites.find((u) => u.code === 'SG')!;
    expect(sg).toMatchObject({ prevu_depenses_cents: 0, reel_depenses_cents: 2500, ecart_depenses_pct: null });
  });

  it('calcule l\'écart en % du prévu', async () => {
    const db = await setup();
    await budget(db);
    await ligne(db, 'u-lj', 'depense', 20000);
    await ecr(db, 'u-lj', 'depense', 25000);
    const r = await getBudgetVsReel({ groupId: 'g1' }, { exercice: '2025-2026' }, db);
    expect(r.unites[0]).toMatchObject({ ecart_depenses_cents: 5000, ecart_depenses_pct: 25 });
  });

  it('range les lignes et écritures sans unité sous « non affecté » et dans le groupe', async () => {
    const db = await setup();
    await budget(db);
    await ligne(db, null, 'depense', 3000);
    await ligne(db, 'u-lj', 'depense', 1000);
    await ecr(db, null, 'recette', 700);
    await ecr(db, 'u-lj', 'depense', 400);
    const r = await getBudgetVsReel({ groupId: 'g1' }, { exercice: '2025-2026' }, db);
    expect(r.groupe_non_affecte).toMatchObject({ prevu_depenses_cents: 3000, reel_recettes_cents: 700 });
    expect(r.groupe).toMatchObject({
      prevu_depenses_cents: 4000,
      reel_depenses_cents: 400,
      reel_recettes_cents: 700,
    });
  });

  it('exclut du réel les catégories hors résultat, les fusionnés, les autres exercices et groupes', async () => {
    const db = await setup();
    await ecr(db, 'u-lj', 'depense', 100);
    await ecr(db, 'u-lj', 'depense', 9000, { cat: 'cat-depot-especes' });
    await ecr(db, 'u-lj', 'recette', 9000, { cat: 'cat-flux-structures' });
    await ecr(db, 'u-lj', 'depense', 9000, { status: 'fusionne' });
    await ecr(db, 'u-lj', 'depense', 9000, { date: '2025-08-31' });
    await ecr(db, 'u-lj', 'depense', 9000, { date: '2026-09-01' });
    await ecr(db, 'u-lj', 'depense', 9000, { gid: 'g2' });
    const r = await getBudgetVsReel({ groupId: 'g1' }, { exercice: '2025-2026' }, db);
    expect(r.groupe.reel_depenses_cents).toBe(100);
    expect(r.groupe.reel_recettes_cents).toBe(0);
  });
});
