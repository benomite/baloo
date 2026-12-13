// Qui est prévenu, et de quoi, sur les demandes des membres : dépôts de
// justificatifs, remboursements, abandons de frais (#73). Ce sont les
// SERVICES qui appellent ces fonctions — pas les écrans ni les tools MCP —
// pour que l'app et le MCP notifient exactement pareil.
//
// Règles :
//   - création (dépôt, remboursement, abandon) : les trésoriers actifs du
//     groupe, sauf la personne qui saisit — y compris quand un admin saisit
//     pour quelqu'un d'autre. Les RG ne sont pas prévenus des créations
//     (choix produit 2026-07-04) : ils le sont quand leur contresignature
//     est attendue ;
//   - suites (rejet / rapprochement d'un dépôt, décisions sur un abandon) :
//     le compte qui a soumis la demande, sauf s'il est l'auteur de l'action.
//
// Best-effort : une erreur d'envoi est loguée, l'action reste enregistrée.
// PAS de 'use server' — cf. AGENTS.md §'use server' ≠ helpers serveur.

import { getDb } from '../db';
import { resolveAppUrl } from '../app-url';
import { logError } from '../log';
import {
  sendDepotCreatedEmail,
  sendDepotRattacheEmail,
  sendDepotRejeteEmail,
  sendDepotResoumisEmail,
} from '../email/depot';
import {
  sendAbandonCreatedEmail,
  sendAbandonResoumisEmail,
  sendAbandonSuiteEmail,
  type AbandonEvenement,
} from '../email/abandon';
import {
  sendRemboursementAContresignerEmail,
  sendRemboursementCreatedEmail,
  sendRemboursementRessoumisEmail,
} from '../email/remboursement';

type Db = Pick<ReturnType<typeof getDb>, 'prepare'>;

// Emails des TRÉSORIERS actifs du groupe donné. Le filtre `group_id = ?`
// garantit l'isolation multi-tenant. `db` injectable pour les tests.
export async function listTresorierEmails(groupId: string, db: Db = getDb()): Promise<string[]> {
  const rows = await db
    .prepare(
      "SELECT email FROM users WHERE group_id = ? AND statut = 'actif' AND role = 'tresorier'",
    )
    .all<{ email: string }>(groupId);
  return rows.map((r) => r.email);
}

/** Destinataires de la notification de création, la même pour toutes les demandes. */
export async function destinatairesCreation(
  groupId: string,
  acteurEmail: string | null | undefined,
): Promise<string[]> {
  const acteur = acteurEmail?.trim().toLowerCase() ?? '';
  return (await listTresorierEmails(groupId)).filter((e) => e.toLowerCase() !== acteur);
}

async function listRgEmails(groupId: string): Promise<string[]> {
  const rows = await getDb()
    .prepare("SELECT email FROM users WHERE group_id = ? AND statut = 'actif' AND role = 'RG'")
    .all<{ email: string }>(groupId);
  return rows.map((r) => r.email);
}

// Le compte qui a soumis la demande, s'il n'est pas l'auteur de l'action.
async function demandeurAPrevenir(
  submittedByUserId: string | null | undefined,
  acteurUserId: string | null | undefined,
): Promise<{ email: string; nom_affichage: string | null } | null> {
  if (!submittedByUserId || submittedByUserId === acteurUserId) return null;
  const row = await getDb()
    .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
    .get<{ email: string; nom_affichage: string | null }>(submittedByUserId);
  return row?.email ? row : null;
}

async function bestEffort(scope: string, what: string, send: () => Promise<void>): Promise<void> {
  try {
    await send();
  } catch (err) {
    logError(scope, what, err);
  }
}

// === Créations ===

// Le dépôt est saisi par son déposeur (submitted_by_user_id) : c'est lui
// l'acteur.
export async function notifierDepotCree(
  depot: {
    id: string;
    group_id: string;
    submitted_by_user_id: string;
    titre: string;
    amount_cents: number | null;
    date_estimee: string | null;
  },
  appUrl?: string,
): Promise<void> {
  await bestEffort('depots', 'Notif trésoriers (nouveau dépôt) échouée', async () => {
    const deposeur = await getDb()
      .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
      .get<{ email: string; nom_affichage: string | null }>(depot.submitted_by_user_id);
    const to = await destinatairesCreation(depot.group_id, deposeur?.email);
    if (to.length === 0) return;
    await sendDepotCreatedEmail({
      to,
      depotId: depot.id,
      titre: depot.titre,
      deposeur: deposeur?.nom_affichage || deposeur?.email || 'un membre du groupe',
      amountCents: depot.amount_cents,
      dateEstimee: depot.date_estimee,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

export async function notifierRemboursementCree(
  acteur: { groupId: string; email: string },
  rbt: {
    id: string;
    demandeur: string;
    natureDescription: string;
    amount_cents: number;
    date_depense: string;
  },
  appUrl?: string,
): Promise<void> {
  await bestEffort('remboursements', 'Notif trésoriers (nouvelle demande) échouée', async () => {
    const to = await destinatairesCreation(acteur.groupId, acteur.email);
    if (to.length === 0) return;
    await sendRemboursementCreatedEmail({
      to,
      rbtId: rbt.id,
      demandeur: rbt.demandeur,
      natureDescription: rbt.natureDescription,
      amountCents: rbt.amount_cents,
      dateDepense: rbt.date_depense,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

export async function notifierAbandonCree(
  acteur: { groupId: string; email: string },
  abandon: {
    id: string;
    donateur: string;
    nature: string;
    amount_cents: number;
    date_depense: string;
  },
  appUrl?: string,
): Promise<void> {
  await bestEffort('abandons', 'Notif trésoriers (nouvel abandon) échouée', async () => {
    const to = await destinatairesCreation(acteur.groupId, acteur.email);
    if (to.length === 0) return;
    await sendAbandonCreatedEmail({
      to,
      abandonId: abandon.id,
      donateur: abandon.donateur,
      natureDescription: abandon.nature,
      amountCents: abandon.amount_cents,
      dateDepense: abandon.date_depense,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

/** Un abandon refusé revient corrigé : les trésoriers, sauf celui qui le renvoie. */
export async function notifierAbandonResoumis(
  acteur: { groupId: string; email: string },
  abandon: {
    id: string;
    donateur: string;
    nature: string;
    amount_cents: number;
    motif_refus: string | null;
  },
  appUrl?: string,
): Promise<void> {
  await bestEffort('abandons', 'Notif trésoriers (abandon resoumis) échouée', async () => {
    const to = await destinatairesCreation(acteur.groupId, acteur.email);
    if (to.length === 0) return;
    await sendAbandonResoumisEmail({
      to,
      abandonId: abandon.id,
      donateur: abandon.donateur,
      natureDescription: abandon.nature,
      amountCents: abandon.amount_cents,
      motifPrecedent: abandon.motif_refus,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

// === Suites ===

type DepotNotifie = {
  id: string;
  titre: string;
  submitted_by_user_id: string;
  motif_rejet: string | null;
};

export async function notifierDepotRejete(
  acteurUserId: string | null | undefined,
  depot: DepotNotifie,
  appUrl?: string,
): Promise<void> {
  await bestEffort('depots', 'Notif déposeur (rejet) échouée', async () => {
    const dest = await demandeurAPrevenir(depot.submitted_by_user_id, acteurUserId);
    if (!dest) return;
    await sendDepotRejeteEmail({
      to: dest.email,
      invitedName: dest.nom_affichage,
      depotId: depot.id,
      titre: depot.titre,
      motif: depot.motif_rejet ?? '— non précisé.',
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

/** Un dépôt rejeté est corrigé et resoumis : les trésoriers actifs, sauf l'auteur. */
export async function notifierDepotResoumis(
  acteurUserId: string,
  depot: {
    id: string;
    group_id: string;
    titre: string;
    amount_cents: number | null;
    submitted_by_user_id: string;
  },
  ancienMotif: string | null,
  appUrl?: string,
): Promise<void> {
  await bestEffort('depots', 'Notif trésoriers (dépôt resoumis) échouée', async () => {
    const acteur = await getDb()
      .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
      .get<{ email: string; nom_affichage: string | null }>(acteurUserId);
    const to = await destinatairesCreation(depot.group_id, acteur?.email);
    if (to.length === 0) return;
    const deposeur =
      depot.submitted_by_user_id === acteurUserId
        ? acteur
        : await getDb()
            .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
            .get<{ email: string; nom_affichage: string | null }>(depot.submitted_by_user_id);
    await sendDepotResoumisEmail({
      to,
      depotId: depot.id,
      titre: depot.titre,
      deposeur: deposeur?.nom_affichage || deposeur?.email || 'un membre du groupe',
      amountCents: depot.amount_cents,
      ancienMotif,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

/** Acteur absent (`null`) = rapprochement automatique : le déposeur est prévenu. */
export async function notifierDepotRattache(
  acteurUserId: string | null | undefined,
  depot: DepotNotifie,
  cible: { type: 'ecriture' | 'remboursement'; id: string },
  appUrl?: string,
): Promise<void> {
  await bestEffort('depots', 'Notif déposeur (rapprochement) échouée', async () => {
    const dest = await demandeurAPrevenir(depot.submitted_by_user_id, acteurUserId);
    if (!dest) return;
    await sendDepotRattacheEmail({
      to: dest.email,
      invitedName: dest.nom_affichage,
      depotId: depot.id,
      titre: depot.titre,
      cible,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

export async function notifierAbandonSuite(
  acteurUserId: string,
  abandon: {
    id: string;
    nature: string;
    amount_cents: number;
    motif_refus: string | null;
    submitted_by_user_id: string | null;
  },
  evenement: AbandonEvenement,
  appUrl?: string,
): Promise<void> {
  await bestEffort('abandons', 'Notif demandeur échouée', async () => {
    const dest = await demandeurAPrevenir(abandon.submitted_by_user_id, acteurUserId);
    if (!dest) return;
    await sendAbandonSuiteEmail({
      to: dest.email,
      invitedName: dest.nom_affichage,
      abandonId: abandon.id,
      natureDescription: abandon.nature,
      amountCents: abandon.amount_cents,
      evenement,
      motif: abandon.motif_refus,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

/** La demande attend la contresignature du RG : les RG actifs, sauf l'auteur. */
export async function notifierRgAContresigner(
  acteur: { groupId: string; email: string },
  rbt: { id: string; demandeur: string; nature: string | null; amount_cents: number },
  appUrl?: string,
): Promise<void> {
  await bestEffort('remboursements', 'Notif RG (contresignature) échouée', async () => {
    const acteurEmail = acteur.email.trim().toLowerCase();
    const to = (await listRgEmails(acteur.groupId)).filter((e) => e.toLowerCase() !== acteurEmail);
    if (to.length === 0) return;
    await sendRemboursementAContresignerEmail({
      to,
      rbtId: rbt.id,
      demandeur: rbt.demandeur,
      natureDescription: rbt.nature ?? '',
      amountCents: rbt.amount_cents,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}

/**
 * La demande revient après un refus (#144) : les validateurs — trésoriers et
 * RG actifs — sont prévenus, sauf l'auteur de la resoumission.
 */
export async function notifierRemboursementRessoumis(
  acteur: { groupId: string; email: string },
  rbt: {
    id: string;
    demandeur: string;
    nature: string | null;
    amount_cents: number;
    motif_refus: string | null;
  },
  appUrl?: string,
): Promise<void> {
  await bestEffort('remboursements', 'Notif validateurs (resoumission) échouée', async () => {
    const acteurEmail = acteur.email.trim().toLowerCase();
    const to = [
      ...new Set([
        ...(await listTresorierEmails(acteur.groupId)),
        ...(await listRgEmails(acteur.groupId)),
      ]),
    ].filter((e) => e.toLowerCase() !== acteurEmail);
    if (to.length === 0) return;
    await sendRemboursementRessoumisEmail({
      to,
      rbtId: rbt.id,
      demandeur: rbt.demandeur,
      natureDescription: rbt.nature ?? '',
      amountCents: rbt.amount_cents,
      motifRefus: rbt.motif_refus,
      appUrl: appUrl ?? (await resolveAppUrl()),
    });
  });
}
