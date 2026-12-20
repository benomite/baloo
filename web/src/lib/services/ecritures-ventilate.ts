// Éclatement / collapse d'un draft en N ventilations groupées. La ligne
// « tête » (headId) est mise à jour (jamais recréée) → justifs, notes,
// liens et identité bancaire préservés. Cf. spec 2026-07-13.

import { randomUUID } from 'node:crypto';
import { getDb, type DbWrapper } from '../db';
import { nextIdOn, currentTimestamp } from '../ids';
import { deleteDraftEcriture, type EcritureContext } from './ecritures';
import type { VentilationInput } from './ecritures-create';
import { uniteScopeSql } from '../scope';

export type VentilateReason =
  | 'not_found' | 'not_draft' | 'in_cw' | 'sum_mismatch' | 'incomplete' | 'child_has_attachments'
  | 'member_not_draft';

// Messages métier d'un refus de ventilation. Partagés par la route API
// (`/api/ecritures/[id]/ventilations`) et le tool MCP `ventiler_ecriture`
// pour que l'app et l'agent donnent au trésorier la MÊME explication
// (parité MCP ↔ app, ADR-038).
export const VENTILATE_MESSAGES: Record<VentilateReason, string> = {
  not_found: 'Écriture introuvable.',
  not_draft: 'Seul un brouillon peut être ventilé.',
  in_cw: 'Écriture déjà dans Comptaweb — non ventilable.',
  sum_mismatch: 'La somme des détails doit être égale au total.',
  incomplete: 'Chaque détail doit avoir un montant non nul.',
  child_has_attachments: "Une ligne à retirer porte une pièce jointe — détachez-la d'abord.",
  member_not_draft:
    "Une ligne du groupe n'est pas un brouillon (écriture validée ou remplacée) : sortez-la d'abord du groupe " +
    '(outil MCP sortir_du_groupe_ventilation), puis refaites la ventilation.',
};

export interface VentilateDraftResult {
  ok: boolean;
  reason?: VentilateReason;
  ventilation_group_id?: string | null;
  ids?: string[];
}

interface HeadRow {
  id: string; group_id: string; date_ecriture: string; description: string;
  amount_cents: number; type: 'depense' | 'recette'; mode_paiement_id: string | null;
  numero_piece: string | null; carte_id: string | null; justif_attendu: number;
  notes: string | null; ligne_bancaire_id: number | null; ligne_bancaire_sous_index: number | null;
  libelle_origine: string | null; ventilation_group_id: string | null;
  comptaweb_ecriture_id: number | null; status: string;
}

class VentilateError extends Error {
  constructor(public reason: VentilateReason) { super(reason); }
}

export async function ventilateDraft(
  ctx: EcritureContext,
  headId: string,
  ventilations: VentilationInput[],
  db: DbWrapper = getDb(),
): Promise<VentilateDraftResult> {
  // Scope multi-unités : un chef ne peut agir que sur les écritures de SES
  // unités. Si la tête est hors scope, le SELECT ne renvoie rien → not_found
  // (cohérent avec `deleteDraftEcriture` / `getEcriture`).
  const headConditions = ['id = ?', 'group_id = ?'];
  const headValues: unknown[] = [headId, ctx.groupId];
  const headScope = uniteScopeSql(ctx.scopeUniteIds ?? [], 'unite_id');
  if (headScope.sql) { headConditions.push(headScope.sql); headValues.push(...headScope.params); }
  const head = await db.prepare(
    `SELECT id, group_id, date_ecriture, description, amount_cents, type, mode_paiement_id,
            numero_piece, carte_id, justif_attendu, notes, ligne_bancaire_id,
            ligne_bancaire_sous_index, libelle_origine, ventilation_group_id,
            comptaweb_ecriture_id, status
       FROM ecritures WHERE ${headConditions.join(' AND ')}`,
  ).get<HeadRow>(...headValues);
  if (!head) return { ok: false, reason: 'not_found' };
  if (head.status !== 'draft') return { ok: false, reason: 'not_draft' };
  if (head.comptaweb_ecriture_id !== null) return { ok: false, reason: 'in_cw' };

  // Membres actuels du groupe (dont la tête).
  const members = head.ventilation_group_id
    ? await db.prepare(
        `SELECT id, amount_cents FROM ecritures WHERE group_id = ? AND ventilation_group_id = ?`,
      ).all<{ id: string; amount_cents: number }>(ctx.groupId, head.ventilation_group_id)
    : [{ id: head.id, amount_cents: head.amount_cents }];
  const total = members.reduce((s, m) => s + m.amount_cents, 0);

  // Validations métier (avant toute mutation).
  const sum = ventilations.reduce((s, v) => s + v.amount_cents, 0);
  if (sum !== total) return { ok: false, reason: 'sum_mismatch' };
  // Un draft est incomplet par nature : seule contrainte, un montant non nul.
  // La complétude catégorie/unité/activité est exigée côté UI (panneau manuel,
  // `canSaveVentilation`) et à la validation vers Comptaweb, pas ici.
  const incomplete = ventilations.some((v) => v.amount_cents === 0);
  if (incomplete) return { ok: false, reason: 'incomplete' };

  const now = currentTimestamp();
  const newVg = ventilations.length >= 2 ? (head.ventilation_group_id ?? `vg_${randomUUID()}`) : null;
  const ids: string[] = [];

  try {
    await db.transaction(async (txDb) => {
      // 1. Supprimer les membres autres que la tête (garde-fou pièces).
      for (const m of members) {
        if (m.id === head.id) continue;
        const del = await deleteDraftEcriture(ctx, m.id, txDb);
        if (!del.ok) {
          const mapped: VentilateReason =
            del.reason === 'has_attachments' ? 'child_has_attachments'
            : del.reason === 'not_found' ? 'not_found'
            : 'member_not_draft';
          throw new VentilateError(mapped);
        }
      }
      // 2. Mettre à jour la tête avec la 1ʳᵉ ventilation + le vg.
      const v0 = ventilations[0];
      await txDb.prepare(
        `UPDATE ecritures
            SET amount_cents = ?, category_id = ?, unite_id = ?, activite_id = ?,
                ventilation_group_id = ?, updated_at = ?
          WHERE id = ? AND group_id = ?`,
      ).run(v0.amount_cents, v0.category_id ?? null, v0.unite_id ?? null, v0.activite_id ?? null, newVg, now, head.id, ctx.groupId);
      ids.push(head.id);
      // 3. Insérer les ventilations 2..N (copie des champs d'en-tête de la tête).
      for (const v of ventilations.slice(1)) {
        const id = await nextIdOn(txDb, 'ECR');
        await txDb.prepare(
          `INSERT INTO ecritures (
             id, group_id, date_ecriture, description, amount_cents, type, unite_id,
             category_id, mode_paiement_id, activite_id, numero_piece, carte_id,
             justif_attendu, notes, ligne_bancaire_id, ligne_bancaire_sous_index,
             libelle_origine, ventilation_group_id, status, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?)`,
        ).run(
          id, ctx.groupId, head.date_ecriture, head.description, v.amount_cents, head.type,
          v.unite_id ?? null, v.category_id ?? null, head.mode_paiement_id, v.activite_id ?? null,
          head.numero_piece, head.carte_id, head.justif_attendu, head.notes,
          head.ligne_bancaire_id, head.ligne_bancaire_sous_index, head.libelle_origine, newVg, now, now,
        );
        ids.push(id);
      }
    });
  } catch (err) {
    if (err instanceof VentilateError) return { ok: false, reason: err.reason };
    throw err;
  }

  return { ok: true, ventilation_group_id: newVg, ids };
}

// ─── Sortir une ligne d'un groupe de ventilation (#192) ─────────────────────
//
// Une écriture qui n'est PLUS un brouillon (miroir Comptaweb, agrégat remplacé,
// supprimée…) n'a pas sa place dans le groupe de ventilation d'un brouillon :
// le groupe ne peut plus être refait (`ventilateDraft` refuse de retirer une
// ligne qui n'est pas un brouillon) ni envoyé proprement. Cas réel : la sync
// avait promu une ligne d'un brouillon d'adhésion en miroir d'une écriture du
// national. Ce chemin la détache du groupe, et de la ligne bancaire qu'elle
// partageait avec lui — elle ne la représente pas. Rien n'est supprimé.

export type SortirGroupeReason = 'not_found' | 'not_in_group' | 'is_draft' | 'group_in_cw';

export const SORTIR_GROUPE_MESSAGES: Record<SortirGroupeReason, string> = {
  not_found: 'Écriture introuvable.',
  not_in_group: "Cette écriture n'appartient à aucun groupe de ventilation.",
  is_draft:
    "Cette ligne est un brouillon du découpage : pour la retirer ou changer les montants, refaites la ventilation (ventiler_ecriture).",
  group_in_cw:
    "Aucun brouillon dans ce groupe : c'est une ventilation déjà dans Comptaweb, elle se corrige dans Comptaweb.",
};

export interface SortirGroupeResult {
  ok: boolean;
  reason?: SortirGroupeReason;
  /** Groupe quitté. */
  ventilation_group_id?: string;
  /** Lignes restées dans le groupe (vide si le groupe a été dissous). */
  restants?: string[];
  /** Somme des lignes restantes, à comparer au montant de la ligne bancaire. */
  total_restant_cents?: number;
  /** Ligne bancaire dont l'écriture a été détachée (null si elle n'en portait pas). */
  ligne_bancaire_detachee?: number | null;
}

export async function sortirDuGroupeVentilation(
  ctx: EcritureContext,
  ecritureId: string,
  db: DbWrapper = getDb(),
): Promise<SortirGroupeResult> {
  const conditions = ['id = ?', 'group_id = ?'];
  const values: unknown[] = [ecritureId, ctx.groupId];
  const scope = uniteScopeSql(ctx.scopeUniteIds ?? [], 'unite_id');
  if (scope.sql) { conditions.push(scope.sql); values.push(...scope.params); }
  const ligne = await db.prepare(
    `SELECT id, status, comptaweb_ecriture_id, ventilation_group_id, ligne_bancaire_id
       FROM ecritures WHERE ${conditions.join(' AND ')}`,
  ).get<{
    id: string; status: string; comptaweb_ecriture_id: number | null;
    ventilation_group_id: string | null; ligne_bancaire_id: number | null;
  }>(...values);
  if (!ligne) return { ok: false, reason: 'not_found' };
  const vg = ligne.ventilation_group_id;
  if (!vg) return { ok: false, reason: 'not_in_group' };
  if (ligne.status === 'draft' && ligne.comptaweb_ecriture_id === null) return { ok: false, reason: 'is_draft' };

  const autres = await db.prepare(
    `SELECT id, status, comptaweb_ecriture_id, amount_cents FROM ecritures
      WHERE group_id = ? AND ventilation_group_id = ? AND id <> ? ORDER BY id`,
  ).all<{ id: string; status: string; comptaweb_ecriture_id: number | null; amount_cents: number }>(
    ctx.groupId, vg, ligne.id,
  );
  const brouillons = autres.filter((a) => a.status === 'draft' && a.comptaweb_ecriture_id === null);
  if (brouillons.length === 0) return { ok: false, reason: 'group_in_cw' };

  const now = currentTimestamp();
  await db.transaction(async (tx) => {
    await tx.prepare(
      `UPDATE ecritures
          SET ventilation_group_id = NULL, ligne_bancaire_id = NULL, ligne_bancaire_sous_index = NULL,
              updated_at = ?
        WHERE id = ? AND group_id = ?`,
    ).run(now, ligne.id, ctx.groupId);
    // Un groupe d'une seule ligne n'est plus une ventilation.
    if (autres.length === 1) {
      await tx.prepare(
        `UPDATE ecritures SET ventilation_group_id = NULL, updated_at = ? WHERE id = ? AND group_id = ?`,
      ).run(now, autres[0].id, ctx.groupId);
    }
  });

  return {
    ok: true,
    ventilation_group_id: vg,
    restants: autres.length === 1 ? [] : autres.map((a) => a.id),
    total_restant_cents: autres.reduce((s, a) => s + a.amount_cents, 0),
    ligne_bancaire_detachee: ligne.ligne_bancaire_id,
  };
}
