import { getDb } from '../db';
import { ADMIN_ROLES } from '../auth/access';
import { sendRelanceJustifEmail } from '../email/relance';

// Service partagé action app (`sendRelance`) ↔ tool MCP (`send_relance_justificatif`) — #88.
// Mêmes rôles (tresorier / RG), mêmes validations, même email.

export class RelanceError extends Error {}

interface EcritureRow {
  id: string;
  description: string;
  amount_cents: number;
  type: 'depense' | 'recette';
  date_ecriture: string;
}

export interface RelanceContext {
  groupId: string;
  role: string;
  /** Nom de l'expéditeur affiché dans le mail ; null → « Le trésorier du groupe ». */
  inviterName: string | null;
}

export interface RelanceInput {
  ecritureId: string;
  destinataire: string;
  message?: string | null;
  /** URL publique de l'app pour le lien du mail. Jamais localhost côté MCP. */
  appUrl: string;
}

export const RELANCE_FORBIDDEN_MESSAGE = 'Action réservée aux trésoriers / RG.';

// URL de prod depuis l'environnement (sans requête HTTP). Refuse localhost :
// un lien localhost envoyé par mail serait inutilisable.
export function resolveProductionAppUrl(): string {
  const url = process.env.AUTH_URL || process.env.NEXTAUTH_URL;
  if (!url) {
    throw new RelanceError("URL de l'application inconnue (AUTH_URL non défini) : relance non envoyée.");
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(url)) {
    throw new RelanceError('AUTH_URL pointe sur localhost : relance non envoyée.');
  }
  return url;
}

export async function sendRelanceJustificatif(
  ctx: RelanceContext,
  input: RelanceInput,
): Promise<{ destinataire: string }> {
  if (!(ADMIN_ROLES as readonly string[]).includes(ctx.role)) {
    throw new RelanceError(RELANCE_FORBIDDEN_MESSAGE);
  }
  const ecritureId = input.ecritureId.trim();
  const destinataire = input.destinataire.trim();
  const customMessage = input.message?.trim() || null;

  if (!ecritureId || !destinataire) throw new RelanceError('Email destinataire requis.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(destinataire)) {
    throw new RelanceError('Email destinataire invalide.');
  }

  const ecriture = await getDb()
    .prepare(
      'SELECT id, description, amount_cents, type, date_ecriture FROM ecritures WHERE id = ? AND group_id = ?',
    )
    .get<EcritureRow>(ecritureId, ctx.groupId);
  if (!ecriture) throw new RelanceError('Écriture introuvable.');

  await sendRelanceJustifEmail({
    to: destinataire,
    ecritureDescription: ecriture.description,
    ecritureAmountCents: ecriture.amount_cents,
    ecritureType: ecriture.type,
    ecritureDate: ecriture.date_ecriture,
    inviterName: ctx.inviterName,
    appUrl: input.appUrl,
    customMessage,
  });
  return { destinataire };
}
