// Notification « nouvel abandon de frais » aux trésoriers / RG, la même
// depuis l'app et depuis le MCP. Best-effort : une erreur d'envoi est
// loguée, la déclaration reste enregistrée.
//
// PAS de 'use server' — cf. AGENTS.md §'use server' ≠ helpers serveur.

import { getDb } from '../db';
import { sendAbandonCreatedEmail } from '../email/abandon';
import { resolveAppUrl } from '../app-url';
import { logError } from '../log';
import type { Abandon } from './abandons';

async function listAdminEmails(groupId: string): Promise<string[]> {
  const rows = await getDb()
    .prepare(
      "SELECT email FROM users WHERE group_id = ? AND statut = 'actif' AND role IN ('tresorier', 'RG')",
    )
    .all<{ email: string }>(groupId);
  return rows.map((r) => r.email);
}

export async function notifierAbandonCree(
  acteur: { groupId: string; email: string },
  abandon: Pick<Abandon, 'id' | 'donateur' | 'nature' | 'amount_cents' | 'date_depense'>,
  appUrl?: string,
): Promise<void> {
  // Hors le déclarant lui-même s'il est déjà admin.
  const admins = (await listAdminEmails(acteur.groupId)).filter((e) => e !== acteur.email);
  if (admins.length === 0) return;
  try {
    await sendAbandonCreatedEmail({
      to: admins,
      abandonId: abandon.id,
      donateur: abandon.donateur,
      natureDescription: abandon.nature,
      amountCents: abandon.amount_cents,
      dateDepense: abandon.date_depense,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  } catch (err) {
    logError('abandons', 'Notif admins échouée', err);
  }
}
