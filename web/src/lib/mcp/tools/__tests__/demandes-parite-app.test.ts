// #78 — une demande créée par le MCP suit les règles de l'app : propriétaire,
// lignes, justificatifs, feuille PDF, signature (avec ses preuves), emails ;
// un refus exige un motif. BDD réelle (schéma complet, en mémoire) : seuls
// le stockage, l'envoi d'email et le rendu PDF sont simulés.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '@/lib/db';
import { ensureAuthSchema } from '@/lib/auth/schema';
import { captureTools, parseToolResult } from './test-helpers';
import { registerRemboursementTools } from '../remboursements';
import { registerAbandonTools } from '../abandons';
import { listRemboursements } from '@/lib/services/remboursements';
import { listAbandons } from '@/lib/services/abandons';

let testDb: DbWrapper;
vi.mock('@/lib/db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/db')>();
  return { ...actual, getDb: () => testDb };
});
vi.mock('@/lib/storage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/storage')>();
  return {
    ...actual,
    getStorage: () => ({ put: async () => {}, fetch: async () => null, head: async () => null }),
  };
});
const sent: Array<{ to: string; subject: string; text: string }> = [];
vi.mock('@/lib/email/transport', () => ({
  sendMail: async (m: { to: string; subject: string; text: string }) => {
    sent.push(m);
  },
}));
vi.mock('@/lib/pdf/feuille-remboursement', () => ({
  renderFeuilleRemboursementPdf: async () => Buffer.from('%PDF-1.4 feuille'),
}));
vi.mock('@/lib/pdf/feuille-abandon', () => ({
  renderFeuilleAbandonPdf: async () => Buffer.from('%PDF-1.4 feuille abandon'),
}));

const TRESO = { userId: 'u-treso', role: 'tresorier' };
const MEMBRE = { userId: 'u-marie', role: 'membre' };
const META = { ip: '203.0.113.7', userAgent: 'Claude-Desktop/1.0' };
const PDF = { filename: 'ticket.pdf', content_base64: Buffer.from('%PDF-1.4 x').toString('base64') };

// Schéma complet (métier + migrations d'auth : colonnes km, signatures
// périmées…) monté une fois — il ne tourne qu'une fois par process ; les
// données sont remises à zéro avant chaque test.
beforeAll(async () => {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  testDb = wrapClient(client);
  await ensureAuthSchema();
});

async function seed(): Promise<void> {
  for (const t of [
    'groupes', 'users', 'remboursements', 'remboursement_lignes', 'justificatifs',
    'signatures', 'abandons_frais',
  ]) {
    await testDb.exec(`DELETE FROM ${t}`);
  }
  await testDb.exec(`
    INSERT INTO groupes (id, code, nom, taux_km_millicents) VALUES ('g-test', 'GT', 'Groupe test', 354);
    INSERT INTO users (id, group_id, email, nom_affichage, role, statut) VALUES
      ('u-treso', 'g-test', 'treso@x.fr', 'Trésorier', 'tresorier', 'actif'),
      ('u-treso2', 'g-test', 'treso2@x.fr', 'Co-trésorière', 'tresorier', 'actif'),
      ('u-rg', 'g-test', 'rg@x.fr', 'RG', 'RG', 'actif'),
      ('u-marie', 'g-test', 'marie@x.fr', 'Marie', 'membre', 'actif');
  `);
  sent.length = 0;
}

function rembTools(ctx = TRESO) {
  return captureTools(registerRemboursementTools, { ...ctx, clientMeta: META });
}

async function creerPourMarie() {
  const r = await rembTools().create_remboursement.handler({
    prenom: 'Marie',
    nom: 'Martin',
    email: 'Marie@x.fr',
    lignes: [
      { type: 'depense', date: '2026-11-02', nature: 'Intendance', montant: '32,50' },
      { type: 'km', date: '2026-11-03', nature: 'Trajet camp', km: '10' },
    ],
    justificatifs: [PDF],
    rib_texte: 'FR76 0000',
  });
  return parseToolResult(r) as { id: string; submitted_by_user_id: string; total_cents: number };
}

describe('#78 — create_remboursement (MCP) = formulaire de l’app', () => {
  beforeEach(seed);

  it('appartient au membre, porte lignes, justificatif, feuille PDF et signature', async () => {
    const rbt = await creerPourMarie();

    expect(rbt.submitted_by_user_id).toBe('u-marie');
    // 32,50 € + 10 km × 0,354 € = 32,50 + 3,54
    expect(rbt.total_cents).toBe(3250 + 354);

    const lignes = await testDb
      .prepare('SELECT type, amount_cents FROM remboursement_lignes WHERE remboursement_id = ? ORDER BY date_depense')
      .all<{ type: string; amount_cents: number }>(rbt.id);
    expect(lignes).toEqual([
      { type: 'depense', amount_cents: 3250 },
      { type: 'km', amount_cents: 354 },
    ]);

    const pieces = await testDb
      .prepare('SELECT entity_type FROM justificatifs WHERE entity_id = ? ORDER BY entity_type')
      .all<{ entity_type: string }>(rbt.id);
    expect(pieces.map((p) => p.entity_type)).toEqual(['remboursement', 'remboursement_feuille']);

    const sig = await testDb
      .prepare("SELECT * FROM signatures WHERE document_type = 'remboursement' AND document_id = ?")
      .all<Record<string, string>>(rbt.id);
    expect(sig).toHaveLength(1);
    expect(sig[0]).toMatchObject({
      signer_role: 'demandeur',
      signer_user_id: 'u-marie',
      signer_email: 'Marie@x.fr',
      ip: META.ip,
      user_agent: META.userAgent,
    });
  });

  it('le membre la voit dans « Mes demandes »', async () => {
    const rbt = await creerPourMarie();
    const mes = await listRemboursements({ groupId: 'g-test', submittedByUserId: 'u-marie' }, {});
    expect(mes.map((r) => r.id)).toEqual([rbt.id]);
  });

  it('prévient les trésoriers, sauf celui qui la saisit', async () => {
    await creerPourMarie();
    expect(sent.map((m) => m.to)).toEqual(['treso2@x.fr']);
    expect(sent[0].subject).toMatch(/Nouvelle demande de remboursement — Marie Martin/);
  });

  it('le membre est notifié des suites de sa demande', async () => {
    const rbt = await creerPourMarie();
    sent.length = 0;
    const r = await rembTools().transition_remboursement.handler({
      id: rbt.id,
      target_status: 'valide_tresorier',
    });
    expect(parseToolResult(r)).toEqual({ ok: true });
    // + le RG, appelé à contresigner (#73).
    expect(sent.map((m) => m.to).sort()).toEqual(['marie@x.fr', 'rg@x.fr']);
  });

  it('sans compte au groupe pour cet email, la demande revient à qui la saisit', async () => {
    const r = await rembTools().create_remboursement.handler({
      prenom: 'Paul',
      nom: 'Externe',
      email: 'paul@ailleurs.fr',
      lignes: [{ type: 'depense', date: '2026-11-02', nature: 'Achat', montant: '10' }],
      justificatifs: [PDF],
    });
    expect((parseToolResult(r) as { submitted_by_user_id: string }).submitted_by_user_id).toBe('u-treso');
  });

  it('refuse un justificatif invalide sans rien créer', async () => {
    const r = await rembTools().create_remboursement.handler({
      prenom: 'Marie',
      nom: 'Martin',
      email: 'marie@x.fr',
      lignes: [{ type: 'depense', date: '2026-11-02', nature: 'Achat', montant: '10' }],
      justificatifs: [{ filename: 'virus.exe', content_base64: 'AAAA' }],
    });
    expect(typeof parseToolResult(r)).toBe('string');
    const n = await testDb.prepare('SELECT COUNT(*) AS n FROM remboursements').get<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('une signature de validation via le MCP porte IP et user agent (ADR-023)', async () => {
    const rbt = await creerPourMarie();
    await rembTools().transition_remboursement.handler({ id: rbt.id, target_status: 'valide_tresorier' });
    const sig = await testDb
      .prepare("SELECT ip, user_agent FROM signatures WHERE document_id = ? AND signer_role = 'tresorier'")
      .get<{ ip: string; user_agent: string }>(rbt.id);
    expect(sig).toEqual({ ip: META.ip, user_agent: META.userAgent });
  });
});

describe('#78 — refus via le MCP : motif obligatoire', () => {
  beforeEach(seed);

  it('remboursement : sans motif, refusé et statut inchangé', async () => {
    const rbt = await creerPourMarie();
    for (const motif of [undefined, '   ']) {
      const r = await rembTools().transition_remboursement.handler({
        id: rbt.id,
        target_status: 'refuse',
        motif,
      });
      expect((r as { isError?: boolean }).isError).toBe(true);
      expect(parseToolResult(r)).toContain('Motif de refus requis.');
    }
    const row = await testDb
      .prepare('SELECT status FROM remboursements WHERE id = ?')
      .get<{ status: string }>(rbt.id);
    expect(row?.status).toBe('a_traiter');

    const ok = await rembTools().transition_remboursement.handler({
      id: rbt.id,
      target_status: 'refuse',
      motif: 'Justificatif illisible',
    });
    expect(parseToolResult(ok)).toEqual({ ok: true });
  });

  it('abandon : sans motif, refusé et statut inchangé', async () => {
    const tools = captureTools(registerAbandonTools, { ...TRESO, clientMeta: META });
    const created = parseToolResult(
      await tools.create_abandon.handler({
        attestation: true,
        prenom: 'Marie',
        nom: 'Martin',
        email: 'marie@x.fr',
        montant: '20',
        date_depense: '2026-11-02',
        nature: 'Intendance',
      }),
    ) as { id: string };

    const r = await tools.transition_abandon.handler({ id: created.id, target_status: 'refuse' });
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(parseToolResult(r)).toContain('Motif de refus requis.');
    const row = await testDb
      .prepare('SELECT status FROM abandons_frais WHERE id = ?')
      .get<{ status: string }>(created.id);
    expect(row?.status).toBe('a_traiter');
  });
});

describe('#78 — create_abandon (MCP) = formulaire de l’app', () => {
  beforeEach(seed);

  async function declarerPourMarie() {
    const tools = captureTools(registerAbandonTools, { ...TRESO, clientMeta: META });
    const created = parseToolResult(
      await tools.create_abandon.handler({
        attestation: true,
        prenom: 'Marie',
        nom: 'Martin',
        email: 'marie@x.fr',
        montant: '20',
        date_depense: '2025-12-30',
        nature: 'Intendance',
        justificatifs: [PDF],
      }),
    ) as { id: string; submitted_by_user_id: string; annee_fiscale: string; donateur: string };
    return { tools, created };
  }

  it('appartient au membre, porte ses pièces, année fiscale de la date, admins prévenus', async () => {
    const { created } = await declarerPourMarie();

    expect(created.submitted_by_user_id).toBe('u-marie');
    expect(created.annee_fiscale).toBe('2025');
    expect(created.donateur).toBe('Marie Martin');

    const mes = await listAbandons({ groupId: 'g-test', submittedByUserId: 'u-marie' }, {});
    expect(mes.map((a) => a.id)).toEqual([created.id]);

    const pieces = await testDb
      .prepare('SELECT entity_type FROM justificatifs WHERE entity_id = ? ORDER BY entity_type')
      .all<{ entity_type: string }>(created.id);
    expect(pieces.map((p) => p.entity_type)).toEqual(['abandon', 'abandon_feuille']);

    // Même règle que toute création (#73) : les trésoriers, sauf qui saisit.
    expect(sent.map((m) => m.to).sort()).toEqual(['treso2@x.fr']);
  });

  it('la feuille est signée par le donateur avec IP et user agent (ADR-023)', async () => {
    const { created } = await declarerPourMarie();
    const sig = await testDb
      .prepare("SELECT * FROM signatures WHERE document_type = 'abandon' AND document_id = ?")
      .all<Record<string, string>>(created.id);
    expect(sig).toHaveLength(1);
    expect(sig[0]).toMatchObject({
      signer_role: 'demandeur',
      signer_user_id: 'u-marie',
      signer_email: 'marie@x.fr',
      ip: META.ip,
      user_agent: META.userAgent,
    });
  });

  it('une validation via le MCP signe avec IP et user agent (ADR-023)', async () => {
    const { tools, created } = await declarerPourMarie();
    const r = await tools.transition_abandon.handler({ id: created.id, target_status: 'valide' });
    expect(parseToolResult(r)).toEqual({ ok: true });
    const sig = await testDb
      .prepare("SELECT ip, user_agent FROM signatures WHERE document_id = ? AND signer_role = 'tresorier'")
      .get<{ ip: string; user_agent: string }>(created.id);
    expect(sig).toEqual({ ip: META.ip, user_agent: META.userAgent });
  });

  it('sans attestation, rien n’est créé', async () => {
    const tools = captureTools(registerAbandonTools, { ...TRESO, clientMeta: META });
    const r = await tools.create_abandon.handler({
      attestation: false,
      prenom: 'Marie',
      nom: 'Martin',
      montant: '20',
      date_depense: '2026-11-02',
      nature: 'Intendance',
    });
    expect(parseToolResult(r)).toMatch(/attestation/);
    const n = await testDb.prepare('SELECT COUNT(*) AS n FROM abandons_frais').get<{ n: number }>();
    expect(n?.n).toBe(0);
  });

  it('un membre qui déclare pour lui-même en est le propriétaire', async () => {
    const tools = captureTools(registerAbandonTools, { ...MEMBRE, clientMeta: META });
    const created = parseToolResult(
      await tools.create_abandon.handler({
        attestation: true,
        prenom: 'Marie',
        nom: 'Martin',
        montant: '5',
        date_depense: '2026-11-02',
        nature: 'Trajet',
      }),
    ) as { submitted_by_user_id: string };
    expect(created.submitted_by_user_id).toBe('u-marie');
  });
});
