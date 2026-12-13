'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { resolveAppUrl } from '../app-url';
import { getCurrentContext } from '../context';
import { resolveScopedUnite } from '../scope';
import { getDb } from '../db';
import {
  canEditAbandon,
  getAbandon,
  updateAbandon as updateAbandonService,
  type AbandonStatus,
  type EditAbandonInput,
} from '../services/abandons';
import { applyAbandonTransition } from '../services/abandon-transition';
import {
  AbandonAttestationError,
  declareAbandon,
  reviseAbandon,
} from '../services/abandon-signing';
import { captureClientMeta } from './remboursements/_helpers';
import { JustificatifValidationError } from '../services/justificatifs';
import {
  attachTeleversement,
  resolveTeleversementsFromForm,
  type Televersement,
  type TeleversementOwner,
} from '../services/justif-televersements';
import { parseAmount } from '../format';
import { sendAbandonCreatedEmail } from '../email/abandon';
import { currentTimestamp } from '../ids';
import { requireCanSubmit } from '@/lib/auth/access';

const ADMIN_ROLES = ['tresorier', 'RG'];

const deriveAppUrl = resolveAppUrl;

async function listAdminEmails(groupId: string): Promise<string[]> {
  const rows = await getDb()
    .prepare(
      "SELECT email FROM users WHERE group_id = ? AND statut = 'actif' AND role IN ('tresorier', 'RG')",
    )
    .all<{ email: string }>(groupId);
  return rows.map((r) => r.email);
}

// Champs métier du formulaire abandon, communs à la création et à l'édition.
// Redirige vers `errorPath` avec le message si une saisie est invalide.
function readAbandonFields(
  formData: FormData,
  errorPath: string,
  scopeUniteIds: string[],
): EditAbandonInput {
  const fail = (msg: string): never =>
    redirect(`${errorPath}?error=` + encodeURIComponent(msg));

  const prenom = ((formData.get('prenom') as string | null)?.trim()) ?? '';
  const nom = ((formData.get('nom') as string | null)?.trim()) ?? '';
  const email = ((formData.get('email') as string | null)?.trim()) ?? '';
  const nature = ((formData.get('nature') as string | null)?.trim()) ?? '';
  const dateDepense = (formData.get('date_depense') as string | null) ?? '';
  const amountRaw = (formData.get('montant') as string | null)?.trim() ?? '';

  if (!prenom || !nom) fail('Prénom et nom du donateur requis.');
  if (!nature) fail('Nature de la dépense requise.');
  if (!dateDepense) fail('Date requise.');
  let amount_cents = 0;
  try {
    amount_cents = parseAmount(amountRaw);
  } catch {
    fail(`Montant invalide : "${amountRaw}".`);
  }
  let unite_id: string | null = null;
  try {
    unite_id = resolveScopedUnite(
      scopeUniteIds,
      (formData.get('unite_id') as string | null) || null,
    );
  } catch (err) {
    fail(err instanceof Error ? err.message : 'Unité invalide.');
  }

  return {
    donateur: `${prenom} ${nom}`,
    prenom,
    nom,
    email: email || null,
    amount_cents,
    date_depense: dateDepense,
    nature,
    unite_id,
    // Annee fiscale = annee de la date de la depense (format YYYY).
    annee_fiscale: dateDepense.slice(0, 4),
    notes: (formData.get('notes') as string | null)?.trim() || null,
  };
}

// Justifs optionnels (rattrapage d'historique : on saisit pour ne pas perdre
// l'info, on attache apres). La feuille, elle, est generee et signee par
// Baloo (ticket #77) : plus rien a telecharger ni a scanner. Les fichiers
// sont deja televerses par le navigateur (ticket #28) : on resout leurs
// references (proprietaire / taille / mime) avant toute ecriture en BDD.
type AbandonFiles = { justifs: Televersement[] };

async function readAbandonFiles(
  owner: TeleversementOwner,
  formData: FormData,
  errorPath: string,
): Promise<AbandonFiles> {
  try {
    const justifs = await resolveTeleversementsFromForm(owner, formData, 'justifs');
    return { justifs };
  } catch (err) {
    if (err instanceof JustificatifValidationError) {
      redirect(`${errorPath}?error=` + encodeURIComponent(err.message));
    }
    throw err;
  }
}

// Case « J'atteste sur l'honneur… » du formulaire : c'est l'acte de signature.
function readAttestation(formData: FormData): boolean {
  return formData.get('attestation') === 'on';
}

async function attachAbandonFiles(
  owner: TeleversementOwner,
  abandonId: string,
  files: AbandonFiles,
): Promise<void> {
  // Si l'attache echoue on log mais on ne bloque pas — la demande est
  // enregistree, on pourra rajouter la piece depuis l'edition.
  try {
    for (const j of files.justifs) {
      await attachTeleversement(owner, j, { entity_type: 'abandon', entity_id: abandonId });
    }
  } catch (err) {
    console.error('[abandons] Attache fichiers echouee :', err);
  }
}

// Saisie d'un abandon depuis le formulaire unifie /abandons/nouveau.
// L'identite du donateur est lue dans le formData (champs prenom/nom/email),
// prepopulee cote serveur avec le user connecte mais modifiable dans le form.
// Roles autorises : tous ceux qui peuvent soumettre (cf. SUBMIT_ROLES, dont
// `membre`). La feuille est generee depuis la saisie et signee par le
// donateur (attestation cochee) ; les justifs sont optionnels — le cas admin
// (rattrapage d'historique) n'a pas toujours les docs.
export async function createAbandon(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  requireCanSubmit(ctx.role);

  const errorPath = '/abandons/nouveau';
  const fields = readAbandonFields(formData, errorPath, ctx.scopeUniteIds);
  const attestation = readAttestation(formData);
  if (!attestation) {
    redirect(`${errorPath}?error=` + encodeURIComponent(new AbandonAttestationError().message));
  }
  const { justifs } = await readAbandonFiles(ctx, formData, errorPath);

  let created;
  try {
    created = await declareAbandon(
      { groupId: ctx.groupId, userId: ctx.userId, email: ctx.email, name: ctx.name },
      {
        ...fields,
        attestation,
        // Le user connecte a soumis la demande (meme si le donateur designe
        // est une autre personne — cas admin saisie pour autrui).
        submitted_by_user_id: ctx.userId,
      },
      await captureClientMeta(),
    );
  } catch (err) {
    redirect(
      '/abandons/nouveau?error=' +
        encodeURIComponent(err instanceof Error ? err.message : String(err)),
    );
  }

  await attachAbandonFiles(ctx, created.id, { justifs });

  // Notif admins (hors le declarant lui-meme s'il est deja admin).
  const admins = (await listAdminEmails(ctx.groupId)).filter((e) => e !== ctx.email);
  if (admins.length > 0) {
    try {
      await sendAbandonCreatedEmail({
        to: admins,
        abandonId: created.id,
        donateur: created.donateur,
        natureDescription: created.nature,
        amountCents: created.amount_cents,
        dateDepense: created.date_depense,
        appUrl: await deriveAppUrl(),
      });
    } catch (err) {
      console.error('[abandons] Notif admins echouee :', err);
    }
  }

  revalidatePath('/');
  revalidatePath('/abandons');
  redirect('/abandons?abandon_created=' + encodeURIComponent(created.id));
}

// Édition d'une demande encore `a_traiter` (demandeur ou admin) : champs
// métier + ajout de pièces. Les pièces déjà attachées sont conservées —
// les nouveaux fichiers s'ajoutent.
export async function updateAbandon(id: string, formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  const errorPath = `/abandons/${id}/edit`;

  const existing = await getAbandon({ groupId: ctx.groupId }, id);
  if (!existing) {
    redirect('/abandons?error=' + encodeURIComponent('Demande introuvable.'));
  }
  const isAdmin = ADMIN_ROLES.includes(ctx.role);
  const isOwner =
    !!existing.submitted_by_user_id && existing.submitted_by_user_id === ctx.userId;
  if (!canEditAbandon(existing.status, { isAdmin, isOwner })) {
    redirect(
      `/abandons/${id}?error=` +
        encodeURIComponent('Cette demande n’est plus modifiable (elle n’est plus à traiter).'),
    );
  }

  const fields = readAbandonFields(formData, errorPath, ctx.scopeUniteIds);
  const attestation = readAttestation(formData);
  if (!attestation) {
    redirect(`${errorPath}?error=` + encodeURIComponent(new AbandonAttestationError().message));
  }
  const files = await readAbandonFiles(ctx, formData, errorPath);

  // Le contenu signe change : signatures precedentes perimees, le donateur
  // re-signe et la feuille est regeneree.
  const updated = await reviseAbandon(
    { groupId: ctx.groupId, userId: ctx.userId, email: ctx.email, name: ctx.name },
    id,
    fields,
    { attestation, clientMeta: await captureClientMeta() },
  );
  if (!updated) {
    redirect(
      `/abandons/${id}?error=` +
        encodeURIComponent('La demande a changé de statut entre-temps, modification non enregistrée.'),
    );
  }

  await attachAbandonFiles(ctx, id, files);

  revalidatePath('/');
  revalidatePath('/abandons');
  revalidatePath(`/abandons/${id}`);
  redirect(`/abandons/${id}?updated=1`);
}

async function transitionAbandon(
  id: string,
  newStatus: AbandonStatus,
  opts: { motif?: string; sentToNationalAt?: string | null } = {},
): Promise<void> {
  const ctx = await getCurrentContext();

  const result = await applyAbandonTransition(
    { groupId: ctx.groupId, role: ctx.role, userId: ctx.userId, email: ctx.email, name: ctx.name },
    id,
    newStatus,
    {
      motif: opts.motif,
      sentToNationalAt: opts.sentToNationalAt,
      clientMeta: await captureClientMeta(),
    },
  );

  if (!result.ok) {
    switch (result.reason) {
      case 'not_found':
        redirect('/abandons?error=' + encodeURIComponent(result.message));
        break;
      default:
        redirect(`/abandons/${id}?error=` + encodeURIComponent(result.message));
    }
  }

  revalidatePath('/abandons');
  revalidatePath(`/abandons/${id}`);
  redirect(`/abandons/${id}?updated=1`);
}

export async function validateAbandon(id: string): Promise<void> {
  await transitionAbandon(id, 'valide');
}

export async function refuseAbandon(id: string, formData: FormData): Promise<void> {
  const motif = ((formData.get('motif') as string | null)?.trim()) ?? '';
  if (!motif) {
    redirect(
      `/abandons/${id}?error=` + encodeURIComponent('Motif de refus requis.'),
    );
  }
  await transitionAbandon(id, 'refuse', { motif });
}

export async function markAbandonSentToNational(id: string): Promise<void> {
  await transitionAbandon(id, 'envoye_national', { sentToNationalAt: currentTimestamp() });
}

// Inchangé côté API : continue de fonctionner depuis la liste avec un
// FormData, mais on ajoute aussi une variante directe `id, value` pour
// la page détail.
export async function toggleCerfaEmis(formData: FormData): Promise<void> {
  const ctx = await getCurrentContext();
  if (!ADMIN_ROLES.includes(ctx.role)) {
    redirect('/abandons?error=' + encodeURIComponent('Action réservée aux trésoriers / RG.'));
  }
  const id = formData.get('id') as string | null;
  const cerfa = (formData.get('cerfa_emis') as string | null) === '1';
  if (!id) {
    redirect('/abandons?error=' + encodeURIComponent('ID requis.'));
  }
  await updateAbandonService(
    { groupId: ctx.groupId },
    id,
    {
      cerfa_emis: cerfa,
      cerfa_emis_at: cerfa ? currentTimestamp() : null,
    },
  );
  revalidatePath('/abandons');
  revalidatePath(`/abandons/${id}`);
}

export async function setCerfaEmis(id: string, value: boolean): Promise<void> {
  const ctx = await getCurrentContext();
  if (!ADMIN_ROLES.includes(ctx.role)) {
    redirect(
      `/abandons/${id}?error=` + encodeURIComponent('Action réservée aux trésoriers / RG.'),
    );
  }
  await updateAbandonService(
    { groupId: ctx.groupId },
    id,
    {
      cerfa_emis: value,
      cerfa_emis_at: value ? currentTimestamp() : null,
    },
  );
  revalidatePath('/abandons');
  revalidatePath(`/abandons/${id}`);
  redirect(`/abandons/${id}?updated=1`);
}
