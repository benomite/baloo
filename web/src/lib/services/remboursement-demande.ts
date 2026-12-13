// Création complète d'une demande de remboursement, la même depuis l'app
// (server action `createRemboursement`) et depuis le MCP
// (`create_remboursement`) : demande + lignes + pièces + signature du
// demandeur + feuille PDF + notification des trésoriers (cf.
// demande-notifications).
//
// PAS de 'use server' — cf. AGENTS.md §'use server' ≠ helpers serveur.
// Pas de `next/headers` non plus : l'appelant fournit IP / user agent
// (headers Next côté app, requête HTTP côté MCP).

import { getDb } from '../db';
import { createRemboursement, addLigne } from './remboursements';
import type { Remboursement } from '../types';
import { getGroupe } from './groupes';
import { computeKmAmountCents } from './km';
import { signAndRefreshRemboursementPdf } from './remboursement-signing';
import { notifierRemboursementCree } from './demande-notifications';
import { logError } from '../log';

export interface DemandeLigneInput {
  type: 'depense' | 'km';
  date: string;
  nature: string;
  /** Dépense : montant saisi. Km : ignoré (calculé au taux du groupe). */
  amount_cents: number;
  distance_km_dixiemes: number | null;
}

export interface CreateDemandeActeur {
  groupId: string;
  userId: string;
  /** Email de l'acteur : exclu des destinataires de la notification. */
  email: string;
}

export interface CreateDemandeInput {
  prenom: string;
  nom: string;
  email: string;
  rib_texte?: string | null;
  unite_id: string | null;
  notes?: string | null;
  lignes: DemandeLigneInput[];
  /** Propriétaire : la demande apparaît dans ses « Mes demandes ». */
  owner: { userId: string; role: string };
  /** Rattache justificatifs / RIB à la demande créée (avant la signature). */
  attachPieces: (rbtId: string) => Promise<void>;
  /** Preuves de la signature (ADR-023). */
  clientMeta: { ip: string | null; userAgent: string | null };
  appUrl?: string;
}

export async function createDemandeRemboursement(
  acteur: CreateDemandeActeur,
  input: CreateDemandeInput,
): Promise<Remboursement> {
  if (input.lignes.length === 0) throw new Error('Au moins une ligne de dépense est requise.');

  const groupe = await getGroupe({ groupId: acteur.groupId });
  const tauxKm = groupe?.taux_km_millicents ?? 354;
  const lignes = input.lignes.map((l) =>
    l.type === 'km'
      ? {
          ...l,
          amount_cents: computeKmAmountCents(l.distance_km_dixiemes ?? 0, tauxKm),
          taux_km_millicents: tauxKm,
        }
      : { ...l, distance_km_dixiemes: null, taux_km_millicents: null },
  );

  const fullName = `${input.prenom} ${input.nom}`.trim();
  const total = lignes.reduce((s, l) => s + l.amount_cents, 0);

  const created = await createRemboursement(
    { groupId: acteur.groupId },
    {
      demandeur: fullName,
      prenom: input.prenom,
      nom: input.nom,
      email: input.email,
      rib_texte: input.rib_texte ?? null,
      amount_cents: total,
      date_depense: lignes[0].date,
      nature: lignes[0].nature,
      unite_id: input.unite_id,
      justificatif_status: 'oui',
      notes: input.notes ?? null,
      submitted_by_user_id: input.owner.userId,
    },
  );

  for (const l of lignes) {
    await addLigne(created.id, {
      date_depense: l.date,
      amount_cents: l.amount_cents,
      nature: l.nature,
      type: l.type,
      distance_km_dixiemes: l.distance_km_dixiemes,
      taux_km_millicents: l.taux_km_millicents,
    });
  }

  await input.attachPieces(created.id);

  try {
    await signAndRefreshRemboursementPdf({
      groupId: acteur.groupId,
      rbtId: created.id,
      signerRole: 'demandeur',
      signerUserId: input.owner.userId,
      signerEmail: input.email,
      signerName: fullName,
      ip: input.clientMeta.ip,
      userAgent: input.clientMeta.userAgent,
    });
  } catch (err) {
    logError('remboursements', 'Signature + génération PDF feuille échouée', err);
  }

  // Trésoriers prévenus, sauf qui saisit — même règle pour toute demande,
  // y compris saisie par un admin pour quelqu'un d'autre (#73).
  await notifierRemboursementCree(
    acteur,
    {
      id: created.id,
      demandeur: fullName,
      natureDescription:
        lignes.length === 1 ? lignes[0].nature : `${lignes.length} lignes de dépense`,
      amount_cents: total,
      date_depense: lignes[0].date,
    },
    input.appUrl,
  );

  return (await getDb()
    .prepare('SELECT * FROM remboursements WHERE id = ?')
    .get<Remboursement>(created.id))!;
}

// Propriétaire d'une demande saisie pour quelqu'un (MCP) : le compte du
// groupe qui porte cet email, s'il existe ; sinon l'acteur lui-même (comme
// dans l'app, où la demande appartient toujours à qui la soumet).
export async function resolveDemandeOwner(
  acteur: { groupId: string; userId: string; role: string },
  email: string | null,
): Promise<{ userId: string; role: string; email: string | null }> {
  if (email) {
    const row = await getDb()
      .prepare(
        `SELECT id, role, email FROM users
          WHERE group_id = ? AND lower(email) = lower(?) AND statut IN ('actif', 'invite')`,
      )
      .get<{ id: string; role: string; email: string }>(acteur.groupId, email.trim());
    if (row) return { userId: row.id, role: row.role, email: row.email };
  }
  return { userId: acteur.userId, role: acteur.role, email: null };
}
