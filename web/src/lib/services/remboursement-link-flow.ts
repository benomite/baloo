// services/remboursement-link-flow.ts
// PAS de 'use server' — cf. AGENTS.md §'use server' ≠ helpers serveur
//
// Enchaînements « écriture du virement » partagés entre les server actions de
// l'app (actions/remboursements/link.ts) et les tools MCP (parité ADR-038).

import { createEcritureForRembs } from './remboursement-ecriture-link';
import { applyRemboursementTransition, type TransitionCtx } from './remboursement-transition';
import { logError } from '../log';

export type LinkFlowOpts = {
  clientMeta?: { ip?: string | null; userAgent?: string | null };
  appUrl?: string;
};

// A4 : le lien matérialise le virement → passage en terminé auto.
// Statut uniquement : `applyRemboursementTransition` ne signe/régénère le
// PDF feuille que pour `valide_tresorier` / `valide_rg`, pas pour `termine`.
// Best-effort : si la transition échoue (retour `{ok:false}` OU exception),
// le lien reste posé et l'appelant suit le chemin de succès normal.
export async function passerEnTermine(
  ctx: TransitionCtx,
  rbtId: string,
  opts: LinkFlowOpts = {},
): Promise<void> {
  try {
    const transition = await applyRemboursementTransition(ctx, rbtId, 'termine', opts);
    if (!transition.ok) {
      logError('remboursements', 'Lien posé mais passage en terminé échoué', new Error(transition.message));
    }
  } catch (err) {
    logError('remboursements', 'Lien posé mais passage en terminé échoué (exception)', err);
  }
}

// Crée l'écriture (brouillon) du virement d'une demande puis la passe en
// terminé. Garde de statut portée par `createEcritureForRembs`.
export async function createEcritureAndTerminer(
  ctx: TransitionCtx,
  rbtId: string,
  opts: LinkFlowOpts = {},
): Promise<{ ok: true; ecritureId: string } | { ok: false; error: string }> {
  const result = await createEcritureForRembs(ctx.groupId, rbtId);
  if (!result.ok) return result;
  await passerEnTermine(ctx, rbtId, opts);
  return result;
}
