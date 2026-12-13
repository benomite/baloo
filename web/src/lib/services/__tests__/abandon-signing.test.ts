// Ticket #77 : un abandon de frais se déclare comme un remboursement — la
// feuille est générée depuis la saisie et signée électroniquement par le
// donateur, puis par le validateur (mêmes preuves qu'ADR-023), via l'app
// comme via le MCP.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';
import { contenuLisiblePdf } from '../../pdf/__tests__/texte-pdf';

let db: DbWrapper;
vi.mock('../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db')>()),
  getDb: () => db,
}));

// Le stockage garde les PDF en mémoire : on relit la feuille générée.
const stored = new Map<string, Buffer>();
vi.mock('../../storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../storage')>()),
  getStorage: () => ({
    put: async ({ path, content }: { path: string; content: Buffer }) => {
      stored.set(path, content);
    },
  }),
}));

import {
  AbandonAttestationError,
  AbandonForbiddenError,
  computeAbandonHash,
  declareAbandon,
  reviseAbandon,
  type AbandonActor,
} from '../abandon-signing';
import { applyAbandonTransition } from '../abandon-transition';
import { getAbandon, listAbandonHistorique, type CreateAbandonInput } from '../abandons';
import { listSignatures, verifyChain } from '../signatures';
import { registerAbandonTools } from '../../mcp/tools/abandons';
import { captureTools, parseToolResult } from '../../mcp/tools/__tests__/test-helpers';

const DONATEUR: AbandonActor = {
  groupId: 'g',
  userId: 'u-jean',
  email: 'jean@ex.org',
  name: 'Jean Test',
  role: 'membre',
};

const SAISIE: CreateAbandonInput = {
  donateur: 'Jean Test',
  prenom: 'Jean',
  nom: 'Test',
  email: 'jean@ex.org',
  amount_cents: 12_340,
  date_depense: '2026-10-04',
  nature: 'Frais km week-end Pionniers',
  annee_fiscale: '2026',
  submitted_by_user_id: 'u-jean',
};

const TRESORIER = { groupId: 'g', role: 'tresorier', userId: 'u-treso', email: 'treso@ex.org', name: 'Tess Tréso' };

beforeEach(async () => {
  stored.clear();
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  db = wrapClient(client);
  await db.exec(`
    CREATE TABLE groupes (id TEXT PRIMARY KEY, nom TEXT);
    CREATE TABLE unites (id TEXT PRIMARY KEY, code TEXT);
    CREATE TABLE users (
      id TEXT PRIMARY KEY, email TEXT, nom_affichage TEXT,
      group_id TEXT DEFAULT 'g', role TEXT DEFAULT 'membre', statut TEXT DEFAULT 'actif'
    );
    CREATE TABLE abandons_frais (
      id TEXT PRIMARY KEY, group_id TEXT NOT NULL, donateur TEXT NOT NULL, prenom TEXT,
      nom TEXT, email TEXT, amount_cents INTEGER NOT NULL, date_depense TEXT NOT NULL,
      nature TEXT NOT NULL, unite_id TEXT, annee_fiscale TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'a_traiter', motif_refus TEXT, sent_to_national_at TEXT,
      cerfa_emis INTEGER NOT NULL DEFAULT 0, cerfa_emis_at TEXT, notes TEXT,
      submitted_by_user_id TEXT, created_at TEXT, updated_at TEXT
    );
    CREATE TABLE abandons_historique (
      id TEXT PRIMARY KEY, abandon_id TEXT NOT NULL, evenement TEXT NOT NULL, motif TEXT,
      acteur_user_id TEXT, created_at TEXT
    );
    CREATE TABLE signatures (
      id TEXT PRIMARY KEY, document_type TEXT, document_id TEXT, signer_role TEXT,
      signer_user_id TEXT, signer_email TEXT, signer_name TEXT, data_hash TEXT,
      previous_signature_id TEXT, chain_hash TEXT, ip TEXT, user_agent TEXT,
      server_timestamp TEXT, tsa_response TEXT, tsa_timestamp TEXT, superseded_at TEXT,
      created_at TEXT
    );
    CREATE TABLE justificatifs (
      id TEXT PRIMARY KEY, group_id TEXT, file_path TEXT, original_filename TEXT,
      mime_type TEXT, entity_type TEXT, entity_id TEXT, obsolete_at TEXT, uploaded_at TEXT
    );
    INSERT INTO groupes VALUES ('g', 'Groupe Test');
    INSERT INTO users (id, email, nom_affichage, role) VALUES
      ('u-jean', 'jean@ex.org', 'Jean Test', 'membre'), ('u-treso', 'treso@ex.org', 'Tess Tréso', 'tresorier');
  `);
});

async function feuilles(abandonId: string) {
  return await db
    .prepare(
      `SELECT file_path, original_filename, mime_type FROM justificatifs
       WHERE entity_type = 'abandon_feuille' AND entity_id = ? ORDER BY rowid`,
    )
    .all<{ file_path: string; original_filename: string; mime_type: string }>(abandonId);
}

async function derniereFeuille(abandonId: string): Promise<string> {
  const fs = await feuilles(abandonId);
  const buf = stored.get(fs[fs.length - 1].file_path);
  expect(buf?.subarray(0, 4).toString()).toBe('%PDF');
  return contenuLisiblePdf(buf!);
}

describe('déclarer un abandon : feuille générée et signée par le donateur', () => {
  it('génère la feuille depuis la saisie et pose la signature du donateur (preuves ADR-023)', async () => {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true }, {
      ip: '203.0.113.7',
      userAgent: 'Firefox',
    });

    const sigs = await listSignatures('abandon', a.id);
    expect(sigs).toHaveLength(1);
    expect(sigs[0]).toMatchObject({
      signer_role: 'demandeur',
      signer_user_id: 'u-jean',
      signer_email: 'jean@ex.org',
      signer_name: 'Jean Test',
      ip: '203.0.113.7',
      user_agent: 'Firefox',
      previous_signature_id: null,
    });
    expect(sigs[0].data_hash).toBe(computeAbandonHash((await getAbandon({ groupId: 'g' }, a.id))!));
    expect(await verifyChain('abandon', a.id)).toEqual({ ok: true });

    const fs = await feuilles(a.id);
    expect(fs).toHaveLength(1);
    expect(fs[0].mime_type).toBe('application/pdf');
    const contenu = await derniereFeuille(a.id);
    expect(contenu).toContain('Déclarationd');
    expect(contenu).toContain('Fraiskmweek-endPionniers');
    expect(contenu).toContain('123,40');
    expect(contenu).toContain('attestesurl');
    expect(contenu).toContain('Donateur:JeanTest');
    expect(contenu).toContain('IP203.0.113.7');
  });

  it('refuse de déclarer sans attestation sur l’honneur : rien n’est enregistré', async () => {
    await expect(declareAbandon(DONATEUR, { ...SAISIE, attestation: false })).rejects.toBeInstanceOf(
      AbandonAttestationError,
    );
    const n = await db.prepare('SELECT COUNT(*) AS n FROM abandons_frais').get<{ n: number }>();
    expect(n?.n).toBe(0);
    expect(stored.size).toBe(0);
  });

  it('une modification périme les signatures (sans les supprimer) et le donateur re-signe', async () => {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true });
    const avant = (await listSignatures('abandon', a.id))[0];

    const revu = await reviseAbandon(
      DONATEUR,
      a.id,
      { ...SAISIE, prenom: 'Jean', nom: 'Test', email: 'jean@ex.org', unite_id: null, notes: null, amount_cents: 15_000 },
      { attestation: true },
    );
    expect(revu?.amount_cents).toBe(15_000);

    const actives = await listSignatures('abandon', a.id);
    expect(actives).toHaveLength(1);
    expect(actives[0].id).not.toBe(avant.id);
    expect(actives[0].data_hash).not.toBe(avant.data_hash);
    const toutes = await listSignatures('abandon', a.id, db, { includeSuperseded: true });
    expect(toutes).toHaveLength(2);
    expect(await derniereFeuille(a.id)).toContain('150,00');
  });
});

describe('valider un abandon : le validateur signe à son tour', () => {
  it('le trésorier signe à la validation, chaîné à la signature du donateur, et la feuille porte les deux', async () => {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true });

    const r = await applyAbandonTransition(TRESORIER, a.id, 'valide', {
      clientMeta: { ip: '198.51.100.2', userAgent: 'Safari' },
    });
    expect(r).toEqual({ ok: true });

    const sigs = await listSignatures('abandon', a.id);
    expect(sigs.map((s) => s.signer_role)).toEqual(['demandeur', 'tresorier']);
    expect(sigs[1]).toMatchObject({
      signer_user_id: 'u-treso',
      signer_email: 'treso@ex.org',
      signer_name: 'Tess Tréso',
      ip: '198.51.100.2',
      user_agent: 'Safari',
      previous_signature_id: sigs[0].id,
    });
    expect(await verifyChain('abandon', a.id)).toEqual({ ok: true });

    expect(await feuilles(a.id)).toHaveLength(2);
    const contenu = await derniereFeuille(a.id);
    expect(contenu).toContain('Donateur:JeanTest');
    expect(contenu).toContain('Trésorier:TessTréso');
  });

  it('un RG qui valide signe en tant que RG', async () => {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true });
    await applyAbandonTransition({ ...TRESORIER, role: 'RG', userId: 'u-rg', email: 'rg@ex.org' }, a.id, 'valide');
    expect((await listSignatures('abandon', a.id)).map((s) => s.signer_role)).toEqual(['demandeur', 'RG']);
  });

  it('un refus ne signe pas', async () => {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true });
    await applyAbandonTransition(TRESORIER, a.id, 'refuse', { motif: 'doublon' });
    expect((await listSignatures('abandon', a.id)).map((s) => s.signer_role)).toEqual(['demandeur']);
  });
});

describe('un abandon refusé est corrigé et renvoyé par son demandeur (#145)', () => {
  const NOUVELLE = {
    ...SAISIE,
    prenom: 'Jean',
    nom: 'Test',
    email: 'jean@ex.org',
    unite_id: null,
    notes: null,
    amount_cents: 9_900,
  };

  async function refuse() {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true });
    await applyAbandonTransition(TRESORIER, a.id, 'valide');
    await applyAbandonTransition(TRESORIER, a.id, 'refuse', { motif: 'justificatif illisible' });
    return a;
  }

  it('renvoi : repasse à traiter, anciennes signatures (donateur + validation) périmées, refus gardé dans l’historique', async () => {
    const a = await refuse();
    expect((await getAbandon({ groupId: 'g' }, a.id))?.status).toBe('refuse');

    const revu = await reviseAbandon(DONATEUR, a.id, NOUVELLE, { attestation: true });
    expect(revu).toMatchObject({ status: 'a_traiter', amount_cents: 9_900, motif_refus: null });

    // Seule la nouvelle signature du donateur compte ; les anciennes sont gardées, périmées.
    expect((await listSignatures('abandon', a.id)).map((s) => s.signer_role)).toEqual(['demandeur']);
    expect(await listSignatures('abandon', a.id, db, { includeSuperseded: true })).toHaveLength(3);

    const historique = await listAbandonHistorique(a.id);
    expect(historique.map((h) => [h.evenement, h.motif])).toEqual([
      ['refuse', 'justificatif illisible'],
      ['resoumis', 'justificatif illisible'],
    ]);
  });

  it('un tiers ne peut pas renvoyer l’abandon d’un autre', async () => {
    const a = await refuse();
    await expect(
      reviseAbandon({ ...DONATEUR, userId: 'u-autre', email: 'autre@ex.org' }, a.id, NOUVELLE, { attestation: true }),
    ).rejects.toBeInstanceOf(AbandonForbiddenError);
    expect((await getAbandon({ groupId: 'g' }, a.id))?.status).toBe('refuse');
  });

  it('un abandon validé ne se renvoie pas', async () => {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true });
    await applyAbandonTransition(TRESORIER, a.id, 'valide');
    expect(await reviseAbandon(DONATEUR, a.id, NOUVELLE, { attestation: true })).toBeNull();
  });

  it('le trésorier rouvre un refus depuis le MCP : à traiter, historique gardé', async () => {
    const a = await refuse();
    const treso = captureTools(registerAbandonTools, { userId: 'u-treso', groupId: 'g', role: 'tresorier' });
    const r = parseToolResult(
      await treso.transition_abandon.handler({ id: a.id, target_status: 'a_traiter' }),
    );
    expect(r).toEqual({ ok: true });
    expect((await getAbandon({ groupId: 'g' }, a.id))?.status).toBe('a_traiter');
    expect((await listAbandonHistorique(a.id)).map((h) => h.evenement)).toEqual(['refuse', 'reouvert']);

    // La validation d'avant le refus est périmée (gardée pour l'audit) : seule la signature du demandeur compte.
    expect((await listSignatures('abandon', a.id)).map((s) => s.signer_role)).toEqual(['demandeur']);
    expect(await listSignatures('abandon', a.id, db, { includeSuperseded: true })).toHaveLength(2);
  });

  it('le demandeur renvoie son refus depuis le MCP (update_abandon), un tiers est refusé', async () => {
    const a = await refuse();
    const args = { id: a.id, montant: '99,00', attestation: true };
    const tiers = captureTools(registerAbandonTools, { userId: 'u-autre', groupId: 'g', role: 'membre' });
    const refus = await tiers.update_abandon.handler(args);
    expect((refus as { isError?: boolean }).isError).toBe(true);
    expect((await getAbandon({ groupId: 'g' }, a.id))?.status).toBe('refuse');

    const jean = captureTools(registerAbandonTools, { userId: 'u-jean', groupId: 'g', role: 'membre' });
    const ok = parseToolResult(await jean.update_abandon.handler(args));
    expect(ok).toMatchObject({ status: 'a_traiter', amount_cents: 9_900 });
  });
});

describe('via le MCP : mêmes règles', () => {
  const tresoMcp = captureTools(registerAbandonTools, { userId: 'u-treso', groupId: 'g', role: 'tresorier' });

  it('create_abandon génère et signe la feuille ; transition_abandon ajoute la signature du validateur', async () => {
    const jeanMcp = captureTools(registerAbandonTools, { userId: 'u-jean', groupId: 'g', role: 'membre' });
    const created = parseToolResult(
      await jeanMcp.create_abandon.handler({
        attestation: true,
        prenom: 'Jean',
        nom: 'Test',
        email: 'jean@ex.org',
        montant: '123,40',
        date_depense: '2026-10-04',
        nature: 'Frais km week-end Pionniers',
      }),
    ) as { id: string; submitted_by_user_id: string };
    expect(created.submitted_by_user_id).toBe('u-jean');
    expect((await listSignatures('abandon', created.id))[0]).toMatchObject({
      signer_role: 'demandeur',
      signer_user_id: 'u-jean',
      signer_email: 'jean@ex.org',
    });
    expect(await feuilles(created.id)).toHaveLength(1);

    const r = parseToolResult(
      await tresoMcp.transition_abandon.handler({ id: created.id, target_status: 'valide' }),
    );
    expect(r).toEqual({ ok: true });
    const sigs = await listSignatures('abandon', created.id);
    expect(sigs.map((s) => [s.signer_role, s.signer_email])).toEqual([
      ['demandeur', 'jean@ex.org'],
      ['tresorier', 'treso@ex.org'],
    ]);
    expect(await verifyChain('abandon', created.id)).toEqual({ ok: true });
    expect(await derniereFeuille(created.id)).toContain('Trésorier:TessTréso');
  });

  it('create_abandon sans attestation est refusé', async () => {
    const r = await tresoMcp.create_abandon.handler({
      attestation: false,
      prenom: 'Jean',
      nom: 'Test',
      montant: '10,00',
      date_depense: '2026-10-04',
      nature: 'Essence',
    });
    expect(JSON.stringify(r)).toMatch(/Argument « attestation » invalide/);
    expect(JSON.stringify(r)).toContain('"isError":true');
    const n = await db.prepare('SELECT COUNT(*) AS n FROM abandons_frais').get<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('update_abandon d’un champ métier re-signe, et exige l’attestation', async () => {
    const a = await declareAbandon(DONATEUR, { ...SAISIE, attestation: true });

    const refus = await tresoMcp.update_abandon.handler({ id: a.id, montant: '1,00' });
    expect(JSON.stringify(refus)).toMatch(/Argument « attestation » invalide/);
    expect(JSON.stringify(refus)).toContain('"isError":true');
    expect((await getAbandon({ groupId: 'g' }, a.id))?.amount_cents).toBe(12_340);

    await tresoMcp.update_abandon.handler({ id: a.id, montant: '99,00', attestation: true });
    const actives = await listSignatures('abandon', a.id);
    expect(actives).toHaveLength(1);
    expect(actives[0].data_hash).toBe(computeAbandonHash((await getAbandon({ groupId: 'g' }, a.id))!));
    expect(await derniereFeuille(a.id)).toContain('99,00');
  });
});
