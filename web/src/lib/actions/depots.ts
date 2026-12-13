'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { getCurrentContext } from '../context';
import {
  createDepot as createDepotService,
  rejectDepot as rejectDepotService,
  updateDepot as updateDepotService,
  getDepot as getDepotService,
  canEditDepot,
  canResubmitDepot,
  resoumettreDepot as resoumettreDepotService,
  attachDepotToEcriture as attachDepotToEcritureService,
  attachDepotToRemboursement as attachDepotToRemboursementService,
  shareDepotToEcriture as shareDepotToEcritureService,
  detachDepotFromEcriture as detachDepotFromEcritureService,
} from '../services/depots';
import { parseAmount } from '../format';
import { JustificatifValidationError } from '../services/justificatifs';
import { resolveTeleversementsFromForm, type Televersement } from '../services/justif-televersements';
import { setRembsEcritureLink } from '@/lib/services/remboursement-ecriture-link';
import { rejectSuggestion } from '@/lib/services/inbox-rejets';
import { logError } from '@/lib/log';

const SUBMIT_ROLES = ['tresorier', 'RG', 'chef', 'membre', 'equipier', 'parent'] as const;
const ADMIN_ROLES = ['tresorier', 'RG'] as const;

function isSubmitRole(role: string): role is (typeof SUBMIT_ROLES)[number] {
  return (SUBMIT_ROLES as readonly string[]).includes(role);
}
function isAdminRole(role: string): role is (typeof ADMIN_ROLES)[number] {
  return (ADMIN_ROLES as readonly string[]).includes(role);
}

export async function createDepot(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isSubmitRole(ctx.role)) {
    redirect('/depot?error=' + encodeURIComponent('Rôle non autorisé à déposer.'));
  }

  // Fichiers déjà téléversés par le navigateur (ticket #28) : on résout
  // leurs références (propriétaire / taille / extension / MIME) avant tout
  // INSERT — un fichier refusé ne doit pas laisser de dépôt orphelin.
  let televersements: Televersement[] = [];
  try {
    televersements = await resolveTeleversementsFromForm(ctx, formData, 'file');
  } catch (err) {
    const msg = err instanceof JustificatifValidationError ? err.message : String(err);
    redirect('/depot?error=' + encodeURIComponent(msg));
  }
  if (televersements.length === 0) {
    redirect('/depot?error=' + encodeURIComponent('Photo ou PDF du justificatif requis.'));
  }

  const titre = (formData.get('titre') as string | null)?.trim() ?? '';
  if (!titre) {
    redirect('/depot?error=' + encodeURIComponent('Titre requis.'));
  }

  const amountRaw = (formData.get('amount') as string | null)?.trim() || null;
  let amount_cents: number | null = null;
  if (amountRaw) {
    try {
      amount_cents = parseAmount(amountRaw);
    } catch {
      redirect('/depot?error=' + encodeURIComponent(`Montant invalide : "${amountRaw}". Utilise le format 12,50.`));
    }
  }

  let depotId: string;
  try {
    const depot = await createDepotService(
      { groupId: ctx.groupId, userId: ctx.userId },
      {
        titre,
        description: (formData.get('description') as string | null)?.trim() || null,
        category_id: (formData.get('category_id') as string | null) || null,
        unite_id: (formData.get('unite_id') as string | null) || null,
        amount_cents,
        date_estimee: (formData.get('date_estimee') as string | null) || null,
        carte_id: (formData.get('carte_id') as string | null) || null,
        activite_id: (formData.get('activite_id') as string | null) || null,
        televersements,
      },
    );
    depotId = depot.id;
  } catch (err) {
    redirect('/depot?error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
  }

  // Les trésoriers sont prévenus par le service (demande-notifications).
  revalidatePath('/depot');
  revalidatePath('/depots');
  redirect('/depot?success=' + encodeURIComponent(depotId));
}

export async function rejectDepot(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect('/depots?error=' + encodeURIComponent('Action réservée aux trésoriers / RG.'));
  }
  const id = formData.get('id') as string | null;
  const motif = (formData.get('motif') as string | null)?.trim() ?? '';
  if (!id || !motif) {
    redirect('/depots?error=' + encodeURIComponent('Motif obligatoire.'));
  }
  try {
    await rejectDepotService({ groupId: ctx.groupId, userId: ctx.userId }, id, motif);
  } catch (err) {
    redirect('/depots?error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
  }
  revalidatePath('/depots');
  redirect('/depots?rejected=' + encodeURIComponent(id));
}

export async function updateDepot(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  const isAdmin = isAdminRole(ctx.role);
  const id = formData.get('id') as string | null;
  // Le déposeur (non admin) revient toujours sur son détail ; l'admin aussi
  // s'il édite depuis la page détail (champ `from`), sinon sur la file.
  const back = (query: string) =>
    isAdmin && formData.get('from') !== 'detail'
      ? `/depots?${query}`
      : id
        ? `/depots/${encodeURIComponent(id)}/edit?${query}`
        : `/depots/mes?${query}`;
  const done = (query: string) =>
    isAdmin && formData.get('from') !== 'detail'
      ? `/depots?${query}`
      : `/depots/${encodeURIComponent(id ?? '')}?${query}`;

  if (!isAdmin && !isSubmitRole(ctx.role)) {
    redirect('/depots/mes?error=' + encodeURIComponent('Rôle non autorisé.'));
  }
  const titre = (formData.get('titre') as string | null)?.trim() ?? '';
  if (!id || !titre) {
    redirect(back('error=' + encodeURIComponent('Titre obligatoire.')));
  }
  // Imputation comptable : saisie par l'admin uniquement. Le formulaire du
  // déposeur ne porte pas ces champs (#80) : on garde les valeurs en base,
  // sinon une simple correction de titre effacerait l'unité, l'activité ou la
  // catégorie posées par le trésorier ou par le lien depuis un camp.
  let imputation: {
    category_id: string | null;
    unite_id: string | null;
    carte_id: string | null;
    activite_id: string | null;
  } = {
    category_id: (formData.get('category_id') as string | null) || null,
    unite_id: (formData.get('unite_id') as string | null) || null,
    carte_id: (formData.get('carte_id') as string | null) || null,
    activite_id: (formData.get('activite_id') as string | null) || null,
  };
  if (!isAdmin) {
    // Ownership : un non-admin ne modifie que ses propres dépôts.
    const existing = await getDepotService({ groupId: ctx.groupId }, id);
    if (!existing || !canEditDepot(existing, { userId: ctx.userId, isAdmin })) {
      redirect('/depots/mes?error=' + encodeURIComponent('Dépôt introuvable ou non modifiable.'));
    }
    imputation = {
      category_id: existing.category_id,
      unite_id: existing.unite_id,
      carte_id: existing.carte_id,
      activite_id: existing.activite_id,
    };
  }

  const amountRaw = (formData.get('amount') as string | null)?.trim() || null;
  let amount_cents: number | null = null;
  if (amountRaw) {
    try {
      amount_cents = parseAmount(amountRaw);
    } catch {
      redirect(back('error=' + encodeURIComponent(`Montant invalide : "${amountRaw}". Utilise le format 12,50.`)));
    }
  }

  try {
    await updateDepotService(
      { groupId: ctx.groupId },
      id,
      {
        titre,
        description: (formData.get('description') as string | null)?.trim() || null,
        amount_cents,
        date_estimee: (formData.get('date_estimee') as string | null) || null,
        ...imputation,
      },
    );
  } catch (err) {
    redirect(back('error=' + encodeURIComponent(err instanceof Error ? err.message : String(err))));
  }
  revalidatePath('/depots');
  revalidatePath('/depots/mes');
  revalidatePath(`/depots/${id}`);
  redirect(done('updated=' + encodeURIComponent(id)));
}

// Le déposeur (ou un admin) corrige un dépôt rejeté et le resoumet : retour
// « à traiter », trésoriers prévenus par le service. Même forme que updateDepot.
export async function resubmitDepot(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  const isAdmin = isAdminRole(ctx.role);
  const id = formData.get('id') as string | null;
  if (!isAdmin && !isSubmitRole(ctx.role)) {
    redirect('/depots/mes?error=' + encodeURIComponent('Rôle non autorisé.'));
  }
  if (!id) redirect('/depots/mes?error=' + encodeURIComponent('Dépôt introuvable.'));
  const back = (query: string) => `/depots/${encodeURIComponent(id)}/edit?${query}`;
  const titre = (formData.get('titre') as string | null)?.trim() ?? '';
  if (!titre) redirect(back('error=' + encodeURIComponent('Titre obligatoire.')));

  const existing = await getDepotService({ groupId: ctx.groupId }, id);
  if (!existing || !canResubmitDepot(existing, { userId: ctx.userId, isAdmin })) {
    redirect('/depots/mes?error=' + encodeURIComponent('Dépôt introuvable ou non resoumettable.'));
  }
  const imputation = isAdmin
    ? {
        category_id: (formData.get('category_id') as string | null) || null,
        unite_id: (formData.get('unite_id') as string | null) || null,
        carte_id: (formData.get('carte_id') as string | null) || null,
        activite_id: (formData.get('activite_id') as string | null) || null,
      }
    : {
        category_id: existing.category_id,
        unite_id: existing.unite_id,
        carte_id: existing.carte_id,
        activite_id: existing.activite_id,
      };
  const amountRaw = (formData.get('amount') as string | null)?.trim() || null;
  let amount_cents: number | null = null;
  if (amountRaw) {
    try {
      amount_cents = parseAmount(amountRaw);
    } catch {
      redirect(back('error=' + encodeURIComponent(`Montant invalide : "${amountRaw}". Utilise le format 12,50.`)));
    }
  }
  try {
    await resoumettreDepotService({ groupId: ctx.groupId, userId: ctx.userId, isAdmin }, id, {
      titre,
      description: (formData.get('description') as string | null)?.trim() || null,
      amount_cents,
      date_estimee: (formData.get('date_estimee') as string | null) || null,
      ...imputation,
    });
  } catch (err) {
    redirect(back('error=' + encodeURIComponent(err instanceof Error ? err.message : String(err))));
  }
  revalidatePath('/depots');
  revalidatePath('/depots/mes');
  revalidatePath(`/depots/${id}`);
  redirect(`/depots/${encodeURIComponent(id)}?resubmitted=1`);
}

export async function attachDepotToEcriture(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect('/depots?error=' + encodeURIComponent('Action réservée aux trésoriers / RG.'));
  }
  const depotId = formData.get('depot_id') as string | null;
  const ecritureId = formData.get('ecriture_id') as string | null;
  if (!depotId || !ecritureId) {
    redirect('/depots?error=' + encodeURIComponent('Dépôt et écriture requis.'));
  }
  try {
    await attachDepotToEcritureService({ groupId: ctx.groupId, userId: ctx.userId }, depotId, ecritureId);
  } catch (err) {
    redirect('/depots?error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
  }
  revalidatePath('/depots');
  revalidatePath('/inbox');
  revalidatePath(`/ecritures/${ecritureId}`);
  redirect('/depots?attached=' + encodeURIComponent(depotId));
}

export async function attachDepotToRemboursement(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect('/depots?error=' + encodeURIComponent('Action réservée aux trésoriers / RG.'));
  }
  const depotId = formData.get('depot_id') as string | null;
  const remboursementId = formData.get('remboursement_id') as string | null;
  if (!depotId || !remboursementId) {
    redirect('/depots?error=' + encodeURIComponent('Dépôt et remboursement requis.'));
  }
  try {
    await attachDepotToRemboursementService({ groupId: ctx.groupId, userId: ctx.userId }, depotId, remboursementId);
  } catch (err) {
    redirect('/depots?error=' + encodeURIComponent(err instanceof Error ? err.message : String(err)));
  }
  revalidatePath('/depots');
  revalidatePath('/inbox');
  revalidatePath(`/remboursements/${remboursementId}`);
  redirect('/depots?attached=' + encodeURIComponent(depotId));
}

// Variante de l'action : sens inverse (l'utilisateur est sur la fiche
// écriture et choisit un dépôt en attente à y rattacher). Même logique,
// redirection finale différente.
export async function attachDepotFromEcriture(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect('/ecritures?error=' + encodeURIComponent('Action réservée aux trésoriers / RG.'));
  }
  const depotId = formData.get('depot_id') as string | null;
  const ecritureId = formData.get('ecriture_id') as string | null;
  if (!depotId || !ecritureId) {
    redirect('/ecritures?error=' + encodeURIComponent('Dépôt et écriture requis.'));
  }
  try {
    await attachDepotToEcritureService({ groupId: ctx.groupId, userId: ctx.userId }, depotId, ecritureId);
  } catch (err) {
    logError('depots/attachDepotFromEcriture', 'rattachement refusé', err, { depotId, ecritureId });
    redirect(`/ecritures/${ecritureId}?error=` + encodeURIComponent(err instanceof Error ? err.message : String(err)));
  }
  revalidatePath('/depots');
  revalidatePath('/inbox');
  revalidatePath(`/ecritures/${ecritureId}`);
  redirect(`/ecritures/${ecritureId}`);
}

// Partage (paiement scindé) : rattache le justif d'un dépôt DÉJÀ assigné à une
// 2ᵉ écriture. Même forme que attachDepotFromEcriture (form + redirect détail),
// mais appelle shareDepotToEcriture (additif, ne touche pas le dépôt).
export async function shareDepotFromEcriture(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) {
    redirect('/ecritures?error=' + encodeURIComponent('Action réservée aux trésoriers / RG.'));
  }
  const depotId = formData.get('depot_id') as string | null;
  const ecritureId = formData.get('ecriture_id') as string | null;
  if (!depotId || !ecritureId) {
    redirect('/ecritures?error=' + encodeURIComponent('Dépôt et écriture requis.'));
  }
  try {
    await shareDepotToEcritureService({ groupId: ctx.groupId }, depotId, ecritureId);
  } catch (err) {
    logError('depots/shareDepotFromEcriture', 'partage de justif refusé', err, { depotId, ecritureId });
    redirect(`/ecritures/${ecritureId}?error=` + encodeURIComponent(err instanceof Error ? err.message : String(err)));
  }
  revalidatePath(`/ecritures/${ecritureId}`);
  redirect(`/ecritures/${ecritureId}`);
}

// Variantes « en place » de la liaison depuis la bannière de correspondance :
// renvoient un résultat au lieu de rediriger, pour rester dans la vue liste.
export async function linkDepotToEcriture(
  depotId: string,
  ecritureId: string,
): Promise<{ ok: boolean; error?: string }> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) return { ok: false, error: 'Action réservée aux trésoriers / RG.' };
  try {
    await attachDepotToEcritureService({ groupId: ctx.groupId, userId: ctx.userId }, depotId, ecritureId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  revalidatePath('/ecritures');
  revalidatePath('/depots');
  revalidatePath('/inbox');
  return { ok: true };
}

// Défait un rattachement erroné : le dépôt retourne « à traiter » et libère
// l'écriture. Sortie de secours du garde-fou de suppression (cas terrain
// 2026-08-03 : doublon supprimé dans CW, dépôt resté accroché à la coquille).
export async function unlinkDepotFromEcriture(
  depotId: string,
): Promise<{ ok: boolean; error?: string }> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) return { ok: false, error: 'Action réservée aux trésoriers / RG.' };
  try {
    await detachDepotFromEcritureService({ groupId: ctx.groupId }, depotId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  revalidatePath('/ecritures');
  revalidatePath('/depots');
  revalidatePath('/inbox');
  return { ok: true };
}

// Partage le justif d'un dépôt DÉJÀ rattaché vers une 2ᵉ écriture (paiement
// scindé). Additif : n'altère ni le dépôt ni son écriture principale.
export async function shareExistingDepotToEcriture(
  depotId: string,
  ecritureId: string,
): Promise<{ ok: boolean; copied?: number; error?: string }> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) return { ok: false, error: 'Action réservée aux trésoriers / RG.' };
  try {
    const { copied } = await shareDepotToEcritureService({ groupId: ctx.groupId }, depotId, ecritureId);
    revalidatePath('/ecritures');
    return { ok: true, copied };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export async function linkRembToEcriture(
  remboursementId: string,
  ecritureId: string,
): Promise<{ ok: boolean; error?: string }> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) return { ok: false, error: 'Action réservée aux trésoriers / RG.' };
  try {
    const result = await setRembsEcritureLink(ctx.groupId, remboursementId, ecritureId);
    if (!result.ok) return { ok: false, error: result.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  revalidatePath('/ecritures');
  revalidatePath('/remboursements');
  return { ok: true };
}

// « Ne plus proposer » : mémorise le rejet d'une paire (écriture ↔ dépôt /
// remboursement) dans le registre partagé `inbox_suggestion_rejets` pour
// que la bannière de correspondance ne la re-suggère plus jamais. En place
// (renvoie un résultat, pas de redirect) : la bannière se masque côté client.
export async function rejectMatchForEcriture(
  ecritureId: string,
  kind: 'depot' | 'remboursement',
  targetId: string,
): Promise<{ ok: boolean; error?: string }> {
  const ctx = await getCurrentContext();
  if (!isAdminRole(ctx.role)) return { ok: false, error: 'Action réservée aux trésoriers / RG.' };
  try {
    await rejectSuggestion({ groupId: ctx.groupId, userId: ctx.userId }, ecritureId, kind, targetId);
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  return { ok: true };
}
