// services/remboursement-historique.ts
// PAS de 'use server' — cf. AGENTS.md §'use server' ≠ helpers serveur
//
// Historique d'un remboursement (#150) : chaque refus (avec son motif) et
// chaque resoumission y est écrit, jamais effacé. `remboursements.motif_refus`
// ne porte que le dernier refus ; l'historique garde tous les autres.

import { randomUUID } from 'node:crypto';
import { getDb } from '../db';
import { currentTimestamp } from '../ids';
import { nullIfEmpty } from '../utils/form';

export type RemboursementHistoriqueEvenement = 'refuse' | 'resoumis';

export interface RemboursementHistoriqueEntry {
  id: string;
  remboursement_id: string;
  evenement: RemboursementHistoriqueEvenement;
  motif: string | null;
  acteur_user_id: string | null;
  created_at: string;
}

export async function recordRemboursementEvent(
  remboursementId: string,
  evenement: RemboursementHistoriqueEvenement,
  opts: { motif?: string | null; acteurUserId?: string | null } = {},
): Promise<void> {
  await getDb()
    .prepare(
      `INSERT INTO remboursements_historique (id, remboursement_id, evenement, motif, acteur_user_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      `RBH-${randomUUID()}`,
      remboursementId,
      evenement,
      nullIfEmpty(opts.motif),
      nullIfEmpty(opts.acteurUserId),
      currentTimestamp(),
    );
}

export async function listRemboursementHistorique(
  remboursementId: string,
): Promise<RemboursementHistoriqueEntry[]> {
  return await getDb()
    .prepare(
      'SELECT * FROM remboursements_historique WHERE remboursement_id = ? ORDER BY created_at ASC, rowid ASC',
    )
    .all<RemboursementHistoriqueEntry>(remboursementId);
}
