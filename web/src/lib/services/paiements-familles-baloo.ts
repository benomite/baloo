// #117 — Lecture seule des données Baloo utiles au rapprochement des paiements
// des familles. Fenêtre élargie de la tolérance : un dépôt ou un virement peut
// suivre le paiement de quelques jours.

import { getDb } from '../db';
import type { CreditBancaire, DonneesBaloo } from '../intranet/rapprochement-paiements';
import { TOLERANCE_JOURS } from '../intranet/rapprochement-paiements';
import { horsFusionnesSql } from './ecritures-status';

const decale = (iso: string, jours: number) => {
  const [y, m, d] = iso.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + jours)).toISOString().slice(0, 10);
};

interface LigneDeRecette extends CreditBancaire {
  ventilation_group_id: string | null;
  comptaweb_ecriture_id: number | null;
  ligne_bancaire_id: number | null;
  ligne_bancaire_sous_index: number | null;
}

const clesDeVersement = (ligne: LigneDeRecette) =>
  [
    ligne.ventilation_group_id != null ? `ventilation:${ligne.ventilation_group_id}` : null,
    ligne.comptaweb_ecriture_id != null ? `comptaweb:${ligne.comptaweb_ecriture_id}` : null,
    ligne.ligne_bancaire_id != null ? `banque:${ligne.ligne_bancaire_id}:${ligne.ligne_bancaire_sous_index ?? ''}` : null,
  ].filter((cle): cle is string => cle !== null);

function recettesParVersement(lignes: LigneDeRecette[]): CreditBancaire[] {
  let versements: LigneDeRecette[][] = [];
  for (const ligne of lignes) {
    const cles = clesDeVersement(ligne);
    const lies = versements.filter((versement) => versement.some((autre) => clesDeVersement(autre).some((cle) => cles.includes(cle))));
    versements = [...versements.filter((versement) => !lies.includes(versement)), [ligne, ...lies.flat()]];
  }
  return versements.map((versement) => {
    const [premiere] = [...versement].sort((a, b) => a.id.localeCompare(b.id));
    return {
      id: premiere.id,
      date: versement.map((l) => l.date).sort()[0],
      montant_centimes: versement.reduce((total, l) => total + l.montant_centimes, 0),
      libelle: premiere.libelle,
    };
  });
}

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
  const lignesDeRecette = await db
    .prepare(
      `SELECT id, date_ecriture AS date, amount_cents AS montant_centimes, COALESCE(libelle_origine, description) AS libelle,
              ventilation_group_id, comptaweb_ecriture_id, ligne_bancaire_id, ligne_bancaire_sous_index
       FROM ecritures
       WHERE group_id = ? AND type = 'recette' AND date_ecriture BETWEEN ? AND ?${horsFusionnesSql('')}`,
    )
    .all<LigneDeRecette>(groupId, debut, fin);

  const strip = ({ type_depot: _t, ...d }: (typeof cheques)[number]) => d;
  return {
    depots_cheques: cheques.filter((c) => c.type_depot === 'banque').map(strip),
    depots_ancv: cheques.filter((c) => c.type_depot === 'ancv').map(strip),
    depots_especes: especes,
    credits_bancaires: recettesParVersement(lignesDeRecette),
  };
}
