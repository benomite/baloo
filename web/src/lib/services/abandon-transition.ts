// PAS de 'use server' — service pur partagé entre server actions et tools MCP.
// Cf. AGENTS.md §'use server' ≠ helpers serveur.

import {
  getAbandon,
  recordAbandonEvent,
  isAllowedAbandonTransition,
  updateAbandon,
  type Abandon,
  type AbandonStatus,
} from './abandons';
import {
  expireValidationSignaturesAndRefresh,
  signAndRefreshAbandonPdf,
  type ClientMeta,
} from './abandon-signing';
import { notifierAbandonSuite } from './demande-notifications';
import { currentTimestamp } from '../ids';
import { logError } from '../log';

const ADMIN_ROLES = ['tresorier', 'RG'];

export interface AbandonTransitionCtx {
  groupId: string;
  role: string;
  userId: string;
  /** Email de l'acteur : signature électronique de la validation (ADR-023). */
  email: string;
  /** Nom d'affichage de l'acteur (peut être null pour un token MCP). */
  name: string | null;
}

export type AbandonTransitionResult =
  | { ok: true }
  | {
      ok: false;
      reason: 'wrong_role' | 'not_found' | 'wrong_source' | 'motif_required';
      message: string;
    };

export interface AbandonTransitionOpts {
  motif?: string;
  sentToNationalAt?: string | null;
  clientMeta?: ClientMeta;
  appUrl?: string;
}

/**
 * Applique une transition de statut sur un abandon avec validation métier.
 * La validation (`valide`) est signée par le validateur (trésorier ou RG) et
 * régénère la feuille, comme une validation de remboursement (ticket #77).
 * La signature est best-effort : une erreur est loguée sans bloquer.
 * Le demandeur est prévenu par email de chaque décision (#73), sauf s'il en
 * est l'auteur.
 *
 * NE fait PAS de redirect() ni revalidatePath().
 */
export async function applyAbandonTransition(
  ctx: AbandonTransitionCtx,
  id: string,
  targetStatus: AbandonStatus,
  opts: AbandonTransitionOpts = {},
): Promise<AbandonTransitionResult> {
  // 1. Vérification du rôle
  if (!ADMIN_ROLES.includes(ctx.role)) {
    return {
      ok: false,
      reason: 'wrong_role',
      message: 'Action réservée aux trésoriers / RG.',
    };
  }

  // Un refus dit toujours pourquoi (app comme MCP).
  const motif = opts.motif?.trim() || undefined;
  if (targetStatus === 'refuse' && !motif) {
    return { ok: false, reason: 'motif_required', message: 'Motif de refus requis.' };
  }

  // 2. Récupération de l'abandon
  const current = await getAbandon({ groupId: ctx.groupId }, id);
  if (!current) {
    return { ok: false, reason: 'not_found', message: 'Abandon introuvable.' };
  }

  // 3. Validation de la transition
  if (!isAllowedAbandonTransition(current.status, targetStatus)) {
    return {
      ok: false,
      reason: 'wrong_source',
      message: `Transition non autorisée : ${current.status} → ${targetStatus}.`,
    };
  }

  // 4. Construction du patch selon le statut cible
  const patch: Parameters<typeof updateAbandon>[2] = { status: targetStatus };
  if (targetStatus === 'refuse') {
    patch.motif_refus = motif;
  }
  // Réouverture d'un refus : le motif quitte la fiche, pas l'historique.
  if (targetStatus === 'a_traiter') {
    patch.motif_refus = null;
  }
  if (targetStatus === 'envoye_national' && opts.sentToNationalAt !== undefined) {
    patch.sent_to_national_at = opts.sentToNationalAt;
  }

  // 5. Mise à jour BDD
  const updated = await updateAbandon({ groupId: ctx.groupId }, id, patch);

  // Historique : le refus (et son motif) et la réouverture restent consultables.
  if (updated && (targetStatus === 'refuse' || targetStatus === 'a_traiter')) {
    await recordAbandonEvent(id, targetStatus === 'refuse' ? 'refuse' : 'reouvert', {
      motif: targetStatus === 'refuse' ? motif : current.motif_refus,
      acteurUserId: ctx.userId,
    });
  }

  // Réouverture : la validation d'avant le refus est périmée, la feuille régénérée.
  if (updated && targetStatus === 'a_traiter') {
    try {
      await expireValidationSignaturesAndRefresh(ctx.groupId, id);
    } catch (err) {
      logError('abandons', 'Péremption des validations à la réouverture échouée', err);
    }
  }

  // 6. Signature du validateur (best-effort)
  if (targetStatus === 'valide') {
    try {
      await signAndRefreshAbandonPdf({
        groupId: ctx.groupId,
        abandonId: id,
        signerRole: ctx.role === 'RG' ? 'RG' : 'tresorier',
        signerUserId: ctx.userId,
        signerEmail: ctx.email,
        signerName: ctx.name,
        clientMeta: opts.clientMeta,
      });
    } catch (err) {
      logError('abandons', 'Signature validation échouée', err);
    }
  }

  // 7. Le demandeur est prévenu (best-effort)
  if (targetStatus !== 'a_traiter') {
    await notifierAbandonSuite(ctx.userId, updated ?? current, targetStatus, opts.appUrl);
  }

  return { ok: true };
}

export type CerfaEmisResult =
  | { ok: true; abandon: Abandon }
  | { ok: false; reason: 'wrong_role' | 'not_found'; message: string };

/**
 * Marque (ou démarque) le reçu fiscal CERFA comme émis par le national. Le
 * demandeur est prévenu quand il passe à émis — la même chose depuis l'app
 * et depuis le MCP (#73).
 */
export async function setAbandonCerfaEmis(
  ctx: Pick<AbandonTransitionCtx, 'groupId' | 'role' | 'userId'>,
  id: string,
  value: boolean,
  opts: { at?: string | null; appUrl?: string } = {},
): Promise<CerfaEmisResult> {
  if (!ADMIN_ROLES.includes(ctx.role)) {
    return { ok: false, reason: 'wrong_role', message: 'Action réservée aux trésoriers / RG.' };
  }
  const current = await getAbandon({ groupId: ctx.groupId }, id);
  if (!current) return { ok: false, reason: 'not_found', message: 'Abandon introuvable.' };

  const updated = await updateAbandon({ groupId: ctx.groupId }, id, {
    cerfa_emis: value,
    cerfa_emis_at: value ? (opts.at ?? currentTimestamp()) : null,
  });
  if (!updated) return { ok: false, reason: 'not_found', message: 'Abandon introuvable.' };

  if (value && !current.cerfa_emis) {
    await notifierAbandonSuite(ctx.userId, updated, 'cerfa_emis', opts.appUrl);
  }
  return { ok: true, abandon: updated };
}
