// Tickets #43 et #208 : la feuille de remboursement du dossier d'exercice est
// régénérée avec l'IBAN / BIC masqués, qu'elle ait été enregistrée ou non,
// dès que la demande a une signature active.

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../../db';
import { contenuLisiblePdf, sansEspaces } from '../../../pdf/__tests__/texte-pdf';

let db: DbWrapper;
vi.mock('../../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../db')>()),
  getDb: () => db,
}));

import { feuilleArchiveMasquee, origineFeuille, type FeuilleArchive } from '../feuilles';
import { renderFeuilleRemboursementCourante } from '../../remboursement-signing';
import { computeRemboursementHash, getRemboursement, listLignes } from '../../remboursements';

const IBAN = 'FR76 3000 6000 0112 3456 7890 189';
const BIC = 'AGRIFRPP882';

beforeEach(async () => {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  db = wrapClient(client);
  await db.exec(`
    CREATE TABLE groupes (id TEXT PRIMARY KEY, nom TEXT);
    CREATE TABLE unites (id TEXT PRIMARY KEY, code TEXT);
    CREATE TABLE modes_paiement (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE remboursements (
      id TEXT PRIMARY KEY, group_id TEXT, demandeur TEXT, prenom TEXT, nom TEXT, email TEXT,
      rib_texte TEXT, rib_file_path TEXT, unite_id TEXT, mode_paiement_id TEXT,
      submitted_by_user_id TEXT
    );
    CREATE TABLE remboursement_lignes (
      id TEXT PRIMARY KEY, remboursement_id TEXT, date_depense TEXT, amount_cents INTEGER,
      nature TEXT, notes TEXT, type TEXT, distance_km_dixiemes INTEGER,
      taux_km_millicents INTEGER, created_at TEXT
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
      entity_type TEXT, entity_id TEXT, obsolete_at TEXT, uploaded_at TEXT
    );
    INSERT INTO groupes VALUES ('g', 'Groupe Test');
    INSERT INTO remboursements (id, group_id, demandeur, prenom, nom, email, rib_texte)
      VALUES ('RBT-1', 'g', 'Jean Test', 'Jean', 'Test', 'jean@ex.org', '${IBAN} / ${BIC}');
    INSERT INTO remboursement_lignes VALUES
      ('L1', 'RBT-1', '2026-07-12', 4250, 'Métro', NULL, 'depense', NULL, NULL, '2026-07-12T10:00:00Z');
    INSERT INTO signatures VALUES
      ('S1', 'remboursement', 'RBT-1', 'demandeur', NULL, 'jean@ex.org', 'Jean Test',
       '${'a'.repeat(64)}', NULL, '${'b'.repeat(64)}', '203.0.113.7', NULL,
       '2026-07-12T10:00:00Z', NULL, NULL, NULL, '2026-07-12T10:00:00Z'),
      ('S0', 'remboursement', 'RBT-1', 'tresorier', NULL, 'perime@ex.org', 'Signataire Périmé',
       '${'c'.repeat(64)}', NULL, '${'d'.repeat(64)}', NULL, NULL,
       '2026-07-11T10:00:00Z', NULL, NULL, '2026-07-12T09:00:00Z', '2026-07-11T10:00:00Z');
  `);
});

async function ajouterFeuille(id: string, uploadedAt: string, obsolete: string | null = null) {
  await db
    .prepare(
      `INSERT INTO justificatifs (id, group_id, file_path, original_filename, entity_type, entity_id, obsolete_at, uploaded_at)
       VALUES (?, 'g', 'remboursement_feuille/RBT-1/f.pdf', 'feuille-RBT-1.pdf', 'remboursement_feuille', 'RBT-1', ?, ?)`,
    )
    .run(id, obsolete, uploadedAt);
}

async function empreinteActuelle(): Promise<string> {
  const rbt = await getRemboursement({ groupId: 'g' }, 'RBT-1');
  return computeRemboursementHash(rbt!, await listLignes('RBT-1'));
}

async function signerAvecEmpreinteActuelle() {
  await db.prepare(`UPDATE signatures SET data_hash = ? WHERE superseded_at IS NULL`).run(await empreinteActuelle());
  await db
    .prepare(
      `INSERT INTO signatures VALUES
        ('S2', 'remboursement', 'RBT-1', 'tresorier', NULL, 'tres@ex.org', 'Trésorière Valide',
         ?, 'S1', ?, '198.51.100.4', NULL,
         '2026-07-20T18:30:00Z', NULL, NULL, NULL, '2026-07-20T18:30:00Z')`,
    )
    .run(await empreinteActuelle(), 'e'.repeat(64));
}

function contenu(feuille: FeuilleArchive | null): string {
  expect(feuille).not.toBeNull();
  return contenuLisiblePdf(feuille!.pdf);
}

function expectSansCoordonneesBancaires(texte: string) {
  expect(texte).not.toContain(sansEspaces(IBAN));
  expect(texte).not.toContain('34567890189');
  expect(texte).not.toContain(BIC);
  expect(texte).toContain('masquédanscettecopie');
}

describe('feuilleArchiveMasquee : feuille enregistrée', () => {
  it('régénère la feuille courante : même contenu et mêmes signatures, sans IBAN ni BIC', async () => {
    await ajouterFeuille('JUS-OLD', '2026-07-12T10:00:01Z');
    await ajouterFeuille('JUS-NEW', '2026-07-15T08:00:00Z');
    const feuille = await feuilleArchiveMasquee('g', 'RBT-1');
    expect(feuille?.origine).toBe('enregistree');
    const texte = contenu(feuille);

    expectSansCoordonneesBancaires(texte);
    expect(texte).toContain('RBT-1');
    expect(texte).toContain('JeanTest');
    expect(texte).toContain('Métro');
    expect(texte).toContain('Demandeur:JeanTest');
    expect(texte).toContain('IP203.0.113.7');
    expect(texte).toContain('a'.repeat(32));
    expect(texte).not.toContain('SignatairePérimé');
    expect(texte).toContain('DocumentgénéréparBaloole2026-07-15');
  });

  it('la feuille de l’app (rendu par défaut) imprime toujours l’IBAN et le BIC', async () => {
    const texte = contenuLisiblePdf(
      await renderFeuilleRemboursementCourante({ groupId: 'g', rbtId: 'RBT-1', submittedAt: '2026-07-15' }),
    );
    expect(texte).toContain(sansEspaces(IBAN));
    expect(texte).toContain(BIC);
  });
});

describe('feuilleArchiveMasquee : demande signée sans feuille enregistrée', () => {
  it('reconstitue la feuille depuis la demande et ses signatures d’origine, IBAN masqué', async () => {
    await signerAvecEmpreinteActuelle();
    const feuille = await feuilleArchiveMasquee('g', 'RBT-1');
    expect(feuille?.origine).toBe('reconstituee');
    const texte = contenu(feuille);

    expectSansCoordonneesBancaires(texte);
    expect(texte).toContain('RBT-1');
    expect(texte).toContain('Métro');
    expect(texte).toContain('Demandeur:JeanTest');
    expect(texte).toContain('TrésorièreValide');
    expect(texte).toContain('IP203.0.113.7');
    expect(texte).toContain('IP198.51.100.4');
    expect(texte).not.toContain('SignatairePérimé');
  });

  it('porte la date de la dernière signature, pas celle de l’export', async () => {
    await signerAvecEmpreinteActuelle();
    const texte = contenu(await feuilleArchiveMasquee('g', 'RBT-1'));
    expect(texte).toContain('DocumentgénéréparBaloole2026-07-20');
    expect(texte).not.toContain(`DocumentgénéréparBaloole${new Date().toISOString().slice(0, 10)}`);
  });

  it('est conforme quand la demande correspond à l’empreinte signée', async () => {
    await signerAvecEmpreinteActuelle();
    expect(await feuilleArchiveMasquee('g', 'RBT-1')).toMatchObject({ origine: 'reconstituee', empreinteConforme: true });
  });

  it('n’est pas conforme quand la demande a changé depuis la signature', async () => {
    await signerAvecEmpreinteActuelle();
    await db.prepare(`UPDATE remboursement_lignes SET amount_cents = 9900 WHERE id = 'L1'`).run();
    expect(await feuilleArchiveMasquee('g', 'RBT-1')).toMatchObject({ origine: 'reconstituee', empreinteConforme: false });
  });

  it('n’est pas conforme quand une seule signature porte une autre empreinte', async () => {
    await signerAvecEmpreinteActuelle();
    await db.prepare(`UPDATE signatures SET data_hash = ? WHERE id = 'S2'`).run('f'.repeat(64));
    expect(await feuilleArchiveMasquee('g', 'RBT-1')).toMatchObject({ empreinteConforme: false });
  });

  it('seules des feuilles obsolètes : reconstituée, la demande reste signée', async () => {
    await ajouterFeuille('JUS-OBS', '2026-07-12T10:00:01Z', '2026-08-01T00:00:00Z');
    expect((await feuilleArchiveMasquee('g', 'RBT-1'))?.origine).toBe('reconstituee');
  });

  it('ne lit pas la feuille enregistrée d’un autre groupe', async () => {
    await db
      .prepare(
        `INSERT INTO justificatifs (id, group_id, file_path, original_filename, entity_type, entity_id, uploaded_at)
         VALUES ('JUS-X', 'autre', 'x.pdf', 'x.pdf', 'remboursement_feuille', 'RBT-1', '2026-07-15T08:00:00Z')`,
      )
      .run();
    expect((await feuilleArchiveMasquee('g', 'RBT-1'))?.origine).toBe('reconstituee');
  });

  it('n’écrit rien en base : ni feuille enregistrée, ni signature', async () => {
    await signerAvecEmpreinteActuelle();
    await ajouterFeuille('JUS-OBS', '2026-07-12T10:00:01Z', '2026-08-01T00:00:00Z');
    const avant = {
      justificatifs: await db.prepare('SELECT * FROM justificatifs ORDER BY id').all(),
      signatures: await db.prepare('SELECT * FROM signatures ORDER BY id').all(),
    };
    await feuilleArchiveMasquee('g', 'RBT-1');
    expect(await db.prepare('SELECT * FROM justificatifs ORDER BY id').all()).toEqual(avant.justificatifs);
    expect(await db.prepare('SELECT * FROM signatures ORDER BY id').all()).toEqual(avant.signatures);
  });
});

describe('feuilleArchiveMasquee : demande jamais signée', () => {
  it('pas de feuille dans l’archive', async () => {
    await db.prepare(`DELETE FROM signatures`).run();
    expect(await feuilleArchiveMasquee('g', 'RBT-1')).toBeNull();
  });

  it('seulement des signatures périmées : pas de feuille', async () => {
    await db.prepare(`UPDATE signatures SET superseded_at = '2026-08-01T00:00:00Z'`).run();
    expect(await feuilleArchiveMasquee('g', 'RBT-1')).toBeNull();
  });
});

describe('origineFeuille', () => {
  it('enregistrée quand une feuille courante est en base', async () => {
    await ajouterFeuille('JUS-NEW', '2026-07-15T08:00:00Z');
    expect(await origineFeuille('g', 'RBT-1')).toBe('enregistree');
  });

  it('reconstituée quand la demande est signée sans feuille enregistrée', async () => {
    expect(await origineFeuille('g', 'RBT-1')).toBe('reconstituee');
  });

  it('jamais signée sans signature active ni feuille', async () => {
    await db.prepare(`UPDATE signatures SET superseded_at = '2026-08-01T00:00:00Z'`).run();
    expect(await origineFeuille('g', 'RBT-1')).toBe('jamais_signee');
  });
});
