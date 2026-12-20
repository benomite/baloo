// Brouillon créé à la main, avant sa ligne bancaire (#70) : un chèque déposé,
// un virement annoncé, une dépense déjà connue. Purement local : rien ne part
// dans Comptaweb ici (l'envoi passe par `pushBrouillonBancaireComptaweb`,
// aperçu puis confirmation).
//
// Le brouillon porte `attend_ligne_bancaire = 1` : quand la ligne bancaire
// arrive, le scan (`scanDraftsFromComptaweb`) la rattache à ce brouillon —
// même sens, même montant, date proche — au lieu d'en créer un second.

import { getDb } from '../db';
import { nextIdOn, currentTimestamp } from '../ids';
import { resolveScopedUnite } from '../scope';
import type { Ecriture } from '../types';

export interface BrouillonAnnonceContext {
  groupId: string;
  scopeUniteIds?: string[] | null;
}

export interface BrouillonAnnonceInput {
  date_ecriture: string;
  description: string;
  amount_cents: number;
  type: 'depense' | 'recette';
  category_id?: string | null;
  unite_id?: string | null;
  activite_id?: string | null;
  mode_paiement_id?: string | null;
  carte_id?: string | null;
  numero_piece?: string | null;
  notes?: string | null;
  justif_attendu?: boolean;
  // Catégorie / structure tiers Comptaweb (#189), libellé d'option.
  tiers_categ?: string | null;
  tiers_structure?: string | null;
}

export async function createBrouillonAnnonce(
  { groupId, scopeUniteIds }: BrouillonAnnonceContext,
  input: BrouillonAnnonceInput,
): Promise<Ecriture> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.date_ecriture)) {
    throw new Error(`Date invalide : ${input.date_ecriture} (attendu AAAA-MM-JJ).`);
  }
  const description = input.description.trim();
  if (!description) throw new Error('Le titre (description) est obligatoire.');
  if (!Number.isInteger(input.amount_cents) || input.amount_cents <= 0) {
    throw new Error('Le montant doit être positif ; le sens se donne par `type` (depense / recette).');
  }
  if (input.type !== 'depense' && input.type !== 'recette') {
    throw new Error('Le type doit être depense ou recette.');
  }
  // Même règle que toute écriture créée par un utilisateur : un chef d'unité
  // ne crée que pour les siennes.
  const uniteId = resolveScopedUnite(scopeUniteIds ?? [], input.unite_id ?? null);
  // Une recette n'attend pas de justificatif ; une dépense, si.
  const justifAttendu =
    input.justif_attendu === undefined ? (input.type === 'recette' ? 0 : 1) : input.justif_attendu ? 1 : 0;

  const db = getDb();
  const id = await nextIdOn(db, 'ECR');
  const now = currentTimestamp();
  await db
    .prepare(
      `INSERT INTO ecritures (
         id, group_id, unite_id, date_ecriture, description, amount_cents, type,
         category_id, mode_paiement_id, activite_id, carte_id, numero_piece, status,
         justif_attendu, comptaweb_synced, attend_ligne_bancaire, notes, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, 0, 1, ?, ?, ?)`,
    )
    .run(
      id,
      groupId,
      uniteId,
      input.date_ecriture,
      description,
      input.amount_cents,
      input.type,
      input.category_id || null,
      input.mode_paiement_id || null,
      input.activite_id || null,
      input.carte_id || null,
      input.numero_piece || null,
      justifAttendu,
      input.notes || null,
      now,
      now,
    );
  // Tiers choisi (#189) : posé seulement s'il est donné, pour ne pas exiger
  // les colonnes d'une table pas encore migrée.
  const tiersCateg = input.tiers_categ?.trim() || null;
  const tiersStructure = input.tiers_structure?.trim() || null;
  if (tiersCateg || tiersStructure) {
    await db
      .prepare('UPDATE ecritures SET tiers_categ = ?, tiers_structure = ? WHERE id = ? AND group_id = ?')
      .run(tiersCateg, tiersStructure, id, groupId);
  }
  const created = await db.prepare('SELECT * FROM ecritures WHERE id = ?').get<Ecriture>(id);
  if (!created) throw new Error(`Brouillon ${id} introuvable après création.`);
  return created;
}
