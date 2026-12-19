// #180 — Créer une activité Comptaweb depuis le MCP : aperçu sans rien créer,
// création seulement avec le jeton de l'aperçu, jamais de doublon, puis
// resync des référentiels pour que l'activité serve tout de suite.
//
// Comptaweb est simulé : une liste d'activités par exercice et un formulaire
// d'ajout ; l'envoi ajoute l'activité à la liste, la resync la copie en base.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../../db';
import { registerActivitesComptawebTools } from '../activites-comptaweb';
import { captureTools, parseToolResult } from './test-helpers';

let testDb: DbWrapper;
vi.mock('../../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../db')>();
  return { ...actual, getDb: () => testDb };
});

type Opt = { value: string; label: string };
const cw = vi.hoisted(() => ({
  activites: {} as Record<number, Opt[]>,
  envois: [] as { cwId: number; libelle: string; categorie: string }[],
  sessionCourante: 0,
  syncEchoue: false,
}));

vi.mock('../../../comptaweb/env-loader', () => ({ ensureComptawebEnv: () => {} }));
vi.mock('../../../comptaweb', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../comptaweb')>();
  return {
    ...actual,
    withComptaweb: async (cwId: number, fn: (cfg: unknown) => unknown) => {
      cw.sessionCourante = cwId;
      return fn({ cwId });
    },
    fetchReferentielsCreer: async () => ({ activite: [{ value: '', label: '' }, ...(cw.activites[cw.sessionCourante] ?? [])] }),
    lireFormulaireActivite: async () => ({
      formPath: '/activite/creer',
      actionPath: '/activite/nouveau',
      champs: [['activite[_token]', 'csrf']],
      champLibelle: 'activite[libelle]',
      champCategorie: 'activite[categorie]',
      categories: [
        { value: '3', label: 'Extra-job' },
        { value: '4', label: 'Week-end' },
      ],
    }),
    envoyerActivite: async (_cfg: unknown, _form: unknown, libelle: string, categorie: string) => {
      cw.envois.push({ cwId: cw.sessionCourante, libelle, categorie });
      (cw.activites[cw.sessionCourante] ??= []).push({ value: String(900 + cw.envois.length), label: libelle });
    },
  };
});
vi.mock('../../../services/sync-cycle', () => ({
  decouvrirExercices: async () => [
    { code: '2026-2027', cwId: 2027, debut: '2026-09-01', fin: '2027-08-31' },
    { code: '2025-2026', cwId: 2026, debut: '2025-09-01', fin: '2026-08-31' },
  ],
}));
vi.mock('../../../services/referentiels-sync', () => ({
  syncReferentielsTousExercices: async (groupId: string) => {
    if (cw.syncEchoue) throw new Error('Comptaweb injoignable');
    for (const a of cw.activites[2027] ?? []) {
      const existe = await testDb.prepare('SELECT 1 FROM activites WHERE name = ?').get(a.label);
      if (!existe) {
        await testDb
          .prepare('INSERT INTO activites (id, group_id, name, comptaweb_id) VALUES (?, ?, ?, ?)')
          .run(`act-${a.value}`, groupId, a.label, Number(a.value));
      }
    }
    return {};
  },
}));

type Res = Record<string, unknown> & { ok: boolean; confirmation?: string };

const tools = captureTools(registerActivitesComptawebTools);
const creer = async (input: Record<string, unknown>) =>
  parseToolResult(await tools.creer_activite_comptaweb.handler(input)) as Res;

const CALECHE = { libelle: 'Calèche du Père Noël', categorie: 'extra job' };

beforeEach(async () => {
  const client = createClient({ url: 'file::memory:' });
  testDb = wrapClient(client);
  await testDb.exec('CREATE TABLE activites (id TEXT PRIMARY KEY, group_id TEXT, name TEXT, comptaweb_id INTEGER)');
  cw.activites = { 2027: [{ value: '11', label: 'ExtraJob' }], 2026: [] };
  cw.envois = [];
  cw.syncEchoue = false;
});

describe('creer_activite_comptaweb (#180)', () => {
  it("la description dit qu'il écrit dans Comptaweb, avec aperçu et confirmation", () => {
    const d = tools.creer_activite_comptaweb.description;
    expect(d).toMatch(/Comptaweb/);
    expect(d).toMatch(/dry_run/);
    expect(d).toMatch(/confirmation/);
  });

  it("l'aperçu ne crée rien et rend libellé, catégorie résolue, exercice et jeton", async () => {
    const r = await creer(CALECHE);
    expect(r.ok).toBe(true);
    expect(r.dryRun).toBe(true);
    expect(r.apercu).toEqual({ libelle: 'Calèche du Père Noël', categorie: 'Extra-job', exercice: '2026-2027' });
    expect(r.confirmation).toMatch(/^[0-9a-f]{12}$/);
    expect(cw.envois).toEqual([]);
  });

  it('création confirmée : créée dans Comptaweb, resynchronisée, activite_id rendu', async () => {
    const apercu = await creer(CALECHE);
    const r = await creer({ ...CALECHE, dry_run: false, confirmation: apercu.confirmation });
    expect(r.ok).toBe(true);
    expect(cw.envois).toEqual([{ cwId: 2027, libelle: 'Calèche du Père Noël', categorie: '3' }]);
    expect(r.activite).toEqual({ id: 'act-901', name: 'Calèche du Père Noël' });
    expect(r.comptaweb_id).toBe('901');
  });

  it('sans jeton : refus, rien envoyé', async () => {
    const r = await creer({ ...CALECHE, dry_run: false });
    expect(r.ok).toBe(false);
    expect(String(r.message)).toMatch(/Confirmation requise/);
    expect(cw.envois).toEqual([]);
  });

  it("jeton d'un autre aperçu (autre catégorie) : refus, rien envoyé", async () => {
    const autre = await creer({ ...CALECHE, categorie: 'Week-end' });
    const r = await creer({ ...CALECHE, dry_run: false, confirmation: autre.confirmation });
    expect(r.ok).toBe(false);
    expect(String(r.message)).toMatch(/jeton de confirmation périmé/);
    expect(cw.envois).toEqual([]);
  });

  it('même libellé déjà dans Comptaweb (accents / casse ignorés) : refus, pas de doublon', async () => {
    cw.activites[2027].push({ value: '12', label: 'CALECHE DU PERE NOEL' });
    const r = await creer(CALECHE);
    expect(r.ok).toBe(false);
    expect(String(r.message)).toMatch(/existe déjà/);
    expect(r.comptaweb_id).toBe('12');
  });

  it("activité créée à la main entre l'aperçu et la confirmation : refus, pas de doublon", async () => {
    const apercu = await creer(CALECHE);
    cw.activites[2027].push({ value: '13', label: 'Calèche du Père Noël' });
    const r = await creer({ ...CALECHE, dry_run: false, confirmation: apercu.confirmation });
    expect(r.ok).toBe(false);
    expect(String(r.message)).toMatch(/existe déjà/);
    expect(cw.envois).toEqual([]);
  });

  it('confirmer deux fois le même aperçu ne crée qu’une activité', async () => {
    const apercu = await creer(CALECHE);
    await creer({ ...CALECHE, dry_run: false, confirmation: apercu.confirmation });
    const r = await creer({ ...CALECHE, dry_run: false, confirmation: apercu.confirmation });
    expect(r.ok).toBe(false);
    expect(cw.envois).toHaveLength(1);
  });

  it('catégorie inconnue : refus avec les catégories disponibles', async () => {
    const r = await creer({ ...CALECHE, categorie: 'Camp' });
    expect(r.ok).toBe(false);
    expect(r.categories_disponibles).toEqual(['Extra-job', 'Week-end']);
  });

  it("exercice précédent choisi pendant la clôture : créée dans la session de cet exercice", async () => {
    const apercu = await creer({ ...CALECHE, exercice: '2025-2026' });
    expect((apercu.apercu as { exercice: string }).exercice).toBe('2025-2026');
    await creer({ ...CALECHE, exercice: '2025-2026', dry_run: false, confirmation: apercu.confirmation });
    expect(cw.envois[0].cwId).toBe(2026);
  });

  it('exercice non actif : refus', async () => {
    const r = await creer({ ...CALECHE, exercice: '2020-2021' });
    expect(r.ok).toBe(false);
    expect(String(r.message)).toMatch(/non actif/);
  });

  it('resync en échec après création : créée quand même, et dit de lancer cw_sync_referentiels', async () => {
    cw.syncEchoue = true;
    const apercu = await creer(CALECHE);
    const r = await creer({ ...CALECHE, dry_run: false, confirmation: apercu.confirmation });
    expect(r.ok).toBe(true);
    expect(String(r.message)).toMatch(/cw_sync_referentiels/);
    expect(cw.envois).toHaveLength(1);
  });
});
