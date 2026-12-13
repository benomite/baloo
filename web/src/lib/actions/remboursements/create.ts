'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { getCurrentContext } from '../../context';
import { resolveScopedUnite } from '../../scope';
import { getDb } from '../../db';
import { attachTeleversement } from '../../services/justif-televersements';
import { createDemandeRemboursement } from '../../services/remboursement-demande';
import { logError } from '../../log';
import {
  captureClientMeta,
  deriveAppUrl,
  FormValidationError,
  parseIdentiteFromForm,
  parseLignesFromForm,
  resolveFormUploads,
  runFormAction,
  type RembFormState,
} from './_helpers';

// Helper interne. Retourne l'id de la demande créée. En cas d'erreur de
// validation, lève `FormValidationError` (capturée par la server action,
// convertie en `{ error }` sans recharger la page). La création elle-même
// (lignes, pièces, signature, feuille PDF, notif) est partagée avec le MCP :
// `createDemandeRemboursement`.
async function createRemboursementFromForm(
  formData: FormData,
  ctx: {
    groupId: string;
    userId: string;
    email: string;
    scopeUniteIds: string[];
    name: string | null;
    role: string;
  },
): Promise<string> {
  const fail = (msg: string): never => {
    throw new FormValidationError(msg);
  };

  const { prenom, nom, email } = parseIdentiteFromForm(formData, fail);
  const lignes = parseLignesFromForm(formData, fail);

  // Fichiers déjà téléversés par le navigateur : on ne reçoit que des
  // références, vérifiées (propriétaire / taille / extension / MIME) avant
  // tout INSERT pour ne pas laisser de demande orpheline si l'une est
  // refusée.
  const justifs = await resolveFormUploads(ctx, formData, 'justifs', fail);
  if (justifs.length === 0) fail('Au moins un justificatif (photo / PDF) est requis.');

  const [ribFile = null] = await resolveFormUploads(ctx, formData, 'rib_file', fail);
  const ribTexte = (formData.get('rib_texte') as string | null)?.trim() || null;

  const uniteIdRaw = (formData.get('unite_id') as string | null)?.trim() || null;
  let uniteId: string | null;
  try {
    uniteId = resolveScopedUnite(ctx.scopeUniteIds, uniteIdRaw);
  } catch (e) {
    throw new FormValidationError(e instanceof Error ? e.message : 'Unité invalide.');
  }

  let created;
  try {
    created = await createDemandeRemboursement(ctx, {
      prenom,
      nom,
      email,
      rib_texte: ribTexte,
      unite_id: uniteId,
      notes: (formData.get('notes') as string | null)?.trim() || null,
      lignes,
      // La demande est rattachée au user connecté : elle apparaît dans
      // « Mes demandes » sur la home.
      owner: { userId: ctx.userId, role: ctx.role },
      clientMeta: await captureClientMeta(),
      appUrl: await deriveAppUrl(),
      attachPieces: async (rbtId) => {
        for (const tv of justifs) {
          try {
            await attachTeleversement(ctx, tv, { entity_type: 'remboursement', entity_id: rbtId });
          } catch (err) {
            logError('remboursements', 'Attach justif échoué', err);
          }
        }
        if (ribFile) {
          try {
            await attachTeleversement(ctx, ribFile, { entity_type: 'remboursement_rib', entity_id: rbtId });
            await getDb()
              .prepare('UPDATE remboursements SET rib_file_path = ?, updated_at = ? WHERE id = ?')
              .run(ribFile.pathname, new Date().toISOString(), rbtId);
          } catch (err) {
            logError('remboursements', 'Attach RIB file échoué', err);
          }
        }
      },
    });
  } catch (err) {
    fail(err instanceof Error ? err.message : String(err));
    return null as never;
  }

  return created.id;
}

// Formulaire unifié de création (depuis /remboursements/nouveau).
// Accessible à tous les rôles qui peuvent soumettre (dont `membre`).
// Le demandeur (prenom/nom/email) est lu depuis formData — la page
// préremplie les champs avec l'utilisateur connecté, mais chacun peut
// les modifier.
export async function createRemboursement(
  _prevState: RembFormState,
  formData: FormData,
): Promise<RembFormState> {
  return runFormAction(async () => {
    const ctx = await getCurrentContext();
    // `membre` = rôle unifié autorisé ; `equipier`/`parent` tolérés en legacy.
    if (!['tresorier', 'RG', 'chef', 'membre', 'equipier', 'parent'].includes(ctx.role)) {
      throw new FormValidationError('Action non autorisée pour ton rôle.');
    }

    const rbtId = await createRemboursementFromForm(formData, ctx);

    revalidatePath('/');
    revalidatePath('/remboursements');
    redirect('/remboursements?rbt_created=' + encodeURIComponent(rbtId));
  });
}
