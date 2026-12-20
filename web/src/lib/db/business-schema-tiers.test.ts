// #189 — Colonnes `ecritures.tiers_categ` / `tiers_structure` ajoutées par
// ALTER sur une base existante, sans toucher aux lignes ; idempotent.

import { describe, it, expect } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient } from '../db';
import { ensureEcrituresTiers } from './business-schema';

describe('ensureEcrituresTiers', () => {
  it('ajoute les deux colonnes nullable, garde les lignes, idempotent', async () => {
    const db = wrapClient(createClient({ url: 'file::memory:' }));
    await db.exec(`
      CREATE TABLE ecritures (id TEXT PRIMARY KEY, group_id TEXT NOT NULL, description TEXT NOT NULL);
      INSERT INTO ecritures VALUES ('ECR-1', 'g', 'Foulards');
    `);
    await ensureEcrituresTiers(db);
    await ensureEcrituresTiers(db);

    const cols = (await db.prepare('PRAGMA table_info(ecritures)').all<{ name: string }>()).map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(['tiers_categ', 'tiers_structure']));
    expect(await db.prepare('SELECT * FROM ecritures').all()).toEqual([
      { id: 'ECR-1', group_id: 'g', description: 'Foulards', tiers_categ: null, tiers_structure: null },
    ]);
  });

  it('table absente : ne fait rien (le CREATE de la base vierge porte déjà les colonnes)', async () => {
    const db = wrapClient(createClient({ url: 'file::memory:' }));
    await expect(ensureEcrituresTiers(db)).resolves.toBeUndefined();
  });
});
