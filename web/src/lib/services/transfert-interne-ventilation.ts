// Ventilation d'un transfert interne envoyé à Comptaweb.
//
// Comptaweb attend une ligne de ventilation complète (nature, activité,
// branche) même pour un « Transfert interne à la structure » : sans elle,
// l'écriture remonte en alerte « Écritures comptables sans ventilation
// complètement remplie » (tuto SGDF « Gérer les caisses » : « Ventiler en
// renseignant l'activité et la Branche/pôle concerné(e)s »). Modèle donné
// par une trésorière territoire le 2026-12-20 pour un dépôt d'espèces :
// nature « Dépôts, retrait espèces », activité « Activités d'année »,
// branche « Groupe ».
//
// Règle : l'imputation saisie sur le brouillon gagne, champ par champ ; à
// défaut, ces valeurs par défaut. Introuvable dans les référentiels du
// groupe → null, et l'appelant le signale comme champ manquant.

import type { DbWrapper } from '../db';
import { normaliserLibelle } from '../comptaweb/activites-write';

export const CATEGORIE_TRANSFERT_DEFAUT = 'cat-depot-especes';
export const ACTIVITE_TRANSFERT_DEFAUT = "Activités d'année";
export const UNITE_TRANSFERT_DEFAUT = 'GR';

export interface ImputationTransfert {
  category_id: string | null;
  activite_id: string | null;
  unite_id: string | null;
}

export async function imputationTransfert(
  db: DbWrapper,
  groupId: string,
  saisie: ImputationTransfert,
): Promise<ImputationTransfert> {
  const category_id = saisie.category_id ?? CATEGORIE_TRANSFERT_DEFAUT;

  let activite_id = saisie.activite_id;
  if (!activite_id) {
    const activites = await db
      .prepare('SELECT id, name FROM activites WHERE group_id = ?')
      .all<{ id: string; name: string }>(groupId);
    const cible = normaliserLibelle(ACTIVITE_TRANSFERT_DEFAUT);
    activite_id = activites.find((a) => normaliserLibelle(a.name) === cible)?.id ?? null;
  }

  let unite_id = saisie.unite_id;
  if (!unite_id) {
    const unite = await db
      .prepare('SELECT id FROM unites WHERE group_id = ? AND code = ?')
      .get<{ id: string }>(groupId, UNITE_TRANSFERT_DEFAUT);
    unite_id = unite?.id ?? null;
  }

  return { category_id, activite_id, unite_id };
}
