// #73 — Les membres et les validateurs sont prévenus quand leurs demandes
// bougent, de la même façon depuis l'app (server actions) et depuis le MCP
// (tools). BDD réelle (schéma complet, en mémoire) : seuls le stockage,
// l'envoi d'email, le rendu PDF et la session Next sont simulés.
//
// Si un de ces tests rougit : la notification vit dans le SERVICE
// (services/demande-notifications.ts, appelé par depots.ts,
// abandon-transition.ts, remboursement-transition.ts…), pas dans l'action
// ni dans le tool. Un nouveau chemin qui change un statut doit passer par
// ces services.

import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '@/lib/db';
import { ensureAuthSchema } from '@/lib/auth/schema';
import { captureTools, parseToolResult } from './test-helpers';
import { registerRemboursementTools } from '../remboursements';
import { registerAbandonTools } from '../abandons';
import { registerDepotsTools } from '../depots';
import { registerInboxTools } from '../inbox';
import * as depotActions from '@/lib/actions/depots';
import * as abandonActions from '@/lib/actions/abandons';
import { updateRemboursementStatus } from '@/lib/actions/remboursements/status';
import { attachDepotToEcriture, createDepot } from '@/lib/services/depots';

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

// Session de l'app : l'acteur courant des server actions.
type Who = { userId: string; role: string; email: string; name: string };
const TRESO: Who = { userId: 'u-treso', role: 'tresorier', email: 'treso@x.fr', name: 'Trésorier' };
const MARIE: Who = { userId: 'u-marie', role: 'membre', email: 'marie@x.fr', name: 'Marie' };
let current: Who = TRESO;
vi.mock('@/lib/context', () => ({
  getCurrentContext: async () => ({ ...current, groupId: 'g-test', scopeUniteIds: [] }),
}));
vi.mock('next/navigation', () => ({
  redirect: (url: string) => {
    throw Object.assign(new Error('NEXT_REDIRECT'), { url });
  },
}));
vi.mock('next/cache', () => ({ revalidatePath: () => {} }));
vi.mock('next/headers', () => ({ headers: async () => new Headers() }));

const META = { ip: '203.0.113.7', userAgent: 'Claude-Desktop/1.0' };
const PDF = { filename: 'ticket.pdf', content_base64: Buffer.from('%PDF-1.4 x').toString('base64') };
const APP = 'https://baloo.benomite.com';

beforeAll(async () => {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  testDb = wrapClient(client);
  await ensureAuthSchema();
});

beforeEach(async () => {
  for (const t of [
    'groupes', 'users', 'remboursements', 'remboursement_lignes', 'justificatifs',
    'signatures', 'abandons_frais', 'depots_justificatifs', 'ecritures',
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
    INSERT INTO ecritures (id, group_id, date_ecriture, description, amount_cents, type, status)
      VALUES ('ECR-2026-001', 'g-test', '2026-11-02', 'Leclerc', 1250, 'depense', 'draft');
    INSERT INTO remboursements (id, group_id, demandeur, status, submitted_by_user_id)
      VALUES ('RBT-2026-900', 'g-test', 'Marie Martin', 'a_traiter', 'u-marie');
  `);
  current = TRESO;
  sent.length = 0;
});

function mcp(register: Parameters<typeof captureTools>[0], who: Who = TRESO) {
  return captureTools(register, { userId: who.userId, role: who.role, clientMeta: META });
}

// Server action : la redirection finale de Next est une exception.
async function app(run: () => Promise<unknown>, who: Who = TRESO): Promise<void> {
  current = who;
  try {
    await run();
  } catch (err) {
    if ((err as Error).message !== 'NEXT_REDIRECT') throw err;
  }
}

function form(fields: Record<string, string>): FormData {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.set(k, v);
  return fd;
}

async function depotDeMarie(id = 'DEP-2026-001'): Promise<string> {
  await testDb
    .prepare(
      `INSERT INTO depots_justificatifs (id, group_id, submitted_by_user_id, titre, statut)
       VALUES (?, 'g-test', 'u-marie', 'Ticket Leclerc', 'a_traiter')`,
    )
    .run(id);
  return id;
}

const destinataires = () => sent.map((m) => m.to).sort();

// --- Dépôts ---------------------------------------------------------------

const REJET = {
  app: (id: string) => app(() => depotActions.rejectDepot(form({ id, motif: 'Photo floue' }))),
  mcp: (id: string) => mcp(registerDepotsTools).reject_depot.handler({ depot_id: id, motif: 'Photo floue' }),
};
const LIEN_ECRITURE = {
  app: (id: string) =>
    app(() => depotActions.attachDepotToEcriture(form({ depot_id: id, ecriture_id: 'ECR-2026-001' }))),
  mcp: (id: string) =>
    mcp(registerInboxTools).inbox_link.handler({ depot_id: id, ecriture_id: 'ECR-2026-001' }),
};
const LIEN_REMB = {
  app: (id: string) =>
    app(() =>
      depotActions.attachDepotToRemboursement(form({ depot_id: id, remboursement_id: 'RBT-2026-900' })),
    ),
  mcp: (id: string) =>
    mcp(registerDepotsTools).attach_depot_to_remboursement.handler({
      depot_id: id,
      remboursement_id: 'RBT-2026-900',
    }),
};

describe('#73 — dépôt rejeté ou rapproché : le déposeur reçoit un email qui y mène', () => {
  for (const via of ['app', 'mcp'] as const) {
    it(`rejet (${via}) : avec le motif`, async () => {
      const id = await depotDeMarie();
      await REJET[via](id);
      expect(destinataires()).toEqual(['marie@x.fr']);
      expect(sent[0].text).toContain('Motif : Photo floue');
      expect(sent[0].text).toContain(`${APP}/depots/${id}`);
    });

    it(`rapproché d'une écriture (${via})`, async () => {
      const id = await depotDeMarie();
      await LIEN_ECRITURE[via](id);
      expect(destinataires()).toEqual(['marie@x.fr']);
      expect(sent[0].text).toContain('ECR-2026-001');
      expect(sent[0].text).toContain(`${APP}/depots/${id}`);
    });

    it(`rapproché d'une demande de remboursement (${via})`, async () => {
      const id = await depotDeMarie();
      await LIEN_REMB[via](id);
      expect(destinataires()).toEqual(['marie@x.fr']);
      expect(sent[0].text).toContain('RBT-2026-900');
      expect(sent[0].text).toContain(`${APP}/depots/${id}`);
    });
  }

  it('rapprochement automatique (sans auteur) : le déposeur est prévenu aussi', async () => {
    const id = await depotDeMarie();
    await attachDepotToEcriture({ groupId: 'g-test' }, id, 'ECR-2026-001');
    expect(destinataires()).toEqual(['marie@x.fr']);
  });

  it('personne n’est prévenu de sa propre action', async () => {
    await testDb.exec(`
      INSERT INTO depots_justificatifs (id, group_id, submitted_by_user_id, titre, statut)
      VALUES ('DEP-2026-002', 'g-test', 'u-treso', 'Mon ticket', 'a_traiter')
    `);
    await LIEN_ECRITURE.mcp('DEP-2026-002');
    expect(sent).toEqual([]);
  });
});

// --- Abandons -------------------------------------------------------------

async function abandonDeMarie(): Promise<string> {
  const created = parseToolResult(
    await mcp(registerAbandonTools).create_abandon.handler({
      attestation: true,
      prenom: 'Marie',
      nom: 'Martin',
      email: 'marie@x.fr',
      montant: '20',
      date_depense: '2026-11-02',
      nature: 'Intendance',
    }),
  ) as { id: string };
  sent.length = 0;
  return created.id;
}

const ABANDON = {
  app: {
    valide: (id: string) => app(() => abandonActions.validateAbandon(id)),
    refuse: (id: string) => app(() => abandonActions.refuseAbandon(id, form({ motif: 'Hors camp' }))),
    envoye_national: (id: string) => app(() => abandonActions.markAbandonSentToNational(id)),
    cerfa: (id: string) => app(() => abandonActions.setCerfaEmis(id, true)),
  },
  mcp: {
    valide: (id: string) =>
      mcp(registerAbandonTools).transition_abandon.handler({ id, target_status: 'valide' }),
    refuse: (id: string) =>
      mcp(registerAbandonTools).transition_abandon.handler({
        id,
        target_status: 'refuse',
        motif: 'Hors camp',
      }),
    envoye_national: (id: string) =>
      mcp(registerAbandonTools).transition_abandon.handler({ id, target_status: 'envoye_national' }),
    cerfa: (id: string) => mcp(registerAbandonTools).update_abandon.handler({ id, cerfa_emis: true }),
  },
};

describe('#73 — abandon : le demandeur est prévenu de chaque décision', () => {
  for (const via of ['app', 'mcp'] as const) {
    it(`validé, envoyé au national, CERFA émis (${via}) : un email à chaque étape`, async () => {
      const id = await abandonDeMarie();
      const lien = `${APP}/abandons/${id}`;

      await ABANDON[via].valide(id);
      expect(destinataires()).toEqual(['marie@x.fr']);
      expect(sent[0].subject).toMatch(/validé/);
      expect(sent[0].text).toContain(lien);

      sent.length = 0;
      await ABANDON[via].envoye_national(id);
      expect(destinataires()).toEqual(['marie@x.fr']);
      expect(sent[0].subject).toMatch(/envoyé au national/);
      expect(sent[0].text).toContain(lien);

      sent.length = 0;
      await ABANDON[via].cerfa(id);
      expect(destinataires()).toEqual(['marie@x.fr']);
      expect(sent[0].subject).toMatch(/reçu fiscal émis/);
      expect(sent[0].text).toContain(lien);

      // Déjà émis : pas de second email.
      sent.length = 0;
      await ABANDON[via].cerfa(id);
      expect(sent).toEqual([]);
    });

    it(`refusé (${via}) : avec le motif`, async () => {
      const id = await abandonDeMarie();
      await ABANDON[via].refuse(id);
      expect(destinataires()).toEqual(['marie@x.fr']);
      expect(sent[0].text).toContain('Motif : Hors camp');
      expect(sent[0].text).toContain(`${APP}/abandons/${id}`);
    });
  }

  it('un membre ne peut pas marquer le CERFA émis via le MCP (comme dans l’app)', async () => {
    const id = await abandonDeMarie();
    const r = await mcp(registerAbandonTools, MARIE).update_abandon.handler({ id, cerfa_emis: true });
    expect((r as { isError?: boolean }).isError).toBe(true);
    expect(parseToolResult(r)).toMatch(/réservé/);
    const row = await testDb
      .prepare('SELECT cerfa_emis FROM abandons_frais WHERE id = ?')
      .get<{ cerfa_emis: number }>(id);
    expect(row?.cerfa_emis).toBe(0);
  });
});

// --- Remboursements : contresignature du RG -------------------------------

async function rembDeMarie(): Promise<string> {
  const r = parseToolResult(
    await mcp(registerRemboursementTools).create_remboursement.handler({
      prenom: 'Marie',
      nom: 'Martin',
      email: 'marie@x.fr',
      lignes: [{ type: 'depense', date: '2026-11-02', nature: 'Intendance', montant: '32,50' }],
      justificatifs: [PDF],
    }),
  ) as { id: string };
  sent.length = 0;
  return r.id;
}

describe('#73 — une demande qui attend la validation du RG lui est envoyée', () => {
  const VALIDER = {
    app: (id: string) => app(() => updateRemboursementStatus(id, 'valide_tresorier')),
    mcp: (id: string) =>
      mcp(registerRemboursementTools).transition_remboursement.handler({
        id,
        target_status: 'valide_tresorier',
      }),
  };

  for (const via of ['app', 'mcp'] as const) {
    it(`validée par le trésorier (${via}) : le RG reçoit un lien vers la demande`, async () => {
      const id = await rembDeMarie();
      await VALIDER[via](id);
      const rg = sent.filter((m) => m.to === 'rg@x.fr');
      expect(rg).toHaveLength(1);
      expect(rg[0].subject).toMatch(/à contresigner/);
      expect(rg[0].text).toContain(`${APP}/remboursements/${id}`);
      // Le demandeur reste prévenu de son côté.
      expect(destinataires()).toEqual(['marie@x.fr', 'rg@x.fr']);
    });
  }
});

// --- Création : une seule règle ------------------------------------------

const CREER = {
  depot: async (who: Who) => {
    await createDepot(
      { groupId: 'g-test', userId: who.userId },
      {
        titre: 'Ticket',
        files: [{ filename: 't.pdf', content: Buffer.from('%PDF-1.4 x'), mime_type: 'application/pdf' }],
      },
    );
  },
  remboursement: async (who: Who, pour = { prenom: 'Marie', nom: 'Martin', email: 'marie@x.fr' }) => {
    await mcp(registerRemboursementTools, who).create_remboursement.handler({
      ...pour,
      lignes: [{ type: 'depense', date: '2026-11-02', nature: 'Achat', montant: '10' }],
      justificatifs: [PDF],
    });
  },
  abandon: async (who: Who, pour = { prenom: 'Marie', nom: 'Martin', email: 'marie@x.fr' }) => {
    await mcp(registerAbandonTools, who).create_abandon.handler({
      attestation: true,
      ...pour,
      montant: '20',
      date_depense: '2026-11-02',
      nature: 'Intendance',
    });
  },
};

describe('#73 — création : la même règle pour dépôts, remboursements et abandons', () => {
  for (const kind of ['depot', 'remboursement', 'abandon'] as const) {
    it(`${kind} créé par un membre : tous les trésoriers, pas le RG`, async () => {
      await CREER[kind](MARIE);
      expect(destinataires()).toEqual(['treso2@x.fr', 'treso@x.fr']);
    });

    it(`${kind} créé par un trésorier : les autres trésoriers`, async () => {
      await CREER[kind](TRESO);
      expect(destinataires()).toEqual(['treso2@x.fr']);
    });
  }

  for (const kind of ['remboursement', 'abandon'] as const) {
    it(`${kind} saisi par un admin pour quelqu'un sans compte : les autres trésoriers sont prévenus`, async () => {
      await CREER[kind](TRESO, { prenom: 'Paul', nom: 'Externe', email: 'paul@ailleurs.fr' });
      expect(destinataires()).toEqual(['treso2@x.fr']);
    });
  }
});
