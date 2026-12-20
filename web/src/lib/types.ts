// Enums de domaine. Les `as const` permettent à la fois l'usage runtime
// (Array.includes, validation) et la dérivation des types pour le
// typage statique. Source de vérité unique : si un statut change ici,
// le type suit automatiquement.
//
// Les CHECK SQL ne sont posées que sur les statuts qui ne bougent
// jamais (cf. business-schema.ts) ; la validation des valeurs vivant
// dans des CHECK fragiles (users.role, remboursements.status) a été
// déplacée en code (ADR-019, P2-workflows 2-bis).

// `transfert_interne` (#51) : « Transfert interne à la structure » de
// Comptaweb — ni dépense ni recette (dépôt / retrait / transfert d'espèces
// entre la banque et la caisse). Hors des totaux, qui filtrent sur
// `type = 'depense'` / `type = 'recette'`.
export const ECRITURE_TYPES = ['depense', 'recette', 'transfert_interne'] as const;
export type EcritureType = (typeof ECRITURE_TYPES)[number];

// Mode d'un transfert interne = mode de transaction Comptaweb du formulaire
// « Transfert interne à la structure ». Libellés CW : cf. MODE_TRANSFERT_CW_LABELS
// (comptaweb/ecritures-write.ts) ; libellés UI : TERMS.transfertInterne.
export const MODES_TRANSFERT = ['depot_especes', 'retrait_especes', 'transfert_especes'] as const;
export type ModeTransfert = (typeof MODES_TRANSFERT)[number];

export function isModeTransfert(v: unknown): v is ModeTransfert {
  return typeof v === 'string' && (MODES_TRANSFERT as readonly string[]).includes(v);
}

// Cycle de vie d'une écriture vis-à-vis de Comptaweb (pivot Phase 1
// "miroir strict + MCP-first") :
//   draft         : préparation locale, jamais envoyée à CW
//   pending_cw    : en cours d'envoi vers CW (transitoire)
//   pending_sync  : envoyée à CW avec succès, attend la sync de retour
//   mirror        : synchronisée, miroir CW propre — la donnée affichée
//                   sur /ecritures par défaut
//   divergent     : la sync de retour a détecté un écart avec CW
//
// Mapping migration depuis l'ancien enum (cf. ADR Phase 1 / Task 5) :
//   brouillon → draft ; valide → pending_sync ; saisie_comptaweb → mirror.
export const ECRITURE_STATUSES = [
  'draft',
  'pending_cw',
  'pending_sync',
  'mirror',
  'divergent',
  'supprimee_cw',
  'agrege_remplace',
  // Brouillon absorbé par une fusion de brouillons (cf. ecritures-fusion.ts).
  'fusionne',
] as const;
export type EcritureStatus = (typeof ECRITURE_STATUSES)[number];

export const REMBOURSEMENT_STATUSES = [
  'a_traiter',
  'valide_tresorier',
  'valide_rg',
  'virement_effectue',
  'termine',
  'refuse',
  // Terminal : demande soumise par erreur, convertie en dépôt/justif (pas un
  // rejet → aucune notif de refus). Cf. remboursement-convert.ts.
  'converti',
] as const;
export type RemboursementStatus = (typeof REMBOURSEMENT_STATUSES)[number];

export const JUSTIFICATIF_STATUSES = ['oui', 'en_attente', 'non'] as const;
export type JustificatifStatus = (typeof JUSTIFICATIF_STATUSES)[number];

export const DEPOT_TYPES = ['banque', 'ancv'] as const;
export type DepotType = (typeof DEPOT_TYPES)[number];

// 'depot' = caisse → banque (montant négatif) ; 'retrait' = banque → caisse
// (montant positif, #51).
export const MOUVEMENT_CAISSE_TYPES = ['entree', 'sortie', 'depot', 'retrait'] as const;
export type MouvementCaisseType = (typeof MOUVEMENT_CAISSE_TYPES)[number];

// 'draft' : brouillon destiné à Comptaweb (#61), pas encore envoyé.
// 'pending_sync' : envoyé à Comptaweb, en attente du prochain sync qui le
// reconnaît comme la ligne de caisse CW (même cycle que les écritures banque).
export const MOUVEMENT_CAISSE_STATUSES = ['draft', 'pending_sync', 'saisi', 'depose', 'rapproche'] as const;
export type MouvementCaisseStatus = (typeof MOUVEMENT_CAISSE_STATUSES)[number];

// État d'un mouvement de caisse vis-à-vis de Comptaweb (#62), sur le modèle
// des écritures bancaires (dérivé en SQL, cf. listMouvementsCaisse) :
//  - `mirror`    : le mouvement existe dans Comptaweb (la sync caisse lui a
//                  posé son `comptaweb_ecriture_id`) ;
//  - `pending`   : saisi dans Baloo et déjà engagé (déposé en banque,
//                  rapproché d'une écriture banque, ou envoyé à Comptaweb —
//                  statut `pending_sync`, #61), attend de remonter de CW ;
//  - `draft`     : saisie locale Baloo, en préparation ;
//  - `divergent` : écart Baloo ↔ CW. La sync caisse ne le détecte pas encore
//                  (elle appartient à un autre ticket) : l'état est accepté en
//                  filtre pour la parité avec list_ecritures, aucun mouvement
//                  ne le porte aujourd'hui.
export const ETATS_MOUVEMENT_CAISSE = ['mirror', 'draft', 'pending', 'divergent'] as const;
export type EtatMouvementCaisse = (typeof ETATS_MOUVEMENT_CAISSE)[number];
// Pas encore dans Comptaweb (équivalent de pending_only côté écritures).
export const ETATS_MOUVEMENT_CAISSE_PENDING: EtatMouvementCaisse[] = ['draft', 'pending'];

export interface Ecriture {
  id: string;
  group_id: string;
  unite_id: string | null;
  date_ecriture: string;
  description: string;
  amount_cents: number;
  type: EcritureType;
  // Renseigné seulement quand type = 'transfert_interne' (sinon null).
  mode_transfert?: ModeTransfert | null;
  category_id: string | null;
  mode_paiement_id: string | null;
  activite_id: string | null;
  numero_piece: string | null;
  status: EcritureStatus;
  justif_attendu: number;
  comptaweb_synced: number;
  ligne_bancaire_id: number | null;
  ligne_bancaire_sous_index: number | null;
  comptaweb_ecriture_id: number | null;
  ventilation_group_id: string | null;
  carte_id: string | null;
  // Libellé bancaire brut figé à la génération d'un brouillon depuis la banque
  // (null si saisie manuelle). Sert au nudge « titre à renommer » + rapprochement.
  libelle_origine: string | null;
  // Catégorie / structure tiers Comptaweb choisies (#189), par libellé
  // d'option. Null = pas de choix (proposition par libellé, sinon défaut).
  tiers_categ?: string | null;
  tiers_structure?: string | null;
  // Brouillon absorbé (status 'fusionne') : id de l'écriture qui l'a absorbé.
  fusionne_dans_id?: string | null;
  // Écriture annoncée (créée avant sa ligne bancaire, #70) : 1 tant qu'elle
  // attend sa ligne ; le scan l'y rattache au lieu de créer un second brouillon.
  attend_ligne_bancaire?: number | null;
  notes: string | null;
  created_at: string;
  updated_at: string;
  // Joined fields
  unite_code?: string | null;
  unite_name?: string | null;
  unite_couleur?: string | null;
  category_name?: string | null;
  mode_paiement_name?: string | null;
  activite_name?: string | null;
  carte_porteur?: string | null;
  carte_type?: 'cb' | 'procurement' | null;
  has_justificatif?: boolean;
  // Renseigné (lecture) si un remboursement pointe cette écriture
  // (remboursements.ecriture_id) — son justif est la feuille de rembt.
  remboursement_id?: string | null;
  // 1 si le titre est encore le libellé bancaire brut (brouillon non
  // personnalisé) → nudge « à renommer ». Dérivé en SQL (0/1), lu en truthy.
  titre_a_renommer?: number;
  // Calculated fields (listing only)
  missing_fields?: string[];
}

export interface Carte {
  id: string;
  type: 'cb' | 'procurement';
  porteur: string;
  comptaweb_id: number | null;
  code_externe: string | null;
  statut: 'active' | 'ancienne';
}

export interface Remboursement {
  id: string;
  group_id: string;
  demandeur: string;
  prenom: string | null;
  nom: string | null;
  email: string | null;
  rib_texte: string | null;
  rib_file_path: string | null;
  amount_cents: number;
  total_cents: number;
  date_depense: string | null;
  nature: string | null;
  unite_id: string | null;
  justificatif_status: JustificatifStatus;
  status: RemboursementStatus;
  motif_refus: string | null;
  date_paiement: string | null;
  mode_paiement_id: string | null;
  comptaweb_synced: number;
  ecriture_id: string | null;
  notes: string | null;
  submitted_by_user_id: string | null;
  edit_token: string | null;
  validate_token: string | null;
  created_at: string;
  updated_at: string;
  unite_code?: string | null;
  mode_paiement_name?: string | null;
}

export interface MouvementCaisse {
  id: string;
  date_mouvement: string;
  description: string;
  amount_cents: number;
  type: MouvementCaisseType | null;
  numero_piece: string | null;
  status: MouvementCaisseStatus;
  depot_id: string | null;
  airtable_id: string | null;
  comptaweb_ecriture_id: number | null;
  unite_id?: string | null;
  activite_id?: string | null;
  category_id?: string | null;
  solde_apres_cents: number | null;
  notes: string | null;
  created_at: string;
  unite_code?: string | null;
  activite_name?: string | null;
  category_name?: string | null;
}

export interface DepotEspeces {
  id: string;
  group_id: string;
  date_depot: string;
  total_amount_cents: number;
  detail_billets: string | null;
  ecriture_id: string | null;
  airtable_id: string | null;
  notes: string | null;
  created_at: string;
}

export interface Category {
  id: string;
  name: string;
  type: 'depense' | 'recette' | 'les_deux';
  comptaweb_nature: string | null;
  comptaweb_id: number | null;
}

export interface Unite {
  id: string;
  code: string;
  name: string;
  couleur: string | null;
  branche: string | null;
  comptaweb_id: number | null;
}

export interface ModePaiement {
  id: string;
  name: string;
  comptaweb_id: number | null;
}

export interface Activite {
  id: string;
  name: string;
  comptaweb_id: number | null;
}

export interface Justificatif {
  id: string;
  file_path: string;
  original_filename: string;
  mime_type: string | null;
  entity_type: string;
  entity_id: string;
  uploaded_at: string;
  // Pièce retirée des justifs actifs (remplacée / erronée) sans être détruite.
  // Cf. `marquerJustificatifObsolete`.
  obsolete_at?: string | null;
}
