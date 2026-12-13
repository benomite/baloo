// Orchestration : signer une demande de remboursement et régénérer le
// PDF feuille avec l'encart Signatures à jour. Centralisé ici pour
// éviter de dupliquer la logique entre la création (signature
// demandeur) et les transitions (signatures trésorier / RG).

import { getDb } from '../db';
import {
  computeRemboursementHash,
  getRemboursement,
  listLignes,
} from './remboursements';
import {
  signDocument,
  listSignatures,
  supersedeSignaturesExcept,
  type SignerRole,
} from './signatures';
import { attachJustificatif } from './justificatifs';
import { renderFeuilleRemboursementPdf } from '../pdf/feuille-remboursement';

interface SignAndRefreshInput {
  groupId: string;
  rbtId: string;
  signerRole: SignerRole;
  signerUserId: string | null;
  signerEmail: string;
  signerName: string | null;
  ip: string | null;
  userAgent: string | null;
}

export async function signAndRefreshRemboursementPdf(input: SignAndRefreshInput): Promise<void> {
  const rbt = await getRemboursement({ groupId: input.groupId }, input.rbtId);
  if (!rbt) throw new Error(`Remboursement ${input.rbtId} introuvable.`);

  const lignes = await listLignes(input.rbtId);
  const dataHash = computeRemboursementHash(rbt, lignes);

  await signDocument({
    document_type: 'remboursement',
    document_id: input.rbtId,
    signer_role: input.signerRole,
    signer_user_id: input.signerUserId,
    signer_email: input.signerEmail,
    signer_name: input.signerName,
    data_hash: dataHash,
    ip: input.ip,
    user_agent: input.userAgent,
  });

  // Régénère le PDF avec l'encart Signatures à jour.
  const pdfBuffer = await renderFeuilleRemboursementCourante({
    groupId: input.groupId,
    rbtId: input.rbtId,
    submittedAt: new Date().toISOString().slice(0, 10),
  });
  await attachJustificatif(
    { groupId: input.groupId },
    {
      entity_type: 'remboursement_feuille',
      entity_id: input.rbtId,
      filename: `feuille-${input.rbtId}.pdf`,
      content: pdfBuffer,
      mime_type: 'application/pdf',
    },
  );
}

// Réouverture d'un refus (#144) : la validation trésorier/RG d'avant le refus
// ne vaut plus (périmée, gardée pour l'audit), la signature du demandeur reste,
// et la feuille est régénérée sans l'encart de validation.
export async function expireValidationSignaturesAndRefresh(
  groupId: string,
  rbtId: string,
): Promise<void> {
  const n = await supersedeSignaturesExcept('remboursement', rbtId, ['demandeur']);
  if (n === 0) return;
  const pdf = await renderFeuilleRemboursementCourante({
    groupId,
    rbtId,
    submittedAt: new Date().toISOString().slice(0, 10),
  });
  await attachJustificatif(
    { groupId },
    {
      entity_type: 'remboursement_feuille',
      entity_id: rbtId,
      filename: `feuille-${rbtId}.pdf`,
      content: pdf,
      mime_type: 'application/pdf',
    },
  );
}

// Rend la feuille d'une demande telle qu'elle est en base : la demande, ses
// lignes et sa chaîne de signatures COURANTE (les périmées n'y figurent pas,
// cf. `supersedeSignatures`). Source unique du rendu, partagée par la
// signature ci-dessus et par la copie d'archive (`export/feuilles.ts`, qui
// seule passe `masquerCoordonneesBancaires`).
export async function renderFeuilleRemboursementCourante(input: {
  groupId: string;
  rbtId: string;
  submittedAt: string;
  masquerCoordonneesBancaires?: boolean;
}): Promise<Buffer> {
  const rbt = await getRemboursement({ groupId: input.groupId }, input.rbtId);
  if (!rbt) throw new Error(`Remboursement ${input.rbtId} introuvable.`);
  const lignes = await listLignes(input.rbtId);
  const groupRow = await getDb()
    .prepare('SELECT nom FROM groupes WHERE id = ?')
    .get<{ nom: string }>(input.groupId);
  const allSigs = await listSignatures('remboursement', input.rbtId);
  return await renderFeuilleRemboursementPdf({
    rbt,
    lignes,
    groupName: groupRow?.nom ?? 'le groupe',
    submittedAt: input.submittedAt,
    signatures: allSigs,
    masquerCoordonneesBancaires: input.masquerCoordonneesBancaires,
  });
}
