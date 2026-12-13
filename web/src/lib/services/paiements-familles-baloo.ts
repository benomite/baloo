// #117 — Lecture seule des données Baloo utiles au rapprochement des paiements
// des familles. Fenêtre élargie de la tolérance : un dépôt ou un virement peut
// suivre le paiement de quelques jours.

import { getDb } from '../db';
import type { DonneesBaloo } from '../intranet/rapprochement-paiements';
import { TOLERANCE_JOURS } from '../intranet/rapprochement-paiements';
import { horsFusionnesSql } from './ecritures-status';

const decale = (iso: string, jours: number) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + jours)).toISOString().slice(0, 10);
};

export async function chargerDonneesBaloo(groupId: string, du: string, au: string): Promise<DonneesBaloo> {
  const db = getDb();
  const debut = decale(du, -TOLERANCE_JOURS);
  const fin = decale(au, TOLERANCE_JOURS);

  const cheques = await db
    .prepare(
      `SELECT id, date_depot AS date, type_depot, total_amount_cents AS montant_centimes, notes AS texte
       FROM depots_cheques WHERE group_id = ? AND date_depot BETWEEN ? AND ?`,
    )
    .all<{ id: string; date: string; type_depot: 'banque' | 'ancv'; montant_centimes: number; texte: string | null }>(
      groupId,
      debut,
      fin,
    );
  const especes = await db
    .prepare(
      `SELECT id, date_depot AS date, total_amount_cents AS montant_centimes, notes AS texte
       FROM depots_especes WHERE group_id = ? AND archived_at IS NULL AND date_depot BETWEEN ? AND ?`,
    )
    .all<{ id: string; date: string; montant_centimes: number; texte: string | null }>(groupId, debut, fin);
  const credits = await db
    .prepare(
      `SELECT id, date_ecriture AS date, amount_cents AS montant_centimes, COALESCE(libelle_origine, description) AS libelle
       FROM ecritures
       WHERE group_id = ? AND type = 'recette' AND date_ecriture BETWEEN ? AND ?${horsFusionnesSql('')}`,
    )
    .all<{ id: string; date: string; montant_centimes: number; libelle: string }>(groupId, debut, fin);

  const strip = ({ type_depot: _t, ...d }: (typeof cheques)[number]) => d;
  return {
    depots_cheques: cheques.filter((c) => c.type_depot === 'banque').map(strip),
    depots_ancv: cheques.filter((c) => c.type_depot === 'ancv').map(strip),
    depots_especes: especes,
    credits_bancaires: credits,
  };
}
