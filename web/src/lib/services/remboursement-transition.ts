// services/remboursement-transition.ts
// PAS de 'use server' — cf. AGENTS.md §'use server' ≠ helpers serveur

import { getDb } from '../db';
import { getRemboursement, updateRemboursement } from './remboursements';
import { getRembsTransitionGuard, ROLE_DEMANDEUR } from './remboursements-transitions';
import {
  signAndRefreshRemboursementPdf,
  expireValidationSignaturesAndRefresh,
} from './remboursement-signing';
import { recordRemboursementEvent } from './remboursement-historique';
import { sendRemboursementStatusChangedEmail } from '../email/remboursement';
import { notifierRgAContresigner, notifierRemboursementRessoumis } from './demande-notifications';
import { resolveAppUrl } from '../app-url';
import { logError } from '../log';
import type { RemboursementStatus } from '../types';

export interface TransitionCtx {
  groupId: string;
  role: string;
  userId: string;
  /** Email de l'acteur. Utilisé pour la signature électronique et la notif. */
  email: string;
  /** Nom d'affichage de l'acteur (peut être null pour un token MCP). */
  name: string | null;
  scopeUniteIds: string[];
}

export type TransitionResult =
  | { ok: true }
  | {
      ok: false;
      reason:
        | 'unknown_status'
        | 'wrong_role'
        | 'wrong_source'
        | 'not_found'
        | 'needs_ecriture'
        | 'motif_required';
      message: string;
    };

export interface TransitionOpts {
  motif?: string;
  clientMeta?: { ip?: string | null; userAgent?: string | null };
  appUrl?: string;
}

const NOTIFY_STATUSES = new Set([
  'valide_tresorier',
  'valide_rg',
  'virement_effectue',
  'termine',
  'refuse',
]);

/**
 * Applique une transition de statut sur un remboursement avec TOUTE la logique
 * métier : validation de transition, garde `termine` sans écriture, mise à jour
 * BDD (statut + date_paiement si virement + motif_refus si refus), signature
 * électronique (valide_tresorier / valide_rg), notification email au soumetteur
 * (si différent de l'acteur), et aux RG quand la demande attend leur
 * contresignature (valide_tresorier).
 *
 * Les effets de bord (signature, email) sont best-effort : toute erreur est
 * loguée mais NE bloque PAS la transition.
 *
 * NE fait PAS de redirect() ni revalidatePath() — c'est la responsabilité
 * de l'appelant (server action UI ou tool MCP).
 */
export async function applyRemboursementTransition(
  ctx: TransitionCtx,
  id: string,
  targetStatus: string,
  opts: TransitionOpts = {},
): Promise<TransitionResult> {
  // 1. Guard de transition (module pur)
  const guard = getRembsTransitionGuard(targetStatus);
  if (!guard) {
    return { ok: false, reason: 'unknown_status', message: `Statut inconnu : ${targetStatus}.` };
  }
  // #144 : la resoumission est ouverte à celui qui a déposé la demande, quel
  // que soit son rôle — il faut donc lire la demande avant de juger le rôle.
  let role = ctx.role;
  let preloaded: Awaited<ReturnType<typeof getRemboursement>> | undefined;
  if (targetStatus === 'a_traiter' && !guard.allowedRoles.includes(role)) {
    preloaded = await getRemboursement({ groupId: ctx.groupId }, id);
    if (preloaded?.submitted_by_user_id && preloaded.submitted_by_user_id === ctx.userId) {
      role = ROLE_DEMANDEUR;
    }
  }
  if (!guard.allowedRoles.includes(role)) {
    return {
      ok: false,
      reason: 'wrong_role',
      message: `Action réservée aux rôles : ${guard.allowedRoles.join(' / ')}.`,
    };
  }

  // Un refus dit toujours pourquoi (app comme MCP) : le demandeur le lit
  // dans l'email et sur sa demande.
  const motif = opts.motif?.trim() || undefined;
  if (targetStatus === 'refuse' && !motif) {
    return { ok: false, reason: 'motif_required', message: 'Motif de refus requis.' };
  }

  // 2. Récupération du remboursement
  const rbt = preloaded ?? (await getRemboursement({ groupId: ctx.groupId }, id));
  if (!rbt) {
    return { ok: false, reason: 'not_found', message: 'Demande introuvable.' };
  }

  // 3. Validation de la source
  if (!guard.from.includes(rbt.status)) {
    return {
      ok: false,
      reason: 'wrong_source',
      message: `Transition impossible depuis le statut « ${rbt.status} ».`,
    };
  }

  // 4. Garde métier `→ termine` : écriture liée obligatoire
  if (targetStatus === 'termine' && !rbt.ecriture_id) {
    return {
      ok: false,
      reason: 'needs_ecriture',
      message:
        "Lie d'abord la demande à l'écriture comptable du virement (sidebar admin), puis marque-la terminée.",
    };
  }

  // 4bis. Resoumission : les validations et signatures d'avant le refus ne
  // comptent plus (marquées périmées, jamais supprimées). Le motif du refus
  // reste sur la demande : il fait partie de son historique.
  if (targetStatus === 'a_traiter') {
    await expireValidationSignaturesAndRefresh(ctx.groupId, id);
  }

  // 5. Mise à jour BDD
  const today = new Date().toISOString().split('T')[0];
  await updateRemboursement(
    { groupId: ctx.groupId, scopeUniteIds: ctx.scopeUniteIds },
    id,
    {
      status: targetStatus as RemboursementStatus,
      ...(targetStatus === 'virement_effectue' ? { date_paiement: today } : {}),
      ...(targetStatus === 'refuse' ? { motif_refus: motif } : {}),
    },
  );

  // Historique (#150) : le refus et son motif, la resoumission et le refus
  // qu'elle clôt, restent consultables même si motif_refus est réécrit.
  if (targetStatus === 'refuse' || targetStatus === 'a_traiter') {
    try {
      await recordRemboursementEvent(id, targetStatus === 'refuse' ? 'refuse' : 'resoumis', {
        motif: targetStatus === 'refuse' ? motif : rbt.motif_refus,
        acteurUserId: ctx.userId,
      });
    } catch (err) {
      logError('remboursements', 'Historique non écrit', err);
    }
  }

  // 6. Signature électronique (best-effort — ne bloque pas la transition)
  if (targetStatus === 'valide_tresorier' || targetStatus === 'valide_rg') {
    try {
      await signAndRefreshRemboursementPdf({
        groupId: ctx.groupId,
        rbtId: id,
        signerRole: targetStatus === 'valide_tresorier' ? 'tresorier' : 'RG',
        signerUserId: ctx.userId,
        signerEmail: ctx.email,
        signerName: ctx.name,
        ip: opts.clientMeta?.ip ?? null,
        userAgent: opts.clientMeta?.userAgent ?? null,
      });
    } catch (err) {
      logError('remboursements', 'Signature validation échouée', err);
    }
  }

  // 7. Notification email au soumetteur (best-effort)
  if (NOTIFY_STATUSES.has(targetStatus)) {
    try {
      if (rbt.submitted_by_user_id && rbt.submitted_by_user_id !== ctx.userId) {
        const submitter = await getDb()
          .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
          .get<{ email: string; nom_affichage: string | null }>(rbt.submitted_by_user_id);
        if (submitter?.email) {
          await sendRemboursementStatusChangedEmail({
            to: submitter.email,
            invitedName: submitter.nom_affichage,
            rbtId: rbt.id,
            natureDescription: rbt.nature ?? '',
            amountCents: rbt.total_cents ?? rbt.amount_cents,
            newStatus: targetStatus as 'valide_tresorier' | 'valide_rg' | 'virement_effectue' | 'termine' | 'refuse',
            motif: motif ?? rbt.motif_refus,
            appUrl: opts.appUrl ?? (await resolveAppUrl()),
          });
        }
      }
    } catch (err) {
      logError('remboursements', 'Notif demandeur échouée', err);
    }
  }

  // 8. Validée par le trésorier : elle attend la contresignature du RG (#73).
  if (targetStatus === 'valide_tresorier') {
    await notifierRgAContresigner(
      ctx,
      {
        id: rbt.id,
        demandeur: rbt.demandeur,
        nature: rbt.nature,
        amount_cents: rbt.total_cents ?? rbt.amount_cents,
      },
      opts.appUrl,
    );
  }

  // 9. Resoumise après un refus : les validateurs (trésoriers) sont prévenus.
  if (targetStatus === 'a_traiter') {
    await notifierRemboursementRessoumis(
      ctx,
      {
        id: rbt.id,
        demandeur: rbt.demandeur,
        nature: rbt.nature,
        amount_cents: rbt.total_cents ?? rbt.amount_cents,
        motif_refus: rbt.motif_refus,
      },
      opts.appUrl,
    );
  }

  return { ok: true };
}
