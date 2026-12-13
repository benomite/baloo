import { getDb } from '../db';
import { randomUUID } from 'node:crypto';
import { nextId, currentTimestamp } from '../ids';
import { nullIfEmpty } from '../utils/form';
import { uniteScopeSql } from '../scope';

// Workflow d'un abandon de frais :
//   a_traiter (soumis par le donateur)
//     → valide (validé par le trésorier / RG)
//        → envoye_national (envoyé à donateurs@sgdf.fr avec le PDF
//          signé en PJ — l'admin déclare manuellement quand c'est fait)
//   a_traiter | valide → refuse (avec motif_refus)
//
// Le flag `cerfa_emis` est séparé du status car le retour CERFA arrive
// en async depuis le national, parfois plusieurs semaines après l'envoi.
// Une fois `envoye_national`, le status reste figé et seul `cerfa_emis`
// passe à 1 quand on reçoit confirmation.
export type AbandonStatus = 'a_traiter' | 'valide' | 'envoye_national' | 'refuse';

export const ABANDON_STATUS_LABELS: Record<AbandonStatus, string> = {
  a_traiter: 'À traiter',
  valide: 'Validé',
  envoye_national: 'Envoyé au national',
  refuse: 'Refusé',
};

export interface AbandonContext {
  groupId: string;
  scopeUniteIds?: string[];
  submittedByUserId?: string | null;
}

export interface Abandon {
  id: string;
  group_id: string;
  donateur: string;
  prenom: string | null;
  nom: string | null;
  email: string | null;
  amount_cents: number;
  date_depense: string;
  nature: string;
  unite_id: string | null;
  annee_fiscale: string;
  status: AbandonStatus;
  motif_refus: string | null;
  sent_to_national_at: string | null;
  cerfa_emis: number;
  cerfa_emis_at: string | null;
  notes: string | null;
  submitted_by_user_id: string | null;
  created_at: string;
  updated_at: string;
  unite_code?: string | null;
}

export interface ListAbandonsOptions {
  annee_fiscale?: string;
  donateur?: string;
  status?: AbandonStatus | AbandonStatus[];
  limit?: number;
}

export async function listAbandons(
  { groupId, scopeUniteIds, submittedByUserId }: AbandonContext,
  options: ListAbandonsOptions = {},
): Promise<Abandon[]> {
  const conditions: string[] = ['a.group_id = ?'];
  const values: unknown[] = [groupId];

  const scope = uniteScopeSql(scopeUniteIds ?? [], 'a.unite_id');
  if (scope.sql) {
    conditions.push(scope.sql);
    values.push(...scope.params);
  }
  if (submittedByUserId) {
    conditions.push('a.submitted_by_user_id = ?');
    values.push(submittedByUserId);
  }
  if (options.annee_fiscale) {
    conditions.push('a.annee_fiscale = ?');
    values.push(options.annee_fiscale);
  }
  if (options.donateur) {
    conditions.push('a.donateur LIKE ?');
    values.push(`%${options.donateur}%`);
  }
  if (options.status) {
    const statuses = Array.isArray(options.status) ? options.status : [options.status];
    if (statuses.length > 0) {
      conditions.push(`a.status IN (${statuses.map(() => '?').join(', ')})`);
      values.push(...statuses);
    }
  }

  return await getDb()
    .prepare(
      `SELECT a.*, u.code as unite_code
       FROM abandons_frais a
       LEFT JOIN unites u ON u.id = a.unite_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY a.created_at DESC LIMIT ?`,
    )
    .all<Abandon>(...values, options.limit ?? 50);
}

export async function getAbandon(
  { groupId }: AbandonContext,
  id: string,
): Promise<Abandon | null> {
  return (
    (await getDb()
      .prepare(
        `SELECT a.*, u.code as unite_code
         FROM abandons_frais a
         LEFT JOIN unites u ON u.id = a.unite_id
         WHERE a.id = ? AND a.group_id = ?`,
      )
      .get<Abandon>(id, groupId)) ?? null
  );
}

export interface CreateAbandonInput {
  donateur: string;
  prenom?: string | null;
  nom?: string | null;
  email?: string | null;
  amount_cents: number;
  date_depense: string;
  nature: string;
  unite_id?: string | null;
  annee_fiscale: string;
  notes?: string | null;
  submitted_by_user_id?: string | null;
}

export async function createAbandon(
  { groupId }: AbandonContext,
  input: CreateAbandonInput,
): Promise<Abandon> {
  const db = getDb();
  const id = await nextId('ABF');
  const now = currentTimestamp();

  await db
    .prepare(
      `INSERT INTO abandons_frais (
         id, group_id, donateur, prenom, nom, email, amount_cents,
         date_depense, nature, unite_id, annee_fiscale, status, notes,
         submitted_by_user_id, created_at, updated_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'a_traiter', ?, ?, ?, ?)`,
    )
    .run(
      id,
      groupId,
      input.donateur,
      nullIfEmpty(input.prenom),
      nullIfEmpty(input.nom),
      nullIfEmpty(input.email),
      input.amount_cents,
      input.date_depense,
      input.nature,
      nullIfEmpty(input.unite_id),
      input.annee_fiscale,
      nullIfEmpty(input.notes),
      nullIfEmpty(input.submitted_by_user_id),
      now,
      now,
    );

  return (await db.prepare('SELECT * FROM abandons_frais WHERE id = ?').get<Abandon>(id))!;
}

// Une demande reste modifiable (champs, pièces) tant qu'elle est `a_traiter`,
// ou `refuse` (#145 : le demandeur corrige et renvoie). Après validation, la
// feuille part au national et doit rester figée.
export function canEditAbandon(
  status: AbandonStatus,
  who: { isAdmin: boolean; isOwner: boolean },
): boolean {
  return (status === 'a_traiter' || status === 'refuse') && (who.isAdmin || who.isOwner);
}

export type AbandonHistoriqueEvenement = 'refuse' | 'resoumis' | 'reouvert';

export interface AbandonHistoriqueEntry {
  id: string;
  abandon_id: string;
  evenement: AbandonHistoriqueEvenement;
  motif: string | null;
  acteur_user_id: string | null;
  created_at: string;
}

// Historique d'un abandon (#145) : un refus et son motif y restent même
// quand l'abandon est resoumis ou rouvert.
export async function recordAbandonEvent(
  abandonId: string,
  evenement: AbandonHistoriqueEvenement,
  opts: { motif?: string | null; acteurUserId?: string | null } = {},
): Promise<void> {
  await getDb()
    .prepare(
      `INSERT INTO abandons_historique (id, abandon_id, evenement, motif, acteur_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `ABH-${randomUUID()}`,
      abandonId,
      evenement,
      nullIfEmpty(opts.motif),
      nullIfEmpty(opts.acteurUserId),
      currentTimestamp(),
    );
}

export async function listAbandonHistorique(abandonId: string): Promise<AbandonHistoriqueEntry[]> {
  return await getDb()
    .prepare(
      'SELECT * FROM abandons_historique WHERE abandon_id = ? ORDER BY created_at ASC, rowid ASC',
    )
    .all<AbandonHistoriqueEntry>(abandonId);
}

export interface EditAbandonInput {
  donateur: string;
  prenom: string | null;
  nom: string | null;
  email: string | null;
  amount_cents: number;
  date_depense: string;
  nature: string;
  unite_id: string | null;
  annee_fiscale: string;
  notes: string | null;
}

// Édition des champs métier d'une demande. Le garde-fou de statut est dans
// la requête : une demande validée entre-temps n'est pas touchée (null).
// Une demande refusée repasse `a_traiter` (le motif reste dans l'historique).
export async function editAbandon(
  { groupId }: AbandonContext,
  id: string,
  input: EditAbandonInput,
): Promise<Abandon | null> {
  const result = await getDb()
    .prepare(
      `UPDATE abandons_frais
       SET donateur = ?, prenom = ?, nom = ?, email = ?, amount_cents = ?,
           date_depense = ?, nature = ?, unite_id = ?, annee_fiscale = ?,
           notes = ?, status = 'a_traiter', motif_refus = NULL, updated_at = ?
       WHERE id = ? AND group_id = ? AND status IN ('a_traiter', 'refuse')`,
    )
    .run(
      input.donateur,
      nullIfEmpty(input.prenom),
      nullIfEmpty(input.nom),
      nullIfEmpty(input.email),
      input.amount_cents,
      input.date_depense,
      input.nature,
      nullIfEmpty(input.unite_id),
      input.annee_fiscale,
      nullIfEmpty(input.notes),
      currentTimestamp(),
      id,
      groupId,
    );
  if (result.changes === 0) return null;
  return getAbandon({ groupId }, id);
}

export interface UpdateAbandonInput {
  status?: AbandonStatus;
  motif_refus?: string | null;
  sent_to_national_at?: string | null;
  cerfa_emis?: boolean;
  cerfa_emis_at?: string | null;
  notes?: string | null;
}

export async function updateAbandon(
  { groupId }: AbandonContext,
  id: string,
  patch: UpdateAbandonInput,
): Promise<Abandon | null> {
  const sets: string[] = [];
  const values: unknown[] = [];

  if (patch.status !== undefined) {
    sets.push('status = ?');
    values.push(patch.status);
  }
  if (patch.motif_refus !== undefined) {
    sets.push('motif_refus = ?');
    values.push(patch.motif_refus);
  }
  if (patch.sent_to_national_at !== undefined) {
    sets.push('sent_to_national_at = ?');
    values.push(patch.sent_to_national_at);
  }
  if (patch.cerfa_emis !== undefined) {
    sets.push('cerfa_emis = ?');
    values.push(patch.cerfa_emis ? 1 : 0);
  }
  if (patch.cerfa_emis_at !== undefined) {
    sets.push('cerfa_emis_at = ?');
    values.push(patch.cerfa_emis_at);
  }
  if (patch.notes !== undefined) {
    sets.push('notes = ?');
    values.push(patch.notes);
  }

  if (sets.length === 0) {
    return (
      (await getDb()
        .prepare('SELECT * FROM abandons_frais WHERE id = ? AND group_id = ?')
        .get<Abandon>(id, groupId)) ?? null
    );
  }

  sets.push('updated_at = ?');
  values.push(currentTimestamp());
  values.push(id, groupId);

  const result = await getDb()
    .prepare(`UPDATE abandons_frais SET ${sets.join(', ')} WHERE id = ? AND group_id = ?`)
    .run(...values);
  if (result.changes === 0) return null;

  return (await getDb().prepare('SELECT * FROM abandons_frais WHERE id = ?').get<Abandon>(id))!;
}

// Validation des transitions de status. Un refus peut être rouvert (trésorier
// / RG) ou resoumis par son demandeur (#145).
const ALLOWED_TRANSITIONS: Record<AbandonStatus, AbandonStatus[]> = {
  a_traiter: ['valide', 'refuse'],
  valide: ['envoye_national', 'refuse'],
  envoye_national: [],
  refuse: ['a_traiter'],
};

export function isAllowedAbandonTransition(
  from: AbandonStatus,
  to: AbandonStatus,
): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) ?? false;
}
