'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getCurrentContext } from '../../context';
import { resolveScopedUnite } from '../../scope';
import { getDb } from '../../db';
import { getRemboursement, reconcileLignes } from '../../services/remboursements';
import { attachTeleversement } from '../../services/justif-televersements';
import { getGroupe } from '../../services/groupes';
import { signAndRefreshRemboursementPdf } from '../../services/remboursement-signing';
import { supersedeSignatures } from '../../services/signatures';
import { applyRemboursementTransition } from '../../services/remboursement-transition';
import { planEditImpact } from '../../services/remboursement-edit-impact';
import { logError } from '../../log';
import {
  ADMIN_ROLES,
  captureClientMeta,
  FormValidationError,
  parseIdentiteFromForm,
  parseLignesFromForm,
  resolveLignesWithRate,
  resolveFormUploads,
  runFormAction,
  type RembFormState,
} from './_helpers';

// Édition full d'une demande : identité + lignes + justifs + RIB.
// Replace toutes les lignes et resigne le document.
//
// Permissions :
//  - admin (tresorier / RG) : à tout moment, n'importe quel statut.
//  - demandeur (owner) : uniquement avant validation (statut a_traiter).
//
// Pour l'édition limitée post-validation (notes + RIB), voir
// `patchNotesAndRib`.
export async function updateMyRemboursement(
  id: string,
  _prevState: RembFormState,
  formData: FormData,
): Promise<RembFormState> {
  return runFormAction(() => updateMyRemboursementBody(id, formData));
}

async function updateMyRemboursementBody(id: string, formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  const fail = (msg: string): never => {
    throw new FormValidationError(msg);
  };

  const rbt = await getRemboursement({ groupId: ctx.groupId }, id);
  if (!rbt) fail('Demande introuvable.');

  const isAdmin = ADMIN_ROLES.includes(ctx.role);
  const isOwner = !!rbt!.submitted_by_user_id && rbt!.submitted_by_user_id === ctx.userId;
  if (!isAdmin && !isOwner) fail('Tu n’as pas le droit de modifier cette demande.');

  // #144 : le demandeur corrige aussi une demande refusée (et la resoumet).
  if (rbt!.status !== 'a_traiter' && !(isOwner && rbt!.status === 'refuse') && !isAdmin) {
    fail('La demande a déjà été validée. Seuls les admins peuvent encore la modifier en full.');
  }

  // Une édition de fond invalide les validations déjà obtenues : le statut doit
  // suivre, sinon la demande affirme une validation que plus aucune signature
  // n'atteste et se retrouve coincée (aucune transition ne redescend vers
  // `a_traiter`) — bug RBT-2026-030, 2026-08-17.
  const impact = planEditImpact(rbt!.status);
  if (!impact.allowed) fail(impact.reason);
  const resettingRefused = rbt!.status === 'refuse';
  // Un refus repasse par la transition (signatures périmées, validateurs prévenus).
  const resetStatusTo = impact.allowed && !resettingRefused ? impact.resetStatusTo : null;

  const { prenom, nom, email } = parseIdentiteFromForm(formData, fail);
  const lignes = parseLignesFromForm(formData, fail);

  const groupe = await getGroupe({ groupId: ctx.groupId });
  const tauxKm = groupe?.taux_km_millicents ?? 354;
  const resolvedLignes = resolveLignesWithRate(lignes, tauxKm);

  const ribTexte = (formData.get('rib_texte') as string | null)?.trim() || null;
  const uniteIdRaw = (formData.get('unite_id') as string | null)?.trim() || null;
  let uniteId: string | null;
  try {
    uniteId = resolveScopedUnite(ctx.scopeUniteIds, uniteIdRaw);
  } catch (e) {
    throw new FormValidationError(e instanceof Error ? e.message : 'Unité invalide.');
  }
  const notes = (formData.get('notes') as string | null)?.trim() || null;

  // Résolution des éventuels nouveaux justifs / RIB (déjà téléversés par
  // le navigateur) avant tout UPDATE — on évite un état partiellement
  // modifié si un fichier est refusé.
  const newJustifs = await resolveFormUploads(ctx, formData, 'justifs', fail);
  const [ribFile = null] = await resolveFormUploads(ctx, formData, 'rib_file', fail);

  await getDb().prepare(
    `UPDATE remboursements
     SET demandeur = ?, prenom = ?, nom = ?, email = ?, rib_texte = ?,
         unite_id = ?, notes = ?, updated_at = ?
     WHERE id = ? AND group_id = ?`,
  ).run(
    `${prenom} ${nom}`.trim(),
    prenom,
    nom,
    email,
    ribTexte,
    uniteId,
    notes,
    new Date().toISOString(),
    id,
    ctx.groupId,
  );

  await reconcileLignes(id, resolvedLignes.map((l) => ({
    id: l.id,
    date_depense: l.date,
    amount_cents: l.amount_cents,
    nature: l.nature,
    type: l.type,
    distance_km_dixiemes: l.distance_km_dixiemes,
    taux_km_millicents: l.taux_km_millicents,
  })));

  for (const tv of newJustifs) {
    try {
      await attachTeleversement(ctx, tv, { entity_type: 'remboursement', entity_id: id });
    } catch (err) {
      logError('remboursements', 'Attach justif (edit) échoué', err);
    }
  }

  if (ribFile) {
    try {
      await attachTeleversement(ctx, ribFile, { entity_type: 'remboursement_rib', entity_id: id });
      await getDb()
        .prepare('UPDATE remboursements SET rib_file_path = ?, updated_at = ? WHERE id = ?')
        .run(ribFile.pathname, new Date().toISOString(), id);
    } catch (err) {
      logError('remboursements', 'Attach RIB file (edit) échoué', err);
    }
  }

  // Re-signature : les signatures précédentes portaient sur un autre contenu.
  // On les marque PÉRIMÉES (jamais de DELETE : une chaîne de signatures est une
  // preuve d'audit), puis on repart d'une chaîne neuve signée "demandeur".
  await supersedeSignatures('remboursement', id);

  // Le statut redescend avec les validations qu'il affirmait.
  if (resetStatusTo) {
    await getDb()
      .prepare('UPDATE remboursements SET status = ?, updated_at = ? WHERE id = ? AND group_id = ?')
      .run(resetStatusTo, new Date().toISOString(), id, ctx.groupId);
  }
  if (resettingRefused) {
    const meta = await captureClientMeta();
    const res = await applyRemboursementTransition(
      {
        groupId: ctx.groupId,
        role: ctx.role,
        userId: ctx.userId,
        email: ctx.email,
        name: ctx.name,
        scopeUniteIds: ctx.scopeUniteIds,
      },
      id,
      'a_traiter',
      { clientMeta: meta },
    );
    if (!res.ok) fail(res.message);
  }
  try {
    const meta = await captureClientMeta();
    await signAndRefreshRemboursementPdf({
      groupId: ctx.groupId,
      rbtId: id,
      signerRole: 'demandeur',
      signerUserId: rbt!.submitted_by_user_id,
      signerEmail: email,
      signerName: `${prenom} ${nom}`.trim(),
      ip: meta.ip,
      userAgent: meta.userAgent,
    });
  } catch (err) {
    logError('remboursements', 'Re-signature (edit) échouée', err);
  }

  revalidatePath(`/remboursements/${id}`);
  revalidatePath('/moi');
  revalidatePath('/remboursements');
  redirect(`/remboursements/${id}?edited=1`);
}

// Édition limitée post-validation : seulement notes + RIB texte. Pas
// de re-signature (les notes ne sont pas dans le hash canonique ; le
// RIB l'est mais on assume sa modification post-validation comme
// exception tracée par audit BDD).
export async function patchNotesAndRib(id: string, formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  const rbt = await getRemboursement({ groupId: ctx.groupId }, id);
  if (!rbt) redirect(`/remboursements/${id}?error=${encodeURIComponent('Demande introuvable.')}`);

  const isAdmin = ADMIN_ROLES.includes(ctx.role);
  const isOwner = !!rbt!.submitted_by_user_id && rbt!.submitted_by_user_id === ctx.userId;
  if (!isAdmin && !isOwner) {
    redirect(`/remboursements/${id}?error=${encodeURIComponent('Action non autorisée.')}`);
  }

  const notes = (formData.get('notes') as string | null)?.trim() || null;
  const ribTexte = (formData.get('rib_texte') as string | null)?.trim() || null;

  await getDb().prepare(
    'UPDATE remboursements SET notes = ?, rib_texte = ?, updated_at = ? WHERE id = ? AND group_id = ?',
  ).run(notes, ribTexte, new Date().toISOString(), id, ctx.groupId);

  revalidatePath(`/remboursements/${id}`);
  redirect(`/remboursements/${id}?patched=1`);
}
