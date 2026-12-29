// #74 — « que dois-je faire maintenant ? » : une réponse unique, classée par
// urgence, courte (compteurs + premiers items), chaque item avec l'attendu et
// le tool qui le règle.
import { describe, it, expect, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';
import { formatAmount } from '../../format';
import { getQueFaire, QUE_FAIRE_CATEGORIES } from '../que-faire';

const G = 'g1';
const TODAY = '2026-12-13';
const NOW = () => Date.parse('2026-12-13T10:00:00Z');

const SETUP_SQL = `
  CREATE TABLE todos (id TEXT PRIMARY KEY, group_id TEXT, title TEXT, status TEXT,
    due_date TEXT, created_at TEXT DEFAULT '2026-01-01');
  CREATE TABLE ecritures (id TEXT PRIMARY KEY, group_id TEXT, description TEXT,
    libelle_origine TEXT, date_ecriture TEXT, amount_cents INTEGER, type TEXT,
    status TEXT, category_id TEXT, unite_id TEXT, activite_id TEXT, mode_transfert TEXT,
    justif_attendu INTEGER DEFAULT 1, comptaweb_ecriture_id INTEGER);
  CREATE TABLE categories (id TEXT PRIMARY KEY, name TEXT);
  CREATE TABLE justificatifs (id TEXT PRIMARY KEY, entity_type TEXT, entity_id TEXT,
    obsolete_at TEXT);
  CREATE TABLE remboursements (id TEXT PRIMARY KEY, group_id TEXT, demandeur TEXT,
    nature TEXT, status TEXT, amount_cents INTEGER DEFAULT 0, total_cents INTEGER DEFAULT 0,
    ecriture_id TEXT, created_at TEXT);
  CREATE TABLE abandons_frais (id TEXT PRIMARY KEY, group_id TEXT, donateur TEXT,
    nature TEXT, status TEXT, amount_cents INTEGER, created_at TEXT);
  CREATE TABLE depots_justificatifs (id TEXT PRIMARY KEY, group_id TEXT, titre TEXT,
    amount_cents INTEGER, date_estimee TEXT, statut TEXT, ecriture_id TEXT, created_at TEXT);
  CREATE TABLE mouvements_caisse (id TEXT PRIMARY KEY, group_id TEXT, status TEXT,
    comptaweb_ecriture_id INTEGER, archived_at TEXT);
  CREATE TABLE sync_runs (id TEXT PRIMARY KEY, group_id TEXT, started_at TEXT,
    finished_at TEXT, status TEXT, error_message TEXT);
`;

let db: DbWrapper;

async function ecr(
  id: string,
  over: Partial<{
    description: string; libelle_origine: string | null; date: string; type: string;
    status: string; category_id: string | null; unite_id: string | null;
    mode_transfert: string | null; justif_attendu: number;
    activite_id: string | null; comptaweb_ecriture_id: number | null;
  }> = {},
) {
  await db
    .prepare(
      `INSERT INTO ecritures (id, group_id, description, libelle_origine, date_ecriture, amount_cents,
         type, status, category_id, unite_id, mode_transfert, justif_attendu, activite_id,
         comptaweb_ecriture_id)
       VALUES (?, ?, ?, ?, ?, 1000, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id, G, over.description ?? 'Courses', over.libelle_origine ?? null, over.date ?? '2026-11-01',
      over.type ?? 'depense', over.status ?? 'mirror',
      over.category_id === undefined ? 'cat' : over.category_id,
      over.unite_id === undefined ? 'u' : over.unite_id,
      over.mode_transfert ?? null, over.justif_attendu ?? 1,
      over.activite_id === undefined ? 'act' : over.activite_id,
      over.comptaweb_ecriture_id ?? null,
    );
}

async function justif(ecritureId: string) {
  await db
    .prepare("INSERT INTO justificatifs (id, entity_type, entity_id) VALUES (?, 'ecriture', ?)")
    .run(`j-${ecritureId}`, ecritureId);
}

async function syncOk() {
  await db
    .prepare("INSERT INTO sync_runs VALUES ('s1', ?, '2026-12-13T09:55:00Z', '2026-12-13T09:56:00Z', 'ok', NULL)")
    .run(G);
}

beforeEach(async () => {
  const client = createClient({ url: 'file::memory:' });
  await client.executeMultiple(SETUP_SQL);
  db = wrapClient(client);
});

describe('getQueFaire', () => {
  it('rien en attente → réponse vide et explicite', async () => {
    await syncOk();
    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.total).toBe(0);
    expect(r.items).toEqual([]);
    expect(r.compteurs).toEqual([]);
    expect(r.resume).toContain('Rien en attente');
    expect(r.suite).toBeNull();
  });

  it('brouillon : signale titre brut, catégorie, unité et justificatif manquants, avec update_ecriture', async () => {
    await syncOk();
    await ecr('d1', {
      status: 'draft', description: 'PAIEMENT C. PROC 123', libelle_origine: 'PAIEMENT C. PROC 123',
      category_id: null, unite_id: null,
    });
    // Brouillon complet (titre renommé, imputé, pièce) : rien à faire.
    await ecr('d2', { status: 'draft', libelle_origine: 'VIR 42', description: 'Cotisation' });
    await justif('d2');
    // Transfert interne : pas de catégorie ni d'unité exigées, seulement le mode.
    await ecr('d3', { status: 'draft', type: 'transfert_interne', category_id: null, unite_id: null, justif_attendu: 0 });

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    const byRef = Object.fromEntries(r.items.map((i) => [i.ref, i]));
    expect(byRef.d1.categorie).toBe('brouillon_incomplet');
    expect(byRef.d1.attendu).toContain('titre');
    expect(byRef.d1.attendu).toContain('catégorie');
    expect(byRef.d1.attendu).toContain('unité');
    expect(byRef.d1.attendu).toContain('justificatif');
    expect(byRef.d1.tool).toContain("update_ecriture(id='d1'");
    expect(byRef.d1.tool).toContain('inbox_link');
    expect(byRef.d2).toBeUndefined();
    expect(byRef.d3.attendu).toBe('Brouillon à compléter : mode de transfert.');
  });

  it("écriture sans justificatif : ni pièce, ni remboursement, ni dépôt rattaché ; l'obsolète ne compte pas", async () => {
    await syncOk();
    await ecr('e1');
    await ecr('e2'); await justif('e2');
    await ecr('e3');
    await db.prepare("INSERT INTO remboursements (id, group_id, demandeur, status, ecriture_id, created_at) VALUES ('r', ?, 'X', 'termine', 'e3', '2026-01-01')").run(G);
    await ecr('e4');
    await db.prepare("INSERT INTO depots_justificatifs (id, group_id, titre, statut, ecriture_id, created_at) VALUES ('dp', ?, 'T', 'rattache', 'e4', '2026-01-01')").run(G);
    await ecr('e5');
    await db.prepare("INSERT INTO justificatifs (id, entity_type, entity_id, obsolete_at) VALUES ('jo', 'ecriture', 'e5', '2026-02-01')").run();
    await ecr('e6', { type: 'recette', justif_attendu: 0 });
    await ecr('e7', { status: 'fusionne' });

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.items.filter((i) => i.categorie === 'sans_justificatif').map((i) => i.ref)).toEqual(['e1', 'e5']);
    expect(r.items[0].tool).toContain('inbox_link');
  });

  it('remboursements, abandons, dépôts : chaque statut dit quoi faire et par quel tool', async () => {
    await syncOk();
    await db.prepare(`INSERT INTO remboursements (id, group_id, demandeur, nature, status, total_cents, created_at) VALUES
      ('R1', ?, 'Alice', 'Courses camp', 'a_traiter', 4250, '2026-12-01T10:00:00Z'),
      ('R2', ?, 'Bob', NULL, 'valide_tresorier', 1000, '2026-11-01T10:00:00Z'),
      ('R3', ?, 'Chloé', NULL, 'termine', 1000, '2026-10-01T10:00:00Z')`).run(G, G, G);
    await db.prepare(`INSERT INTO abandons_frais (id, group_id, donateur, nature, status, amount_cents, created_at) VALUES
      ('A1', ?, 'Dan', 'Essence', 'a_traiter', 3000, '2026-12-02T00:00:00Z'),
      ('A2', ?, 'Eve', 'Train', 'valide', 3000, '2026-12-03T00:00:00Z'),
      ('A3', ?, 'Fred', 'Train', 'envoye_national', 3000, '2026-12-03T00:00:00Z')`).run(G, G, G);
    await db.prepare(`INSERT INTO depots_justificatifs (id, group_id, titre, amount_cents, statut, created_at) VALUES
      ('DEP1', ?, 'Ticket Leclerc', 1520, 'a_traiter', '2026-12-05T00:00:00Z'),
      ('DEP2', ?, 'Déjà fait', 100, 'rejete', '2026-12-05T00:00:00Z')`).run(G, G);

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW, limit: 100 });
    const byRef = Object.fromEntries(r.items.map((i) => [i.ref, i]));
    expect(byRef.R1).toMatchObject({ categorie: 'remboursement_a_valider', montant: formatAmount(4250), titre: 'Alice — Courses camp' });
    expect(byRef.R1.tool).toContain("transition_remboursement(id='R1'");
    expect(byRef.R2.categorie).toBe('remboursement_a_payer');
    expect(byRef.R2.tool).toContain("target_status='virement_effectue'");
    expect(byRef.R3).toBeUndefined();
    expect(byRef.A1.tool).toContain("target_status='valide' | 'refuse'");
    expect(byRef.A2.tool).toContain("target_status='envoye_national'");
    expect(byRef.A3).toBeUndefined();
    expect(byRef.DEP1).toMatchObject({ categorie: 'depot_a_rattacher', montant: formatAmount(1520) });
    expect(byRef.DEP1.tool).toContain('inbox_link');
    expect(byRef.DEP2).toBeUndefined();
    for (const i of r.items) {
      expect(i.attendu.length).toBeGreaterThan(0);
      expect(i.tool.length).toBeGreaterThan(0);
    }
  });

  it('sync : divergentes listées une à une, envois non reconnus et run en erreur → sync_run', async () => {
    await db.prepare("INSERT INTO sync_runs VALUES ('s1', ?, '2026-12-12T09:00:00Z', '2026-12-12T09:01:00Z', 'failed', 'CW indisponible')").run(G);
    await ecr('dv', { status: 'divergent' });
    await justif('dv');
    await ecr('ps', { status: 'pending_sync' });
    await justif('ps');
    await db.prepare("INSERT INTO mouvements_caisse VALUES ('m1', ?, 'pending_sync', NULL, NULL)").run(G);

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    const dv = r.items.find((i) => i.ref === 'dv')!;
    expect(dv.categorie).toBe('sync_divergent');
    expect(dv.tool).toContain('sync_run');
    const relance = r.items.find((i) => i.categorie === 'sync_a_relancer')!;
    expect(relance.attendu).toContain('2 envoi(s)');
    expect(relance.attendu).toContain('CW indisponible');
    expect(relance.tool).toBe('sync_run');
  });

  it("sync récente, rien en attente → pas d'item sync ; jamais lancée → à lancer", async () => {
    await syncOk();
    let r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.items.some((i) => i.categorie === 'sync_a_relancer')).toBe(false);

    const client = createClient({ url: 'file::memory:' });
    await client.executeMultiple(SETUP_SQL);
    db = wrapClient(client);
    r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.items.find((i) => i.categorie === 'sync_a_relancer')?.attendu).toContain('aucune synchronisation');
  });

  it('todos : en retard et échéance à 14 jours ; ni lointaines, ni sans date, ni faites', async () => {
    await syncOk();
    await db.prepare(`INSERT INTO todos (id, group_id, title, status, due_date) VALUES
      ('T1', ?, 'Reçus fiscaux', 'en_cours', '2026-12-01'),
      ('T2', ?, 'Budget camp', 'bientot', '2026-12-20'),
      ('T3', ?, 'AG', 'en_cours', '2027-03-01'),
      ('T4', ?, 'Sans date', 'en_cours', NULL),
      ('T5', ?, 'Faite', 'fait', '2026-11-01'),
      ('T6', ?, 'Aujourd hui', 'en_cours', '2026-12-13')`).run(G, G, G, G, G, G);

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.items.map((i) => [i.ref, i.categorie])).toEqual([
      ['T1', 'todo_en_retard'],
      ['T6', 'todo_echeance_proche'],
      ['T2', 'todo_echeance_proche'],
    ]);
    expect(r.items[0].tool).toContain("complete_todo(id='T1')");
  });

  it("ordre d'urgence : tâche en retard, divergente, remboursement… puis brouillons et pièces", async () => {
    await syncOk();
    await ecr('sj', { date: '2020-01-01' });
    await ecr('br', { status: 'draft', category_id: null, date: '2020-01-01' }); await justif('br');
    await db.prepare("INSERT INTO todos (id, group_id, title, status, due_date) VALUES ('T', ?, 'x', 'en_cours', '2026-12-20')").run(G);
    await db.prepare("INSERT INTO depots_justificatifs (id, group_id, titre, statut, created_at) VALUES ('D', ?, 't', 'a_traiter', '2026-01-01')").run(G);
    await db.prepare("INSERT INTO abandons_frais (id, group_id, donateur, nature, status, amount_cents, created_at) VALUES ('A', ?, 'd', 'n', 'a_traiter', 1, '2026-01-01')").run(G);
    await db.prepare("INSERT INTO remboursements (id, group_id, demandeur, status, created_at) VALUES ('R', ?, 'd', 'a_traiter', '2026-01-01')").run(G);
    await ecr('dv', { status: 'divergent' }); await justif('dv');
    await db.prepare("INSERT INTO todos (id, group_id, title, status, due_date) VALUES ('TR', ?, 'x', 'en_cours', '2026-12-01')").run(G);

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.items.map((i) => i.ref)).toEqual(['TR', 'dv', 'R', 'A', 'D', 'T', 'br', 'sj']);
    expect(r.items.map((i) => i.urgence)).toEqual(['haute', 'haute', 'haute', 'moyenne', 'moyenne', 'moyenne', 'basse', 'basse']);
    expect(QUE_FAIRE_CATEGORIES[0]).toBe('todo_en_retard');
  });

  it('réponse courte : compteurs complets, 10 items par défaut, et le moyen de voir la suite', async () => {
    await syncOk();
    for (let n = 0; n < 25; n++) await ecr(`e${String(n).padStart(2, '0')}`);
    await db.prepare("INSERT INTO remboursements (id, group_id, demandeur, status, created_at) VALUES ('R', ?, 'd', 'a_traiter', '2026-01-01')").run(G);

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.items).toHaveLength(10);
    expect(r.items[0].ref).toBe('R');
    expect(r.total).toBe(26);
    expect(r.compteurs).toEqual([
      expect.objectContaining({ categorie: 'remboursement_a_valider', count: 1 }),
      expect.objectContaining({ categorie: 'sans_justificatif', count: 25, voir_plus: 'inbox_list_orphan_ecritures' }),
    ]);
    expect(r.resume).toBe('26 action(s) : 1 remboursements à valider, 25 écritures sans justificatif.');
    expect(r.suite).toContain('16 autre(s)');
    expect(r.suite).toContain('offset=10');

    const p2 = await getQueFaire(db, G, { today: TODAY, now: NOW, categorie: 'sans_justificatif', offset: 20 });
    expect(p2.total).toBe(25);
    expect(p2.items.map((i) => i.ref)).toEqual(['e20', 'e21', 'e22', 'e23', 'e24']);
    expect(p2.suite).toBeNull();
    expect(p2.compteurs).toHaveLength(2);
  });

  it('#190 ventilation incomplète : miroir sans activité / sans unité / sans nature listé avec le lien Comptaweb ; complet non listé', async () => {
    await syncOk();
    const piece = { justif_attendu: 0 };
    await ecr('m-act', { ...piece, activite_id: null, comptaweb_ecriture_id: 501 });
    await ecr('m-uni', { ...piece, unite_id: null, comptaweb_ecriture_id: 502 });
    await ecr('m-nat', { ...piece, category_id: null, comptaweb_ecriture_id: 503 });
    await ecr('m-ok', { ...piece, comptaweb_ecriture_id: 504 });
    // Hors miroir : un brouillon incomplet relève de brouillon_incomplet, pas d'ici.
    await ecr('d-act', { ...piece, status: 'draft', activite_id: null });
    await ecr('s-act', { ...piece, status: 'supprimee_cw', activite_id: null });

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW, categorie: 'ventilation_incomplete' });
    expect(r.items.map((i) => i.ref)).toEqual(['m-act', 'm-nat', 'm-uni']);
    const byRef = Object.fromEntries(r.items.map((i) => [i.ref, i]));
    expect(byRef['m-act'].attendu).toContain('activité');
    expect(byRef['m-act'].attendu).not.toContain('nature,');
    expect(byRef['m-uni'].attendu).toContain('unité');
    expect(byRef['m-nat'].attendu).toContain(': nature manquante');
    expect(byRef['m-act'].attendu).toContain('bloquante pour la clôture');
    expect(byRef['m-act'].lien).toBe('https://comptaweb.sgdf.fr/recettedepense/501/afficher');
    expect(byRef['m-act'].tool).toContain("resync_ecriture(ecriture_id='m-act')");
    expect(byRef['m-act'].tool).toContain('completer_ventilation_comptaweb(ecriture_cw_id=501)');
    expect(byRef['m-act'].urgence).toBe('moyenne');
    expect(r.compteurs.find((c) => c.categorie === 'ventilation_incomplete')?.count).toBe(3);
  });

  it('#190 prélèvement du national (Cotisations SGDF) sans activité ni branche : propose Cotisations SGDF / Fonctionnement / Groupe', async () => {
    await syncOk();
    await db.prepare("INSERT INTO categories (id, name) VALUES ('cat-cotis', 'Cotisations SGDF'), ('cat-camp', 'Alimentation')").run();
    await ecr('prel', { justif_attendu: 0, category_id: 'cat-cotis', activite_id: null, unite_id: null, comptaweb_ecriture_id: 900 });
    await ecr('autre', { justif_attendu: 0, category_id: 'cat-camp', activite_id: null, comptaweb_ecriture_id: 901 });

    const r = await getQueFaire(db, G, { today: TODAY, now: NOW, categorie: 'ventilation_incomplete' });
    const byRef = Object.fromEntries(r.items.map((i) => [i.ref, i]));
    expect(byRef.prel.attendu).toContain('activité, unité (branche) manquante(s)');
    expect(byRef.prel.attendu).toContain('Cotisations SGDF / Fonctionnement / Groupe');
    expect(byRef.autre.attendu).not.toContain('Fonctionnement');
  });

  it("n'expose rien d'un autre groupe", async () => {
    await syncOk();
    await db.prepare("INSERT INTO remboursements (id, group_id, demandeur, status, created_at) VALUES ('R', 'autre', 'd', 'a_traiter', '2026-01-01')").run();
    await db.prepare("INSERT INTO todos (id, group_id, title, status, due_date) VALUES ('T', 'autre', 'x', 'en_cours', '2026-12-01')").run();
    await db.prepare("INSERT INTO ecritures (id, group_id, description, date_ecriture, amount_cents, type, status, justif_attendu) VALUES ('M', 'autre', 'x', '2026-01-01', 1, 'recette', 'mirror', 0)").run();
    const r = await getQueFaire(db, G, { today: TODAY, now: NOW });
    expect(r.total).toBe(0);
  });
});
