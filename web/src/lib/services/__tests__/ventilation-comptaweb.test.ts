import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';
import { formatAmount } from '../../format';
import type { FormulaireVentilation, LigneVentilationCw } from '../../comptaweb/ventilation-write';
import {
  completerVentilationComptaweb,
  type CompleterVentilationDeps,
  type LigneVentilationDemandee,
} from '../ventilation-comptaweb';

let db: DbWrapper;
vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return { ...actual, getDb: () => db };
});
vi.mock('../../comptaweb/env-loader', () => ({ ensureComptawebEnv: () => {} }));

const G = 'g1';
const RELEVE = 777;
const COMMISSION = 778;
const DETAILS = 'ecriturecomptable[ecriturecomptabledetails]';

const OPTIONS: FormulaireVentilation['options'] = {
  nature: [
    { value: '31', label: 'Frais Bancaires' },
    { value: '12', label: 'Cotisations' },
  ],
  activite: [
    { value: '5', label: 'Fonctionnement' },
    { value: '8', label: 'Calèche du Père Noël' },
  ],
  brancheprojet: [
    { value: '40', label: 'Groupe' },
    { value: '41', label: 'Louveteaux' },
  ],
};

function formulaire(lignes: LigneVentilationCw[]): FormulaireVentilation {
  return {
    formPath: '/recettedepense/x/actualiser',
    actionPath: '/recettedepense/x/actualiser',
    champs: [['ecriturecomptable[_token]', 'csrf']],
    lignes: lignes.map((l, i) => ({ prefixe: `${DETAILS}[${i}]`, ...l })),
    prototype: { prefixe: `${DETAILS}[__name__]`, champs: [] },
    options: OPTIONS,
  };
}

const vide = { nature: '', activite: '', brancheprojet: '' };

let cw: {
  formulaires: Record<number, FormulaireVentilation>;
  envois: { ecritureCwId: number; lignes: LigneVentilationCw[] }[];
  sessions: number[];
  resyncs: string[];
  relectureIncomplete: boolean;
};

function simuleComptaweb(): CompleterVentilationDeps {
  let ecritureOuverte = 0;
  return {
    exercicePourDate: async () => ({ code: '2026-2027', cwId: 2027, debut: '2026-09-01', fin: '2027-08-31' }),
    session: async (cwId, fn) => {
      cw.sessions.push(cwId);
      return fn({ baseUrl: 'https://comptaweb.test', cookie: '' });
    },
    lireFormulaire: async (_cfg, ecritureCwId) => {
      ecritureOuverte = ecritureCwId;
      return structuredClone(cw.formulaires[ecritureCwId]);
    },
    envoyer: async (_cfg, _form, lignes) => {
      cw.envois.push({ ecritureCwId: ecritureOuverte, lignes });
      cw.formulaires[ecritureOuverte] = formulaire(lignes);
    },
    lireDetail: async (_cfg, ecritureCwId) => ({
      ventilations: cw.formulaires[ecritureCwId].lignes.map((l) => ({
        montantCents: l.montantCents,
        nature: l.nature || null,
        activite: l.activite || null,
        brancheprojet: cw.relectureIncomplete ? null : l.brancheprojet || null,
      })),
    }),
    resync: async (_g, ecritureId) => {
      cw.resyncs.push(ecritureId);
      return { ok: true, updated: 1, created: 0, orphaned: 0 };
    },
  };
}

type Res = Awaited<ReturnType<typeof completerVentilationComptaweb>>;

async function completer(
  ecritureCwId: number,
  lignes?: LigneVentilationDemandee[],
  opts: { dryRun?: boolean; confirmation?: string } = {},
): Promise<Res> {
  return completerVentilationComptaweb(G, { ecritureCwId, lignes }, { ...opts, deps: simuleComptaweb() });
}

async function confirmer(ecritureCwId: number, lignes: LigneVentilationDemandee[]): Promise<Res> {
  const apercu = await completer(ecritureCwId, lignes);
  expect(apercu.ok).toBe(true);
  return completer(ecritureCwId, lignes, { dryRun: false, confirmation: apercu.confirmation });
}

async function ecriture(
  id: string,
  v: {
    cwId?: number | null;
    status?: string;
    type?: string;
    montant: number;
    category_id?: string | null;
    activite_id?: string | null;
    unite_id?: string | null;
    piece?: string | null;
  },
) {
  await db
    .prepare(
      `INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status,
         category_id, activite_id, unite_id, cw_numero_piece, numero_piece, comptaweb_ecriture_id)
       VALUES (?, ?, '2026-12-12', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      G,
      `Écriture ${id}`,
      v.montant,
      v.type ?? 'recette',
      v.status ?? 'mirror',
      v.category_id ?? null,
      v.activite_id ?? null,
      v.unite_id ?? null,
      v.piece ?? null,
      v.piece ?? null,
      v.cwId ?? null,
    );
}

beforeEach(async () => {
  db = wrapClient(createClient({ url: 'file::memory:' }));
  await db.exec(`
    CREATE TABLE ecritures (id TEXT PRIMARY KEY, group_id TEXT, date_ecriture TEXT, description TEXT,
      amount_cents INTEGER, type TEXT, status TEXT, category_id TEXT, activite_id TEXT, unite_id TEXT,
      cw_numero_piece TEXT, numero_piece TEXT, comptaweb_ecriture_id INTEGER);
    CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT, comptaweb_id INTEGER);
    CREATE TABLE activites (id TEXT PRIMARY KEY, name TEXT, comptaweb_id INTEGER);
    CREATE TABLE unites (id TEXT PRIMARY KEY, name TEXT, comptaweb_id INTEGER);
    CREATE TABLE referentiels_cw_exercice (kind TEXT, local_id TEXT, exercice TEXT, group_id TEXT,
      comptaweb_id INTEGER, updated_at TEXT);
    INSERT INTO categories VALUES ('cat-frais', 'Frais Bancaires', 31), ('cat-cotis', 'Cotisations', 12),
      ('cat-sans-cw', 'Divers', NULL);
    INSERT INTO activites VALUES ('act-fonct', 'Fonctionnement', 5), ('act-caleche', 'Calèche du Père Noël', 8);
    INSERT INTO unites VALUES ('u-groupe', 'Groupe', 40), ('u-louv', 'Louveteaux', 41);
    INSERT INTO referentiels_cw_exercice VALUES
      ('activite', 'act-fonct', '2026-2027', 'g1', 5, ''), ('activite', 'act-caleche', '2026-2027', 'g1', 8, ''),
      ('unite', 'u-groupe', '2026-2027', 'g1', 40, ''), ('unite', 'u-louv', '2026-2027', 'g1', 41, '');
  `);
  await ecriture('ECR-1', { cwId: RELEVE, montant: 12000, piece: 'P-12' });
  await ecriture('ECR-2', { cwId: COMMISSION, type: 'depense', montant: 120, category_id: 'cat-frais', piece: 'P-12' });
  cw = {
    formulaires: {
      [RELEVE]: formulaire([{ montantCents: 12000, ...vide }]),
      [COMMISSION]: formulaire([{ montantCents: 120, ...vide, nature: '31' }]),
    },
    envois: [],
    sessions: [],
    resyncs: [],
    relectureIncomplete: false,
  };
});

const CALECHE = { category_id: 'cat-cotis', activite_id: 'act-caleche', unite_id: 'u-louv' };

describe('completer_ventilation_comptaweb — aperçu (#205)', () => {
  it("relevé TPE : l'aperçu ne modifie rien et rend avant / après (nature, activité, branche, montant) et un jeton", async () => {
    const r = await completer(RELEVE, [CALECHE]);
    expect(r.ok).toBe(true);
    expect(r.dryRun).toBe(true);
    expect(r.apercu).toMatchObject({
      ecriture_cw_id: RELEVE,
      ecriture_id: 'ECR-1',
      montant: formatAmount(12000),
      exercice: '2026-2027',
      avant: [{ montant: formatAmount(12000), nature: null, activite: null, branche: null }],
      apres: [{ montant: formatAmount(12000), nature: 'Cotisations', activite: 'Calèche du Père Noël', branche: 'Louveteaux' }],
    });
    expect(r.confirmation).toMatch(/^[0-9a-f]{12}$/);
    expect(cw.envois).toEqual([]);
    expect(cw.sessions).toEqual([2027]);
  });

  it("sans lignes : rend la ventilation actuelle, sans jeton, rien n'est modifié", async () => {
    const r = await completer(RELEVE);
    expect(r.ok).toBe(true);
    expect(r.confirmation).toBeUndefined();
    expect(r.avant).toEqual([{ montant: formatAmount(12000), nature: null, activite: null, branche: null }]);
    expect(cw.envois).toEqual([]);
  });

  it('écriture absente de la copie Baloo : refus, dit de lancer sync_run', async () => {
    const r = await completer(999, [CALECHE]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/sync_run/);
    expect(cw.sessions).toEqual([]);
  });

  it("nature sans correspondance Comptaweb : refus avant d'ouvrir Comptaweb", async () => {
    const r = await completer(RELEVE, [{ ...CALECHE, category_id: 'cat-sans-cw' }]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/sans correspondance Comptaweb.*cw_sync_referentiels/);
    expect(cw.sessions).toEqual([]);
  });

  it("somme des lignes différente du montant de l'écriture : refus", async () => {
    const r = await completer(RELEVE, [
      { ...CALECHE, montant: '100,00' },
      { ...CALECHE, montant: '10,00' },
    ]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/somme des lignes \(110,00.€\).*\(120,00.€\)/);
  });

  it('ligne incomplète (branche manquante) : refus, la ventilation envoyée est toujours complète', async () => {
    const r = await completer(RELEVE, [{ category_id: 'cat-cotis', activite_id: 'act-caleche' }]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/branche \(unité\) manquante/);
  });

  it('moins de lignes que de ventilations existantes : refus, Baloo ne supprime aucune ligne', async () => {
    cw.formulaires[RELEVE] = formulaire([
      { montantCents: 10000, ...vide },
      { montantCents: 2000, ...vide },
    ]);
    const r = await completer(RELEVE, [CALECHE]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/une ligne par ventilation existante/);
  });
});

describe('completer_ventilation_comptaweb — jamais d’écrasement (#205)', () => {
  it('ventilation déjà complète dans Comptaweb : refus, rien envoyé', async () => {
    cw.formulaires[RELEVE] = formulaire([{ montantCents: 12000, nature: '12', activite: '5', brancheprojet: '40' }]);
    const r = await completer(RELEVE, [CALECHE]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/déjà complète/);
    expect(cw.envois).toEqual([]);
  });

  it('commission : une autre nature que celle saisie est refusée, rien envoyé', async () => {
    const r = await completer(COMMISSION, [CALECHE]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/nature est déjà saisie dans Comptaweb \(« Frais Bancaires »\)/);
    expect(cw.envois).toEqual([]);
  });

  it('commission : nature omise, la nature saisie est gardée et seules activité et branche sont complétées', async () => {
    const r = await confirmer(COMMISSION, [{ activite_id: 'act-fonct', unite_id: 'u-groupe' }]);
    expect(r.ok).toBe(true);
    expect(cw.envois).toEqual([
      { ecritureCwId: COMMISSION, lignes: [{ montantCents: 120, nature: '31', activite: '5', brancheprojet: '40' }] },
    ]);
  });

  it("écriture complétée à la main entre l'aperçu et la confirmation : refus, rien envoyé", async () => {
    const apercu = await completer(RELEVE, [CALECHE]);
    cw.formulaires[RELEVE] = formulaire([{ montantCents: 12000, nature: '12', activite: '5', brancheprojet: '40' }]);
    const r = await completer(RELEVE, [CALECHE], { dryRun: false, confirmation: apercu.confirmation });
    expect(r.ok).toBe(false);
    expect(cw.envois).toEqual([]);
  });
});

describe('completer_ventilation_comptaweb — envoi (#205)', () => {
  it('confirmé : envoyé avec les ids Comptaweb, relu dans Comptaweb, puis miroir réaligné par resync', async () => {
    const r = await confirmer(RELEVE, [CALECHE]);
    expect(r.ok).toBe(true);
    expect(r.dryRun).toBe(false);
    expect(cw.envois).toEqual([
      { ecritureCwId: RELEVE, lignes: [{ montantCents: 12000, nature: '12', activite: '8', brancheprojet: '41' }] },
    ]);
    expect(cw.resyncs).toEqual(['ECR-1']);
    expect(r.resync).toEqual({ ok: true, updated: 1, created: 0, orphaned: 0 });
    expect(r.message).toMatch(/complétée dans Comptaweb.*réaligné/);
  });

  it('sans jeton : refus, rien envoyé', async () => {
    const r = await completer(RELEVE, [CALECHE], { dryRun: false });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/Confirmation requise/);
    expect(cw.envois).toEqual([]);
  });

  it("jeton d'un autre aperçu (autres lignes) : refus, rien envoyé", async () => {
    const autre = await completer(RELEVE, [{ ...CALECHE, activite_id: 'act-fonct' }]);
    const r = await completer(RELEVE, [CALECHE], { dryRun: false, confirmation: autre.confirmation });
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/jeton de confirmation périmé/);
    expect(cw.envois).toEqual([]);
  });

  it('confirmer deux fois le même aperçu : un seul envoi, le second est refusé (déjà complète)', async () => {
    const apercu = await completer(RELEVE, [CALECHE]);
    await completer(RELEVE, [CALECHE], { dryRun: false, confirmation: apercu.confirmation });
    const r = await completer(RELEVE, [CALECHE], { dryRun: false, confirmation: apercu.confirmation });
    expect(r.ok).toBe(false);
    expect(cw.envois).toHaveLength(1);
  });

  it("Comptaweb affiche encore une ventilation incomplète après l'envoi : échec dit, pas de resync", async () => {
    cw.relectureIncomplete = true;
    const r = await confirmer(RELEVE, [CALECHE]);
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/encore une ventilation incomplète/);
    expect(cw.resyncs).toEqual([]);
  });

  it('ventilée en deux lignes : la seconde est ajoutée', async () => {
    const r = await confirmer(RELEVE, [
      { ...CALECHE, montant: '100,00' },
      { category_id: 'cat-cotis', activite_id: 'act-fonct', unite_id: 'u-groupe', montant: '20,00' },
    ]);
    expect(r.ok).toBe(true);
    expect(cw.envois[0].lignes.map((l) => [l.montantCents, l.activite])).toEqual([
      [10000, '8'],
      [2000, '5'],
    ]);
  });
});

describe('completer_ventilation_comptaweb — propositions (#205)', () => {
  it('commission : propose activité et branche du relevé TPE de même n° de pièce, en gardant sa nature', async () => {
    await db.prepare("UPDATE ecritures SET category_id = 'cat-cotis', activite_id = 'act-caleche', unite_id = 'u-louv' WHERE id = 'ECR-1'").run();
    cw.formulaires[RELEVE] = formulaire([{ montantCents: 12000, nature: '12', activite: '8', brancheprojet: '41' }]);
    const r = await completer(COMMISSION);
    expect(r.proposition).toEqual({
      raison: expect.stringContaining('même n° de pièce (P-12)'),
      lignes: [
        {
          montant: formatAmount(120),
          category_id: 'cat-frais',
          activite_id: 'act-caleche',
          unite_id: 'u-louv',
          nature: 'Frais Bancaires',
          activite: 'Calèche du Père Noël',
          unite: 'Louveteaux',
        },
      ],
    });
  });

  it('relevé TPE : propose nature, activité et branche du brouillon Baloo de même montant et même date', async () => {
    await ecriture('ECR-3', { status: 'draft', montant: 12000, ...CALECHE });
    await ecriture('ECR-4', { status: 'draft', montant: 5000, category_id: 'cat-frais', activite_id: 'act-fonct', unite_id: 'u-groupe' });
    const r = await completer(RELEVE);
    expect(r.proposition?.raison).toMatch(/brouillon Baloo ECR-3/);
    expect(r.proposition?.lignes).toEqual([
      expect.objectContaining({ montant: formatAmount(12000), category_id: 'cat-cotis', activite_id: 'act-caleche', unite_id: 'u-louv' }),
    ]);
  });

  it('rien de comparable : pas de proposition', async () => {
    const r = await completer(RELEVE);
    expect(r.proposition).toBeNull();
  });
});
