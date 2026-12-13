// Garde de transitions du workflow remboursements : qui peut faire
// quoi sur la timeline à 5 statuts. Module pur (pas d'I/O) — extrait
// de la server action `updateRemboursementStatus` pour pouvoir le
// tester sans BDD ni session.

export interface TransitionGuard {
  /** Statuts autorisés en source (depuis quoi peut-on passer à ce statut). */
  from: string[];
  /** Rôles autorisés à déclencher la transition. */
  allowedRoles: string[];
}

/**
 * Pseudo-rôle du compte qui a déposé la demande (#144). Ce n'est pas un rôle
 * du groupe : l'appelant le calcule (`submitted_by_user_id === userId`) et le
 * passe à la place du rôle réel quand ce dernier n'est ni trésorier ni RG.
 */
export const ROLE_DEMANDEUR = 'demandeur';

export const REMBOURSEMENTS_TRANSITIONS: Record<string, TransitionGuard> = {
  valide_tresorier: { from: ['a_traiter'], allowedRoles: ['tresorier'] },
  valide_rg: { from: ['valide_tresorier'], allowedRoles: ['RG'] },
  // `virement_effectue` accepte aussi `valide_tresorier` en source : le
  // trésorier peut enregistrer le virement sans attendre la validation
  // RG (souvent en décalé). La signature RG manquante est alors signalée
  // dans le bloc Signatures de la fiche.
  virement_effectue: { from: ['valide_tresorier', 'valide_rg'], allowedRoles: ['tresorier', 'RG'] },
  termine: { from: ['virement_effectue'], allowedRoles: ['tresorier', 'RG'] },
  // #144 : une demande refusée est corrigée puis resoumise par celui qui l'a
  // faite (ou par le trésorier / RG) ; elle repart au début de la validation.
  a_traiter: { from: ['refuse'], allowedRoles: ['tresorier', 'RG', ROLE_DEMANDEUR] },
  refuse: {
    // A1 : refus possible tant que la demande n'est pas validée RG — donc
    // seulement pendant qu'elle attend une validation (trésorier ou RG).
    from: ['a_traiter', 'valide_tresorier'],
    allowedRoles: ['tresorier', 'RG'],
  },
};

export function getRembsTransitionGuard(targetStatus: string): TransitionGuard | null {
  return REMBOURSEMENTS_TRANSITIONS[targetStatus] ?? null;
}

export function isAllowedRembsTransition(
  fromStatus: string,
  targetStatus: string,
  role: string,
): { ok: true } | { ok: false; reason: 'unknown_status' | 'wrong_source' | 'wrong_role' } {
  const guard = getRembsTransitionGuard(targetStatus);
  if (!guard) return { ok: false, reason: 'unknown_status' };
  if (!guard.allowedRoles.includes(role)) return { ok: false, reason: 'wrong_role' };
  if (!guard.from.includes(fromStatus)) return { ok: false, reason: 'wrong_source' };
  return { ok: true };
}
