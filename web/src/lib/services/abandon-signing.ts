// PAS de 'use server' — service partagé entre server actions et tools MCP.
//
// Abandon de frais (ticket #77) : la feuille est générée par Baloo depuis la
// déclaration et signée électroniquement, comme une demande de remboursement
// (ADR-022 / ADR-023). Ce module porte les règles communes à l'UI et au MCP :
// - déclarer = attestation sur l'honneur obligatoire + signature du donateur ;
// - modifier une déclaration à traiter = signatures précédentes périmées
//   (jamais supprimées) + nouvelle signature du donateur ;
// - chaque signature régénère la feuille PDF (entity_type 'abandon_feuille').

import { createHash } from 'node:crypto';
import { getDb } from '../db';
import {
  createAbandon,
  editAbandon,
  canEditAbandon,
  getAbandon,
  recordAbandonEvent,
  type Abandon,
  type CreateAbandonInput,
  type EditAbandonInput,
} from './abandons';
import {
  listSignatures,
  signDocument,
  supersedeSignatures,
  supersedeSignaturesExcept,
  type SignerRole,
} from './signatures';
import { attachJustificatif } from './justificatifs';
import { renderFeuilleAbandonPdf } from '../pdf/feuille-abandon';
import { logError } from '../log';
import { notifierAbandonResoumis } from './demande-notifications';

export const ABANDON_DOCUMENT_TYPE = 'abandon';

export interface ClientMeta {
  ip?: string | null;
  userAgent?: string | null;
}

// Celui qui agit (session UI ou token MCP).
export interface AbandonActor {
  groupId: string;
  userId: string | null;
  email: string;
  name: string | null;
  /** Rôle de l'acteur : seul le demandeur ou un trésorier / RG peut réviser. */
  role: string;
}

export class AbandonForbiddenError extends Error {
  constructor() {
    super('Seul le demandeur ou un trésorier / RG peut modifier cet abandon, tant qu’il est à traiter ou refusé.');
    this.name = 'AbandonForbiddenError';
  }
}

export class AbandonAttestationError extends Error {
  constructor() {
    super("L'attestation sur l'honneur de renonciation au remboursement est requise pour signer la déclaration.");
    this.name = 'AbandonAttestationError';
  }
}

// Hash des données métier signées (ADR-023 §2) : le statut et les champs de
// workflow (CERFA, envoi national, notes) en sont exclus.
export function computeAbandonHash(a: Abandon): string {
  const canonical = JSON.stringify({
    id: a.id,
    donateur: a.donateur,
    prenom: a.prenom,
    nom: a.nom,
    email: a.email,
    amount_cents: a.amount_cents,
    date_depense: a.date_depense,
    nature: a.nature,
    unite_id: a.unite_id,
    annee_fiscale: a.annee_fiscale,
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export async function renderFeuilleAbandonCourante(input: {
  groupId: string;
  abandonId: string;
  generatedAt: string;
}): Promise<Buffer> {
  const abandon = await getAbandon({ groupId: input.groupId }, input.abandonId);
  if (!abandon) throw new Error(`Abandon ${input.abandonId} introuvable.`);
  const groupRow = await getDb()
    .prepare('SELECT nom FROM groupes WHERE id = ?')
    .get<{ nom: string }>(input.groupId);
  return await renderFeuilleAbandonPdf({
    abandon,
    groupName: groupRow?.nom ?? 'le groupe',
    generatedAt: input.generatedAt,
    signatures: await listSignatures(ABANDON_DOCUMENT_TYPE, input.abandonId),
  });
}

export interface SignAbandonInput {
  groupId: string;
  abandonId: string;
  signerRole: SignerRole;
  signerUserId: string | null;
  signerEmail: string;
  signerName: string | null;
  clientMeta?: ClientMeta;
}

// Signe la déclaration puis régénère la feuille avec l'encart à jour.
export async function signAndRefreshAbandonPdf(input: SignAbandonInput): Promise<void> {
  const abandon = await getAbandon({ groupId: input.groupId }, input.abandonId);
  if (!abandon) throw new Error(`Abandon ${input.abandonId} introuvable.`);

  await signDocument({
    document_type: ABANDON_DOCUMENT_TYPE,
    document_id: input.abandonId,
    signer_role: input.signerRole,
    signer_user_id: input.signerUserId,
    signer_email: input.signerEmail,
    signer_name: input.signerName,
    data_hash: computeAbandonHash(abandon),
    ip: input.clientMeta?.ip ?? null,
    user_agent: input.clientMeta?.userAgent ?? null,
  });

  const pdf = await renderFeuilleAbandonCourante({
    groupId: input.groupId,
    abandonId: input.abandonId,
    generatedAt: new Date().toISOString().slice(0, 10),
  });
  await attachJustificatif(
    { groupId: input.groupId },
    {
      entity_type: 'abandon_feuille',
      entity_id: input.abandonId,
      filename: `feuille-abandon-${input.abandonId}.pdf`,
      content: pdf,
      mime_type: 'application/pdf',
    },
  );
}

// Réouverture d'un refus par un validateur : la validation d'avant le refus ne
// vaut plus (périmée, gardée pour l'audit), la signature du donateur reste, et
// la feuille est régénérée sans l'encart de validation.
export async function expireValidationSignaturesAndRefresh(
  groupId: string,
  abandonId: string,
): Promise<void> {
  const n = await supersedeSignaturesExcept(ABANDON_DOCUMENT_TYPE, abandonId, ['demandeur']);
  if (n === 0) return;
  const pdf = await renderFeuilleAbandonCourante({
    groupId,
    abandonId,
    generatedAt: new Date().toISOString().slice(0, 10),
  });
  await attachJustificatif(
    { groupId },
    {
      entity_type: 'abandon_feuille',
      entity_id: abandonId,
      filename: `feuille-abandon-${abandonId}.pdf`,
      content: pdf,
      mime_type: 'application/pdf',
    },
  );
}

// Le donateur signe : son identité est celle de la déclaration. Sans email
// saisi (saisie pour autrui), on garde l'email de celui qui a cliqué.
async function signAsDonateur(abandon: Abandon, actor: AbandonActor, clientMeta?: ClientMeta) {
  try {
    await signAndRefreshAbandonPdf({
      groupId: actor.groupId,
      abandonId: abandon.id,
      signerRole: 'demandeur',
      signerUserId: abandon.submitted_by_user_id,
      signerEmail: abandon.email || actor.email,
      signerName: [abandon.prenom, abandon.nom].filter(Boolean).join(' ') || abandon.donateur,
      clientMeta,
    });
  } catch (err) {
    logError('abandons', 'Signature donateur + génération feuille échouée', err);
  }
}

export interface DeclareAbandonInput extends CreateAbandonInput {
  // Case « J'atteste sur l'honneur… » cochée : c'est l'acte de signature.
  attestation: boolean;
}

export async function declareAbandon(
  actor: AbandonActor,
  input: DeclareAbandonInput,
  clientMeta?: ClientMeta,
): Promise<Abandon> {
  if (input.attestation !== true) throw new AbandonAttestationError();
  const created = await createAbandon({ groupId: actor.groupId }, input);
  const abandon = (await getAbandon({ groupId: actor.groupId }, created.id)) ?? created;
  await signAsDonateur(abandon, actor, clientMeta);
  return abandon;
}

// Modification d'une déclaration à traiter ou refusée : le contenu signé
// change, les signatures précédentes (donateur, validation) deviennent
// périmées (gardées pour l'audit) et le donateur re-signe. Une déclaration
// refusée repasse `a_traiter` (son refus et son motif restent dans
// l'historique) et les trésoriers sont prévenus qu'elle revient (#145).
// Retourne null si la déclaration n'est plus modifiable ; lève
// AbandonForbiddenError si l'acteur n'est ni le demandeur ni trésorier / RG.
export async function reviseAbandon(
  actor: AbandonActor,
  id: string,
  fields: EditAbandonInput,
  opts: { attestation: boolean; clientMeta?: ClientMeta; appUrl?: string },
): Promise<Abandon | null> {
  if (opts.attestation !== true) throw new AbandonAttestationError();
  const existing = await getAbandon({ groupId: actor.groupId }, id);
  if (!existing) return null;
  const isAdmin = actor.role === 'tresorier' || actor.role === 'RG';
  const isOwner = !!existing.submitted_by_user_id && existing.submitted_by_user_id === actor.userId;
  if (!isAdmin && !isOwner) throw new AbandonForbiddenError();
  if (!canEditAbandon(existing.status, { isAdmin, isOwner })) return null;

  const wasRefused = existing.status === 'refuse';
  const updated = await editAbandon({ groupId: actor.groupId }, id, fields);
  if (!updated) return null;
  await supersedeSignatures(ABANDON_DOCUMENT_TYPE, id);
  if (wasRefused) {
    await recordAbandonEvent(id, 'resoumis', {
      motif: existing.motif_refus,
      acteurUserId: actor.userId,
    });
  }
  await signAsDonateur(updated, actor, opts.clientMeta);
  if (wasRefused) {
    await notifierAbandonResoumis(
      { groupId: actor.groupId, email: actor.email },
      { ...updated, motif_refus: existing.motif_refus },
      opts.appUrl,
    );
  }
  return updated;
}
