// Table de parité MCP ↔ app (ADR-038) — SOURCE UNIQUE.
//
// Chaque action trésorier de l'app (server action d'un fichier 'use server',
// ou route API qui écrit : POST/PUT/PATCH/DELETE sous src/app/api) a ici soit
// un équivalent MCP (`mcp`, nom d'un tool réellement enregistré), soit une
// exception volontaire et motivée (`exception`).
//
// Le test `__tests__/parity.test.ts` énumère les actions du code et échoue si
// l'une n'est ni mappée ici, ni exceptée — ou si un tool cité n'existe plus.
// Nouvelle action dans l'app → ajouter une ligne ici (cf. doc/DEVELOPING.md).
//
// Clés : `nomDeLaServerAction` ou `METHODE /api/chemin` (segments dynamiques
// tels que dans le dossier : `[id]`).

export type ParityEntry = { mcp: string } | { exception: string };

const UPLOAD = "upload multipart / binaire : hors du HTTP MCP (ADR-038)";
const PUSH_CW = "écriture dans Comptaweb réservée à l'UI (ADR-037)";
const MEMBRES = "gestion des membres / invitations : accès sensible, gardé dans l'app (décision 2026-06-26)";
const CLEANUP_CW = "nettoyage ponctuel d'import Comptaweb, outil d'administration local non porté en MCP";
const OAUTH = "protocole OAuth du serveur MCP lui-même, pas une opération métier";
const LECTURE_UI = "lecture de rendu UI (pagination / détail), couverte en MCP par le tool de liste";

export const PARITY: Record<string, ParityEntry> = {
  // ─── Server actions ───────────────────────────────────────────────
  // abandons
  createAbandon: { mcp: 'create_abandon' },
  updateAbandon: { mcp: 'update_abandon' },
  validateAbandon: { mcp: 'transition_abandon' },
  refuseAbandon: { mcp: 'transition_abandon' },
  markAbandonSentToNational: { mcp: 'transition_abandon' },
  reopenAbandon: { mcp: 'transition_abandon' },
  toggleCerfaEmis: { mcp: 'update_abandon' },
  setCerfaEmis: { mcp: 'update_abandon' },
  // relances
  sendRelance: { mcp: 'send_relance_justificatif' },
  // import / nettoyage Comptaweb
  uploadComptawebCsv: { exception: UPLOAD },
  detectEcritureDuplicates: { exception: CLEANUP_CW },
  deleteEcritureDuplicates: { exception: CLEANUP_CW },
  detectOrphansWithoutCategory: { exception: CLEANUP_CW },
  deleteOrphansWithoutCategory: { exception: CLEANUP_CW },
  detectInternalTransfers: { exception: CLEANUP_CW },
  deleteInternalTransfers: { exception: CLEANUP_CW },
  // écritures
  fetchEcrituresPage: { mcp: 'list_ecritures' },
  fetchEcritureDetail: { mcp: 'list_ecritures' },
  fetchEcritureRow: { mcp: 'list_ecritures' },
  updateEcriture: { mcp: 'update_ecriture' },
  updateEcritureStatus: { mcp: 'update_ecriture' },
  updateEcritureField: { mcp: 'update_ecriture' },
  resyncEcritureDepuisCw: { mcp: 'resync_ecriture' },
  deleteDraft: { mcp: 'supprimer_brouillon' },
  batchUpdateEcritures: { mcp: 'batch_update_ecritures' },
  restaurerEnDraft: { mcp: 'restaurer_ecriture_en_brouillon' },
  supprimerDefinitivement: { mcp: 'purger_ecritures_supprimees_cw' },
  supprimerTousArbitres: { mcp: 'purger_ecritures_supprimees_cw' },
  confirmerLien: { mcp: 'resolve_suggestion_lien' },
  rejeterLien: { mcp: 'resolve_suggestion_lien' },
  qualifierEcriture: { mcp: 'update_ecriture' },
  // brouillons → Comptaweb
  scanDraftsFromComptaweb: { exception: PUSH_CW },
  syncDraftToComptaweb: { exception: PUSH_CW },
  batchSyncDraftsToComptaweb: { exception: PUSH_CW },
  // membres
  createInvitation: { exception: MEMBRES },
  resendInvitation: { exception: MEMBRES },
  deleteInvitation: { exception: MEMBRES },
  changeUserRole: { exception: MEMBRES },
  deactivateUser: { exception: MEMBRES },
  reactivateUser: { exception: MEMBRES },
  // budgets
  ensureBudgetForSaisonAction: { mcp: 'create_budget' },
  createBudgetLigneAction: { mcp: 'create_budget_ligne' },
  updateBudgetLigneAction: { mcp: 'update_budget_ligne' },
  deleteBudgetLigneAction: { mcp: 'delete_budget_ligne' },
  updateBudgetStatutAction: { mcp: 'update_budget_statut' },
  // inbox
  lierEcritureJustif: { mcp: 'inbox_link' },
  lierEcritureRemboursement: { mcp: 'update_remboursement' },
  rejeterDepotInbox: { mcp: 'reject_depot' },
  rejeterSuggestionInbox: { mcp: 'resolve_suggestion_lien' },
  markerJustifNonAttendu: {
    exception: "pas encore exposé en MCP : `update_ecriture` n'accepte pas `justif_attendu` (écart connu à combler)",
  },
  // journal d'erreurs
  resolveError: { exception: "journal d'erreurs applicatives (/admin) : outil d'exploitation de l'app, pas une donnée métier" },
  reopenError: { exception: "journal d'erreurs applicatives (/admin) : outil d'exploitation de l'app, pas une donnée métier" },
  resolveErrorGroup: { exception: "journal d'erreurs applicatives (/admin) : outil d'exploitation de l'app, pas une donnée métier" },
  // dépôts de justifs
  createDepot: { exception: UPLOAD },
  rejectDepot: { mcp: 'reject_depot' },
  updateDepot: { mcp: 'update_depot' },
  resubmitDepot: { mcp: 'reopen_depot' },
  attachDepotToEcriture: { mcp: 'inbox_link' },
  attachDepotToRemboursement: { mcp: 'attach_depot_to_remboursement' },
  attachDepotFromEcriture: { mcp: 'inbox_link' },
  shareDepotFromEcriture: { mcp: 'share_depot_to_ecriture' },
  linkDepotToEcriture: { mcp: 'inbox_link' },
  unlinkDepotFromEcriture: { mcp: 'inbox_unlink' },
  shareExistingDepotToEcriture: { mcp: 'share_depot_to_ecriture' },
  linkRembToEcriture: { mcp: 'update_remboursement' },
  rejectMatchForEcriture: {
    exception: "pas encore exposé en MCP : rejet d'une suggestion dépôt/remboursement ↔ écriture (écart connu à combler)",
  },
  // répartitions
  createRepartitionAction: { mcp: 'create_repartition' },
  updateRepartitionAction: { mcp: 'update_repartition' },
  deleteRepartitionAction: { mcp: 'delete_repartition' },
  // paramètres du groupe
  updateTauxKm: { mcp: 'update_groupe' },
  updateExerciceClos: { mcp: 'update_groupe' },
  // caisse
  createMouvementCaisse: { mcp: 'create_mouvement_caisse' },
  quickAddCaisse: { mcp: 'create_mouvement_caisse' },
  createDepotEspecesAction: { mcp: 'create_depot_especes' },
  rapprocherDepotEspecesAction: { mcp: 'rapprocher_depot_especes' },
  archiveOrphanedCaisseRowsAction: {
    exception: "pas encore exposé en MCP : archivage en masse des lignes de caisse orphelines (écart connu à combler)",
  },
  syncCaisseFromComptawebAction: { mcp: 'cw_sync_caisse' },
  fetchCaissePourTransfert: { mcp: 'list_mouvements_caisse' },
  lierOperationCaisse: {
    exception: "pas encore exposé en MCP : rattachement d'un transfert interne à une opération de caisse (écart connu à combler)",
  },
  creerOperationCaisseDepuisEcriture: {
    exception: "pas encore exposé en MCP : création d'une opération de caisse depuis un transfert interne (écart connu à combler)",
  },
  // Comptaweb : référentiels et identifiants
  syncReferentielsFromComptaweb: { mcp: 'cw_sync_referentiels' },
  saveAndTestComptawebCredentials: { exception: 'identifiants Comptaweb personnels (secrets) : jamais via MCP' },
  // onboarding
  dismissWelcomeBanner: { exception: "préférence d'interface (bandeau de bienvenue), sans effet métier" },
  // camps
  createCamp: { mcp: 'create_camp' },
  setCampStatut: { mcp: 'update_camp' },
  createAvanceCamp: { mcp: 'create_avance_camp' },
  cloturerAvanceCamp: { mcp: 'cloturer_avance_camp' },
  rouvrirAvanceCamp: { mcp: 'rouvrir_avance_camp' },
  // remboursements
  createRemboursement: { mcp: 'create_remboursement' },
  updateRemboursementStatus: { mcp: 'transition_remboursement' },
  updateMyRemboursement: { mcp: 'update_remboursement' },
  patchNotesAndRib: { mcp: 'update_remboursement' },
  linkRemboursementToEcriture: { mcp: 'update_remboursement' },
  unlinkRemboursementFromEcriture: { mcp: 'update_remboursement' },
  createEcritureForRemboursement: { mcp: 'create_ecriture_remboursement' },
  convertRembToDepot: { mcp: 'convert_remboursement_to_depot' },
  assignLigneJustifs: {
    exception: "pas encore exposé en MCP : affectation des justifs aux lignes d'un remboursement (écart connu à combler)",
  },
  // justificatifs
  uploadJustificatif: { exception: UPLOAD },
  retirerJustificatif: {
    exception: "pas encore exposé en MCP : retrait d'un justificatif d'une demande (écart connu à combler)",
  },
  // connexions MCP / OAuth
  revokeAction: { exception: OAUTH },
  authorizeAction: { exception: OAUTH },
  denyAction: { exception: OAUTH },

  // ─── Routes API (écritures) ───────────────────────────────────────
  'POST /api/remboursements': { mcp: 'create_remboursement' },
  'PATCH /api/remboursements/[id]': { mcp: 'update_remboursement' },
  'POST /api/caisse': { mcp: 'create_mouvement_caisse' },
  'POST /api/caisse/sync': { mcp: 'cw_sync_caisse' },
  'POST /api/inbox/auto-match': { mcp: 'inbox_auto_match' },
  'POST /api/inbox/link': { mcp: 'inbox_link' },
  'POST /api/drafts/scan': { exception: PUSH_CW },
  'POST /api/drafts/[id]/sync': { exception: PUSH_CW },
  'POST /api/justificatifs': { exception: UPLOAD },
  'POST /api/justificatifs/televersement': { exception: UPLOAD },
  'PUT /api/justificatifs/televersement': { exception: UPLOAD },
  'POST /api/depots/upload': { exception: UPLOAD },
  'POST /api/depots-especes': { mcp: 'create_depot_especes' },
  'PATCH /api/depots-especes': { mcp: 'rapprocher_depot_especes' },
  'POST /api/cartes': { mcp: 'create_carte' },
  'PATCH /api/cartes/[id]': { mcp: 'update_carte' },
  'POST /api/personnes': { mcp: 'create_personne' },
  'PATCH /api/personnes/[id]': { mcp: 'update_personne' },
  'POST /api/recherche': { mcp: 'recherche' },
  'POST /api/notes': { mcp: 'create_note' },
  'PATCH /api/notes/[id]': { mcp: 'update_note' },
  'DELETE /api/notes/[id]': { mcp: 'delete_note' },
  'POST /api/cheques': { mcp: 'create_depot_cheques' },
  'POST /api/comptaweb/ecriture': { exception: PUSH_CW },
  'POST /api/comptaweb/ecriture-from-bancaire': { exception: PUSH_CW },
  'POST /api/comptaweb/import-csv': { exception: UPLOAD },
  'POST /api/comptaweb/sync-referentiels': { mcp: 'cw_sync_referentiels' },
  'POST /api/comptaweb/cleanup/transferts': { exception: CLEANUP_CW },
  'POST /api/comptaweb/cleanup/orphelins': { exception: CLEANUP_CW },
  'POST /api/comptaweb/cleanup/dedup': { exception: CLEANUP_CW },
  'POST /api/budgets': { mcp: 'create_budget' },
  'POST /api/budgets/[id]/lignes': { mcp: 'create_budget_ligne' },
  'PATCH /api/budgets/[id]/lignes/[ligneId]': { mcp: 'update_budget_ligne' },
  'DELETE /api/budgets/[id]/lignes/[ligneId]': { mcp: 'delete_budget_ligne' },
  'POST /api/abandons': { mcp: 'create_abandon' },
  'PATCH /api/abandons/[id]': { mcp: 'update_abandon' },
  'POST /api/todos': { mcp: 'create_todo' },
  'PATCH /api/todos/[id]': { mcp: 'update_todo' },
  'POST /api/todos/[id]/complete': { mcp: 'complete_todo' },
  'POST /api/sync/run': { mcp: 'sync_run' },
  'POST /api/comptes-bancaires': { mcp: 'create_compte_bancaire' },
  'PATCH /api/comptes-bancaires/[id]': { mcp: 'update_compte_bancaire' },
  'POST /api/ecritures': {
    exception: "création d'écriture réservée à l'UI : l'agent MCP prépare des brouillons via update_ecriture (ADR-037)",
  },
  'POST /api/ecritures/batch': { mcp: 'batch_update_ecritures' },
  'PATCH /api/ecritures/[id]': { mcp: 'update_ecriture' },
  'PUT /api/ecritures/[id]/ventilations': { mcp: 'ventiler_ecriture' },
  'PATCH /api/ecritures/[id]/field': { mcp: 'update_ecriture' },
  'PATCH /api/groupe': { mcp: 'update_groupe' },
  'POST /api/invitations': { exception: MEMBRES },
};
