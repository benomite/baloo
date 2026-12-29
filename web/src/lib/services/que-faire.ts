// « Que dois-je faire maintenant ? » (#74) : une seule réponse qui rassemble
// ce qui attend une action du trésorier, classé par urgence. Chaque item dit
// ce qui est attendu et quel tool MCP le règle. Lecture seule.
//
// Fonction à injection de `db` (testable in-memory). La table lazy-init
// `depots_justificatifs` doit exister : l'appelant fait `ensureDepotsSchema()`.
import type { DbWrapper } from '../db';
import { formatAmount } from '../format';
import { comptawebEcritureUrl } from '../comptaweb-url';
import { getSyncStatus } from './sync-cycle';
import { getCotisationsSaison } from './cotisations-ecart';
import { currentExercice } from './overview';

export const QUE_FAIRE_CATEGORIES = [
  'todo_en_retard',
  'sync_divergent',
  'remboursement_a_valider',
  'remboursement_a_payer',
  'sync_a_relancer',
  'cotisations_ecart',
  'ventilation_incomplete',
  'abandon_a_traiter',
  'depot_a_rattacher',
  'todo_echeance_proche',
  'brouillon_incomplet',
  'sans_justificatif',
] as const;
export type QueFaireCategorie = (typeof QUE_FAIRE_CATEGORIES)[number];

export type Urgence = 'haute' | 'moyenne' | 'basse';

// Ordre du tableau = ordre d'urgence. Dans une catégorie, le plus ancien
// (ou l'échéance la plus proche) passe en premier.
const CATEGORIES: Record<
  QueFaireCategorie,
  { urgence: Urgence; libelle: string; voirPlus: string }
> = {
  todo_en_retard: {
    urgence: 'haute',
    libelle: 'tâches en retard',
    voirPlus: 'list_todos',
  },
  sync_divergent: {
    urgence: 'haute',
    libelle: 'écritures divergentes avec Comptaweb',
    voirPlus: "list_ecritures(status='divergent')",
  },
  remboursement_a_valider: {
    urgence: 'haute',
    libelle: 'remboursements à valider',
    voirPlus: "list_remboursements(status='a_traiter')",
  },
  remboursement_a_payer: {
    urgence: 'haute',
    libelle: 'remboursements validés à payer',
    voirPlus: "list_remboursements(status='valide_tresorier') / list_remboursements(status='valide_rg')",
  },
  sync_a_relancer: {
    urgence: 'moyenne',
    libelle: 'synchronisation Comptaweb à relancer',
    voirPlus: 'sync_status',
  },
  cotisations_ecart: {
    urgence: 'moyenne',
    libelle: 'écart cotisations encaissées / prélevées',
    voirPlus: 'vue_ensemble (bloc cotisations)',
  },
  ventilation_incomplete: {
    urgence: 'moyenne',
    libelle: 'écritures Comptaweb à la ventilation incomplète (bloquant pour la clôture)',
    voirPlus: "que_faire(categorie='ventilation_incomplete')",
  },
  abandon_a_traiter: {
    urgence: 'moyenne',
    libelle: 'abandons de frais en attente',
    voirPlus: 'list_abandons',
  },
  depot_a_rattacher: {
    urgence: 'moyenne',
    libelle: 'dépôts de justificatifs à rattacher',
    voirPlus: 'inbox_list_orphan_justifs',
  },
  todo_echeance_proche: {
    urgence: 'moyenne',
    libelle: 'échéances dans les 14 jours',
    voirPlus: 'list_todos',
  },
  brouillon_incomplet: {
    urgence: 'basse',
    libelle: 'brouillons à compléter',
    voirPlus: "list_ecritures(status='draft')",
  },
  sans_justificatif: {
    urgence: 'basse',
    libelle: 'écritures sans justificatif',
    voirPlus: 'inbox_list_orphan_ecritures',
  },
};

export interface QueFaireItem {
  categorie: QueFaireCategorie;
  urgence: Urgence;
  ref: string | null;
  titre: string;
  date: string | null;
  montant: string | null;
  attendu: string;
  tool: string;
  /** Page de l'écriture dans Comptaweb, quand l'item se corrige là-bas. */
  lien?: string | null;
}

export interface QueFaireCompteur {
  categorie: QueFaireCategorie;
  urgence: Urgence;
  libelle: string;
  count: number;
  voir_plus: string;
}

export interface QueFaireResult {
  date: string;
  resume: string;
  total: number;
  compteurs: QueFaireCompteur[];
  items: QueFaireItem[];
  suite: string | null;
}

export interface QueFaireOptions {
  /** Date du jour (YYYY-MM-DD). */
  today: string;
  /** Horloge pour l'état de la sync (ms). */
  now?: () => number;
  categorie?: QueFaireCategorie;
  limit?: number;
  offset?: number;
}

export const QUE_FAIRE_DEFAULT_LIMIT = 10;
const ECHEANCE_JOURS = 14;

function addDays(day: string, n: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function item(
  categorie: QueFaireCategorie,
  fields: Omit<QueFaireItem, 'categorie' | 'urgence'>,
): QueFaireItem {
  return { categorie, urgence: CATEGORIES[categorie].urgence, ...fields };
}

async function collectTodos(db: DbWrapper, groupId: string, today: string): Promise<QueFaireItem[]> {
  const rows = await db
    .prepare(
      `SELECT id, title, due_date FROM todos
       WHERE group_id = ? AND status NOT IN ('fait', 'annule')
         AND due_date IS NOT NULL AND due_date <= ?
       ORDER BY due_date, created_at`,
    )
    .all<{ id: string; title: string; due_date: string }>(groupId, addDays(today, ECHEANCE_JOURS));
  return rows.map((t) =>
    t.due_date < today
      ? item('todo_en_retard', {
          ref: t.id,
          titre: t.title,
          date: t.due_date,
          montant: null,
          attendu: `Échéance dépassée (${t.due_date}) : la faire et la cocher, ou repousser l'échéance.`,
          tool: `complete_todo(id='${t.id}') ou update_todo(id='${t.id}', due_date=...)`,
        })
      : item('todo_echeance_proche', {
          ref: t.id,
          titre: t.title,
          date: t.due_date,
          montant: null,
          attendu: `Échéance le ${t.due_date} : la préparer.`,
          tool: `complete_todo(id='${t.id}') une fois faite`,
        }),
  );
}

async function collectSync(
  db: DbWrapper,
  groupId: string,
  now?: () => number,
): Promise<QueFaireItem[]> {
  const items: QueFaireItem[] = [];

  const divergents = await db
    .prepare(
      `SELECT id, description, date_ecriture, amount_cents FROM ecritures
       WHERE group_id = ? AND status = 'divergent'
       ORDER BY date_ecriture, id`,
    )
    .all<{ id: string; description: string; date_ecriture: string; amount_cents: number }>(groupId);
  for (const e of divergents) {
    items.push(
      item('sync_divergent', {
        ref: e.id,
        titre: e.description,
        date: e.date_ecriture,
        montant: formatAmount(e.amount_cents),
        attendu:
          "Baloo et Comptaweb ne disent plus la même chose : vérifier l'écriture dans Comptaweb (qui fait foi), puis resynchroniser.",
        tool: 'sync_run(force=true)',
      }),
    );
  }

  const pending = await db
    .prepare(
      `SELECT COUNT(*) as count FROM ecritures
       WHERE group_id = ? AND status IN ('pending_cw', 'pending_sync')`,
    )
    .get<{ count: number }>(groupId);
  const caissePending = await db
    .prepare(
      `SELECT COUNT(*) as count FROM mouvements_caisse
       WHERE group_id = ? AND archived_at IS NULL AND status = 'pending_sync'
         AND comptaweb_ecriture_id IS NULL`,
    )
    .get<{ count: number }>(groupId);
  const enAttente = (pending?.count ?? 0) + (caissePending?.count ?? 0);

  const status = await getSyncStatus(db, groupId, { now });
  const lastRun = status.last_run;
  const enErreur = lastRun?.status === 'failed';

  if (!status.is_running && (enAttente > 0 || enErreur || status.stale)) {
    const raisons: string[] = [];
    if (enAttente > 0) raisons.push(`${enAttente} envoi(s) à Comptaweb pas encore reconnu(s)`);
    if (enErreur) raisons.push(`dernier run en erreur${lastRun?.error_message ? ` (${lastRun.error_message})` : ''}`);
    else if (!lastRun) raisons.push('aucune synchronisation encore lancée');
    else if (status.stale) raisons.push(`dernière synchronisation le ${lastRun.started_at}`);
    items.push(
      item('sync_a_relancer', {
        ref: null,
        titre: 'Synchronisation Comptaweb',
        date: lastRun?.started_at ?? null,
        montant: null,
        attendu: `Relancer la synchronisation : ${raisons.join(' ; ')}.`,
        tool: 'sync_run',
      }),
    );
  }
  return items;
}

// #191 — écart cotisations encaissées / prélevées au-delà du seuil.
async function collectCotisations(db: DbWrapper, groupId: string, today: string): Promise<QueFaireItem[]> {
  const saison = currentExercice(new Date(`${today}T12:00:00`));
  const c = await getCotisationsSaison(db, groupId, saison);
  if (!c.alerte) return [];
  return [
    item('cotisations_ecart', {
      ref: saison,
      titre: `Cotisations ${saison} : encaissé ${c.encaisse}, prélevé ${c.preleve}`,
      date: null,
      montant: c.ecart,
      attendu: `Écart supérieur au seuil (${formatAmount(c.seuil_cents)}) : ${c.pistes.join(' ')}`,
      tool: 'vue_ensemble ; intranet_proposer_declarations ; rapprocher_prelevements_national',
    }),
  ];
}

async function collectRemboursements(db: DbWrapper, groupId: string): Promise<QueFaireItem[]> {
  const rows = await db
    .prepare(
      `SELECT id, demandeur, nature, status, created_at,
              CASE WHEN total_cents > 0 THEN total_cents ELSE amount_cents END as montant
       FROM remboursements
       WHERE group_id = ? AND status IN ('a_traiter', 'valide_tresorier', 'valide_rg')
       ORDER BY created_at, id`,
    )
    .all<{
      id: string;
      demandeur: string;
      nature: string | null;
      status: string;
      created_at: string;
      montant: number;
    }>(groupId);
  return rows.map((r) => {
    const titre = r.nature ? `${r.demandeur} — ${r.nature}` : r.demandeur;
    const base = { ref: r.id, titre, date: r.created_at.slice(0, 10), montant: formatAmount(r.montant) };
    if (r.status === 'a_traiter') {
      return item('remboursement_a_valider', {
        ...base,
        attendu: 'Vérifier la demande et ses pièces, puis valider ou refuser (motif).',
        tool: `transition_remboursement(id='${r.id}', target_status='valide_tresorier' | 'refuse')`,
      });
    }
    return item('remboursement_a_payer', {
      ...base,
      attendu:
        r.status === 'valide_tresorier'
          ? 'Validée par le trésorier : faire le virement (ou attendre la validation RG), puis le marquer effectué.'
          : 'Validée par le RG : faire le virement, puis le marquer effectué.',
      tool: `transition_remboursement(id='${r.id}', target_status='virement_effectue')`,
    });
  });
}

async function collectAbandons(db: DbWrapper, groupId: string): Promise<QueFaireItem[]> {
  const rows = await db
    .prepare(
      `SELECT id, donateur, nature, status, amount_cents, created_at FROM abandons_frais
       WHERE group_id = ? AND status IN ('a_traiter', 'valide')
       ORDER BY created_at, id`,
    )
    .all<{
      id: string;
      donateur: string;
      nature: string;
      status: string;
      amount_cents: number;
      created_at: string;
    }>(groupId);
  return rows.map((a) =>
    item('abandon_a_traiter', {
      ref: a.id,
      titre: `${a.donateur} — ${a.nature}`,
      date: a.created_at.slice(0, 10),
      montant: formatAmount(a.amount_cents),
      attendu:
        a.status === 'a_traiter'
          ? 'Vérifier la dépense abandonnée, puis valider ou refuser.'
          : 'Validé : envoyer au national pour le reçu fiscal.',
      tool:
        a.status === 'a_traiter'
          ? `transition_abandon(id='${a.id}', target_status='valide' | 'refuse')`
          : `transition_abandon(id='${a.id}', target_status='envoye_national')`,
    }),
  );
}

async function collectDepots(db: DbWrapper, groupId: string): Promise<QueFaireItem[]> {
  const rows = await db
    .prepare(
      `SELECT id, titre, amount_cents, date_estimee, created_at FROM depots_justificatifs
       WHERE group_id = ? AND statut = 'a_traiter'
       ORDER BY created_at, id`,
    )
    .all<{
      id: string;
      titre: string;
      amount_cents: number | null;
      date_estimee: string | null;
      created_at: string;
    }>(groupId);
  return rows.map((d) =>
    item('depot_a_rattacher', {
      ref: d.id,
      titre: d.titre,
      date: d.date_estimee ?? d.created_at.slice(0, 10),
      montant: d.amount_cents != null ? formatAmount(d.amount_cents) : null,
      attendu: "Justificatif déposé : le rattacher à l'écriture qu'il justifie.",
      tool: `inbox_suggest_matches puis inbox_link (dépôt ${d.id})`,
    }),
  );
}

// Une pièce compte si un justificatif non obsolète est attaché, ou si une
// demande de remboursement / un dépôt rattaché porte l'écriture.
const SANS_PIECE_SQL = `
  e.type = 'depense' AND e.justif_attendu = 1
  AND NOT EXISTS (SELECT 1 FROM justificatifs j
                  WHERE j.entity_type = 'ecriture' AND j.entity_id = e.id AND j.obsolete_at IS NULL)
  AND NOT EXISTS (SELECT 1 FROM remboursements r WHERE r.ecriture_id = e.id)
  AND NOT EXISTS (SELECT 1 FROM depots_justificatifs d WHERE d.ecriture_id = e.id AND d.statut = 'rattache')`;

async function collectEcritures(db: DbWrapper, groupId: string): Promise<QueFaireItem[]> {
  const rows = await db
    .prepare(
      `SELECT e.id, e.description, e.date_ecriture, e.amount_cents, e.type, e.status,
              e.category_id, e.unite_id, e.mode_transfert,
              CASE WHEN e.libelle_origine IS NOT NULL AND e.description = e.libelle_origine
                   THEN 1 ELSE 0 END as titre_brut,
              CASE WHEN ${SANS_PIECE_SQL} THEN 1 ELSE 0 END as sans_piece
       FROM ecritures e
       WHERE e.group_id = ? AND e.status NOT IN ('fusionne', 'supprimee_cw', 'agrege_remplace')
         AND (e.status = 'draft' OR (${SANS_PIECE_SQL}))
       ORDER BY e.date_ecriture, e.id`,
    )
    .all<{
      id: string;
      description: string;
      date_ecriture: string;
      amount_cents: number;
      type: string;
      status: string;
      category_id: string | null;
      unite_id: string | null;
      mode_transfert: string | null;
      titre_brut: number;
      sans_piece: number;
    }>(groupId);

  const items: QueFaireItem[] = [];
  for (const e of rows) {
    const base = {
      ref: e.id,
      titre: e.description,
      date: e.date_ecriture,
      montant: formatAmount(e.amount_cents),
    };
    if (e.status !== 'draft') {
      items.push(
        item('sans_justificatif', {
          ...base,
          attendu: 'Dépense sans justificatif : retrouver la pièce et la rattacher.',
          tool: `inbox_suggest_matches puis inbox_link (écriture ${e.id})`,
        }),
      );
      continue;
    }
    const manque: string[] = [];
    if (e.titre_brut) manque.push('titre (libellé bancaire brut)');
    if (e.type === 'transfert_interne') {
      if (!e.mode_transfert) manque.push('mode de transfert');
    } else {
      if (!e.category_id) manque.push('catégorie');
      if (!e.unite_id) manque.push('unité');
    }
    const champs = manque.length > 0;
    if (e.sans_piece) manque.push('justificatif');
    if (manque.length === 0) continue;
    const tools: string[] = [];
    if (champs) tools.push(`update_ecriture(id='${e.id}', ...)`);
    if (e.sans_piece) tools.push(`inbox_link (justificatif de ${e.id})`);
    items.push(
      item('brouillon_incomplet', {
        ...base,
        attendu: `Brouillon à compléter : ${manque.join(', ')}.`,
        tool: tools.join(' ; '),
      }),
    );
  }
  return items;
}

// Imputation des cotisations encaissées (#190) : proposée pour les
// prélèvements de l'échelon national, qui arrivent dans Comptaweb sans
// activité ni branche, pour que prélevé et encaissé se comparent.
export const IMPUTATION_COTISATIONS = {
  nature: 'Cotisations SGDF',
  activite: 'Fonctionnement',
  unite: 'Groupe',
} as const;

function estCotisationsSgdf(nom: string | null): boolean {
  if (!nom) return false;
  const n = nom.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  return n.includes('cotisation') && n.includes('sgdf');
}

// Écritures miroir (copie Comptaweb) dont une ventilation n'a pas de nature,
// d'activité ou d'unité : Comptaweb lève sur elles une alerte bloquante pour
// la clôture. Chaque ligne miroir est une ventilation (grain de la sync).
async function collectVentilationsIncompletes(
  db: DbWrapper,
  groupId: string,
): Promise<QueFaireItem[]> {
  const rows = await db
    .prepare(
      `SELECT e.id, e.description, e.date_ecriture, e.amount_cents, e.comptaweb_ecriture_id,
              e.category_id, e.activite_id, e.unite_id, c.name as category_name
       FROM ecritures e
       LEFT JOIN categories c ON c.id = e.category_id
       WHERE e.group_id = ? AND e.status = 'mirror'
         AND (e.category_id IS NULL OR e.activite_id IS NULL OR e.unite_id IS NULL)
       ORDER BY e.date_ecriture, e.id`,
    )
    .all<{
      id: string;
      description: string;
      date_ecriture: string;
      amount_cents: number;
      comptaweb_ecriture_id: number | null;
      category_id: string | null;
      activite_id: string | null;
      unite_id: string | null;
      category_name: string | null;
    }>(groupId);
  return rows.map((e) => {
    const manque: string[] = [];
    if (!e.category_id) manque.push('nature');
    if (!e.activite_id) manque.push('activité');
    if (!e.unite_id) manque.push('unité (branche)');
    const lien = e.comptaweb_ecriture_id != null ? comptawebEcritureUrl(e.comptaweb_ecriture_id) : null;
    const { nature, activite, unite } = IMPUTATION_COTISATIONS;
    const proposition = estCotisationsSgdf(e.category_name)
      ? ` Prélèvement de cotisations du national : imputer comme les cotisations encaissées, ${nature} / ${activite} / ${unite}.`
      : '';
    const ou = lien ? `dans Comptaweb (${lien})` : 'dans Comptaweb';
    return item('ventilation_incomplete', {
      ref: e.id,
      titre: e.description,
      date: e.date_ecriture,
      montant: formatAmount(e.amount_cents),
      attendu: `Ventilation incomplète, alerte bloquante pour la clôture : ${manque.join(', ')} manquante(s). La compléter ${ou}.${proposition}`,
      tool:
        e.comptaweb_ecriture_id != null
          ? `completer_ventilation_comptaweb(ecriture_cw_id=${e.comptaweb_ecriture_id}) (aperçu puis confirmation, resync compris), ou corriger dans Comptaweb puis resync_ecriture(ecriture_id='${e.id}')`
          : `corriger dans Comptaweb, puis sync_run(force=true)`,
      lien,
    });
  });
}

export async function getQueFaire(
  db: DbWrapper,
  groupId: string,
  opts: QueFaireOptions,
): Promise<QueFaireResult> {
  const groups = await Promise.all([
    collectTodos(db, groupId, opts.today),
    collectSync(db, groupId, opts.now),
    collectCotisations(db, groupId, opts.today),
    collectRemboursements(db, groupId),
    collectAbandons(db, groupId),
    collectDepots(db, groupId),
    collectEcritures(db, groupId),
    collectVentilationsIncompletes(db, groupId),
  ]);

  const rank = (c: QueFaireCategorie) => QUE_FAIRE_CATEGORIES.indexOf(c);
  // Tri stable : catégorie (urgence), puis ordre de collecte (le plus ancien
  // ou l'échéance la plus proche d'abord).
  const all = groups.flat().sort((a, b) => rank(a.categorie) - rank(b.categorie));

  const compteurs: QueFaireCompteur[] = QUE_FAIRE_CATEGORIES.map((categorie) => ({
    categorie,
    urgence: CATEGORIES[categorie].urgence,
    libelle: CATEGORIES[categorie].libelle,
    count: all.filter((i) => i.categorie === categorie).length,
    voir_plus: CATEGORIES[categorie].voirPlus,
  })).filter((c) => c.count > 0);

  const pool = opts.categorie ? all.filter((i) => i.categorie === opts.categorie) : all;
  const limit = opts.limit ?? QUE_FAIRE_DEFAULT_LIMIT;
  const offset = opts.offset ?? 0;
  const items = pool.slice(offset, offset + limit);
  const reste = pool.length - offset - items.length;

  let suite: string | null = null;
  if (reste > 0) {
    const cat = opts.categorie ? `categorie='${opts.categorie}', ` : '';
    suite = `${reste} autre(s) : que_faire(${cat}offset=${offset + items.length}), ou que_faire(categorie=...) pour une seule catégorie.`;
  }

  const resume =
    all.length === 0
      ? 'Rien en attente : tout est à jour.'
      : `${all.length} action(s) : ${compteurs.map((c) => `${c.count} ${c.libelle}`).join(', ')}.`;

  return { date: opts.today, resume, total: pool.length, compteurs, items, suite };
}
