'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { getCurrentContext } from '../context';
import {
  attachDepotToEcriture as attachDepotToEcritureService,
  rejectDepot as rejectDepotService,
} from '../services/depots';
import { rejectSuggestion as rejectSuggestionService } from '../services/inbox-rejets';
import { setRembsEcritureLink } from '../services/remboursement-ecriture-link';
import { updateEcriture } from '../services/ecritures';

const ADMIN_ROLES = ['tresorier', 'RG'] as const;
function isAdminRole(role: string): role is (typeof ADMIN_ROLES)[number] {
  return (ADMIN_ROLES as readonly string[]).includes(role);
}

// Préserve les query params (period, recettes) au retour pour ne pas
// reset le filtre choisi.
function buildInboxRedirect(
  formData: FormData,
  extra: Record<string, string>,
): string {
  const sp = new URLSearchParams();
  const period = (formData.get('return_period') as string | null) ?? null;
  const recettes = (formData.get('return_recettes') as string | null) ?? null;
  if (period && period !== '90j') sp.set('period', period);
  if (recettes === '1') sp.set('recettes', '1');
  for (const [k, v] of Object.entries(extra)) sp.set(k, v);
  const qs = sp.toString();
  return qs ? `/inbox?${qs}` : '/inbox';
}

// Lie un dépôt orphelin à une écriture orpheline. Aucune validation
// temporelle ou de montant : un matching à 5 mois d'écart reste valide
// (cas réel : remboursement de décembre payé en mai). La modale de
// confirmation côté UI gère le garde-fou ergonomique.
export async function lierEcritureJustif(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect(buildInboxRedirect(formData, { error: 'Action réservée aux trésoriers / RG.' }));
  }
  const ecritureId = formData.get('ecriture_id') as string | null;
  const depotId = formData.get('depot_id') as string | null;
  if (!ecritureId || !depotId) {
    redirect(buildInboxRedirect(formData, { error: 'Écriture et justif requis.' }));
  }
  try {
    await attachDepotToEcritureService({ groupId: ctx.groupId, userId: ctx.userId }, depotId, ecritureId);
  } catch (err) {
    redirect(
      buildInboxRedirect(formData, {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  revalidatePath('/inbox');
  revalidatePath('/depots');
  revalidatePath(`/ecritures/${ecritureId}`);
  redirect(buildInboxRedirect(formData, { linked: depotId! }));
}

// Lie une écriture de virement orpheline à son remboursement. Pose
// `remboursements.ecriture_id` via le service partagé (garde-fou :
// écriture introuvable). Le lien logique fait disparaître l'écriture des
// orphelines au rendu suivant.
export async function lierEcritureRemboursement(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect(buildInboxRedirect(formData, { error: 'Action réservée aux trésoriers / RG.' }));
  }
  const ecritureId = formData.get('ecriture_id') as string | null;
  const remboursementId = formData.get('remboursement_id') as string | null;
  if (!ecritureId || !remboursementId) {
    redirect(buildInboxRedirect(formData, { error: 'Écriture et remboursement requis.' }));
  }
  const result = await setRembsEcritureLink(ctx.groupId, remboursementId!, ecritureId!);
  if (!result.ok) {
    redirect(buildInboxRedirect(formData, { error: result.error }));
  }
  revalidatePath('/inbox');
  revalidatePath('/remboursements');
  revalidatePath(`/remboursements/${remboursementId}`);
  revalidatePath(`/ecritures/${ecritureId}`);
  redirect(buildInboxRedirect(formData, { rbt_linked: remboursementId! }));
}

// Pendant symétrique de markerJustifNonAttendu : marque un dépôt
// orphelin comme "pas pour Baloo" (rejeté). Réutilise le service
// rejectDepot avec un motif par défaut explicite — le trésorier peut
// en saisir un précis depuis /depots si besoin (cas rare).
export async function rejeterDepotInbox(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect(buildInboxRedirect(formData, { error: 'Action réservée aux trésoriers / RG.' }));
  }
  const depotId = formData.get('depot_id') as string | null;
  if (!depotId) {
    redirect(buildInboxRedirect(formData, { error: 'Dépôt requis.' }));
  }
  try {
    await rejectDepotService(
      { groupId: ctx.groupId, userId: ctx.userId },
      depotId!,
      'Pas pour Baloo (rejeté depuis l’inbox)',
    );
  } catch (err) {
    redirect(
      buildInboxRedirect(formData, {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  revalidatePath('/inbox');
  revalidatePath('/depots');
  redirect(buildInboxRedirect(formData, { rejected: depotId! }));
}

// Rejette une suggestion automatique (paire écriture ↔ dépôt) que le
// trésorier sait fausse : on mémorise la paire pour ne plus la
// re-proposer. Les deux éléments restent orphelins et matchables
// manuellement avec autre chose — on ne touche qu'au couple suggéré.
export async function rejeterSuggestionInbox(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect(buildInboxRedirect(formData, { error: 'Action réservée aux trésoriers / RG.' }));
  }
  const ecritureId = formData.get('ecriture_id') as string | null;
  const targetKind =
    ((formData.get('target_kind') as string | null) ?? 'depot') as
      | 'depot'
      | 'remboursement';
  const targetId =
    (formData.get('target_id') as string | null) ??
    (formData.get('depot_id') as string | null);
  if (!ecritureId || !targetId) {
    redirect(buildInboxRedirect(formData, { error: 'Écriture et cible requises.' }));
  }
  try {
    await rejectSuggestionService(
      { groupId: ctx.groupId, userId: ctx.userId },
      ecritureId!,
      targetKind,
      targetId!,
    );
  } catch (err) {
    redirect(
      buildInboxRedirect(formData, {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  revalidatePath('/inbox');
  redirect(buildInboxRedirect(formData, { suggestion_rejetee: '1' }));
}

// Marque l'écriture comme "pas de justif attendu" (justif_attendu = 0).
// L'écriture disparaît de l'inbox, mais reste consultable depuis
// /ecritures et peut être re-marquée justif_attendu = 1 plus tard si
// nécessaire. Réversible, donc pas de modale de confirmation.
export async function markerJustifNonAttendu(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect(buildInboxRedirect(formData, { error: 'Action réservée aux trésoriers / RG.' }));
  }
  const ecritureId = formData.get('ecriture_id') as string | null;
  if (!ecritureId) {
    redirect(buildInboxRedirect(formData, { error: 'Écriture requise.' }));
  }
  try {
    await updateEcriture({ groupId: ctx.groupId }, ecritureId!, { justif_attendu: 0 });
  } catch (err) {
    redirect(
      buildInboxRedirect(formData, {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }
  revalidatePath('/inbox');
  revalidatePath(`/ecritures/${ecritureId}`);
  redirect(buildInboxRedirect(formData, { dismissed: ecritureId! }));
}
