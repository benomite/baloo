import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from './auth';
import { registerOverviewTools } from './tools/overview';
import { registerBudgetVsReelTools } from './tools/budget-vs-reel';
import { registerQueFaireTools } from './tools/que-faire';
import { registerEcrituresTools } from './tools/ecritures';
import { registerEcrituresComptawebTools } from './tools/ecritures-comptaweb';
import { registerRechercheTools } from './tools/recherche';
import { registerReferenceTools } from './tools/reference';
import { registerPersonneTools } from './tools/personnes';
import { registerGroupeTools } from './tools/groupes';
import { registerCompteTools } from './tools/comptes';
import { registerSoldesComptesTools } from './tools/soldes-comptes';
import { registerRapportAgTools } from './tools/rapport-ag';
import { registerCarteTools } from './tools/cartes';
import { registerNoteTools } from './tools/notes';
import { registerTodoTools } from './tools/todos';
import { registerBudgetTools } from './tools/budgets';
import { registerCaisseTools } from './tools/caisse';
import { registerCaisseComptawebTools } from './tools/caisse-comptaweb';
import { registerChequesTools } from './tools/cheques';
import { registerDepotsEspecesTools } from './tools/depots-especes';
import { registerRetraitsEspecesTools } from './tools/retraits-especes';
import { registerAbandonTools } from './tools/abandons';
import { registerRemboursementTools } from './tools/remboursements';
import { registerJustificatifTools } from './tools/justificatifs';
import { registerInboxTools } from './tools/inbox';
import { registerDepotsTools } from './tools/depots';
import { registerComptawebClientTools } from './tools/comptaweb-client';
import { registerSyncReferentielsTools } from './tools/sync-referentiels';
import { registerActivitesComptawebTools } from './tools/activites-comptaweb';
import { registerVentilationComptawebTools } from './tools/ventilation-comptaweb';
import { registerSyncTools } from './tools/sync';
import { registerSuggestionsLienTools } from './tools/suggestions-lien';
import { registerCampsTools } from './tools/camps';
import { registerRepartitionsTools } from './tools/repartitions';
import { registerAnneeTools } from './tools/annee';
import { registerClotureTools } from './tools/cloture';
import { registerEcrituresCycleVieTools } from './tools/ecritures-cycle-vie';
import { registerRelanceTools } from './tools/relances';
import { registerIntranetTools } from './tools/intranet';
import { registerIntranetPrelevementsTools } from './tools/intranet-prelevements';

// #86 : +4 tools cycle de vie des écritures (supprimer_brouillon,
// restaurer_ecriture_en_brouillon, purger_ecritures_supprimees_cw, resync_ecriture).
//
// #70 : +2 tools brouillons bancaires ↔ Comptaweb (create_brouillon_ecriture,
// push_brouillon_comptaweb). ADR-037 levé pour les écritures bancaires : aperçu
// (dry_run) puis envoi réel sur confirmation explicite (jeton de l'aperçu).
//
// #61 : +3 tools caisse ↔ Comptaweb (list_mouvements_caisse_baloo_only,
// push_mouvement_caisse_comptaweb, rapprocher_mouvement_caisse_comptaweb). La caisse suit le modèle des
// écritures banque : brouillon → envoi CW → reconnu par sync_run.
//
// Compteur Lot 5 : 77 tools = 76 existants + 1 ventilation
//  - ventiler_ecriture : éclate un brouillon en N ventilations (parité
//    MCP ↔ app — `ventilateDraft`, le service de la route
//    `PUT /api/ecritures/[id]/ventilations`, livré côté app en 07-2026).
//    Opération purement locale : aucun push Comptaweb (ADR-037 intact).
//
// Compteur Lot 4 : 76 tools = 74 existants + 2 vue Année
//  - vue_annee : réalisé de l'exercice par unité, hors camps.
//  - vue_annee_unite : détail d'une unité (par activité + écritures).
//
// Compteur Lot 3 : 74 tools = 70 existants + 4 parité MCP↔app
//  - update_budget_ligne : édition partielle d'une ligne budgétaire.
//  - delete_budget_ligne : suppression d'une ligne budgétaire (planification,
//    hors tables protégées par la règle "jamais de DELETE").
//  - update_budget_statut : transition statut budget (projet → vote → cloture).
//  - batch_update_ecritures : mise à jour en masse d'écritures (imputation).
//  - taux_km intégré dans update_groupe (pas de tool dédié) : +0 tool.
//
// Phase 2 : 70 tools = 59 existants + 7 camps + 4 repartitions
// (`transition_remboursement` + `transition_abandon`) ajoutés pour la parité
// app ↔ MCP sur les changements de statut.
//
// Note : `update_remboursement` et `update_abandon` ont perdu leur champ
// `status` brut — le statut se change désormais uniquement via les tools
// `transition_*` qui appliquent les règles métier.
//
// Phase 2 Task 5 précédente (57) : sync_run + sync_status (orchestrateur sync incrémental Comptaweb).
//
// Phase 1 (55 = 3 historiques + 52 portés via Vagues 1-5). Décisions :
//  - 2 tools multipart (`attach_justificatif`, `upload_justificatif_orphan`)
//    NON portés : l'upload reste UI-only.
//  - 2 doublons CW (`cw_create_depense`, `cw_create_recette`) NON portés.
//  - 6 tools obsolètes NON portés (`import_comptaweb_csv`, `cw_cleanup_*`,
//    `cw_scan_drafts`, `cw_sync_draft`).
//  - `create_ecriture` et `cw_ecriture_depuis_ligne_bancaire` RETIRÉS :
//    l'agent MCP ne pousse plus rien dans Comptaweb. Il prépare et enrichit
//    des brouillons via `update_ecriture` ; la matérialisation CW est
//    réservée à l'UI.
export function registerAllTools(server: McpServer, ctx: McpContext): void {
  // Phase 1 — tools historiques (3)
  registerOverviewTools(server, ctx);
  // #152 — budget prévu vs réel du groupe et de chaque unité (lecture seule).
  registerBudgetVsReelTools(server, ctx);
  // #74 — que_faire : « que dois-je faire maintenant ? » en un appel.
  registerQueFaireTools(server, ctx);
  registerEcrituresTools(server, ctx);
  // #86 : cycle de vie d'une écriture (supprimer brouillon, restaurer, purger, resync).
  registerEcrituresCycleVieTools(server, ctx);
  registerEcrituresComptawebTools(server, ctx);
  registerRechercheTools(server, ctx);

  // Vague 1 — Référentiels + Annuaire + Groupe (9 tools)
  registerReferenceTools(server, ctx);
  registerPersonneTools(server, ctx);
  registerGroupeTools(server, ctx);

  // Vague 2 — Comptes + Cartes + Notes + Todos + Budgets (18 tools)
  registerCompteTools(server, ctx);
  registerSoldesComptesTools(server, ctx);
  // #157 — chiffres du rapport financier de l'AG (lecture seule, base Baloo).
  registerRapportAgTools(server, ctx);
  registerCarteTools(server, ctx);
  registerNoteTools(server, ctx);
  registerTodoTools(server, ctx);
  registerBudgetTools(server, ctx);

  // Vague 3 — Workflows opérationnels (16 tools : caisse 4 + cheques 2
  // + depots espèces 3 + abandons 3 + rembs 3 + justificatifs 1)
  registerCaisseTools(server, ctx);
  registerCaisseComptawebTools(server, ctx);
  registerChequesTools(server, ctx);
  registerDepotsEspecesTools(server, ctx);
  // Retraits d'espèces (banque → caisse) : pendant des dépôts (#51).
  registerRetraitsEspecesTools(server, ctx);
  registerAbandonTools(server, ctx);
  registerRemboursementTools(server, ctx);
  registerJustificatifTools(server, ctx);

  // Vague 4 — Écritures (2 tools : list_ecritures étendu, update_ecriture) :
  // déjà inclus dans registerEcrituresTools ci-dessus.

  // Vague 5 — Inbox + Comptaweb interactions + Sync référentiels (9 tools)
  registerInboxTools(server, ctx);
  // #87 : dépôts de justifs (reject, update, attach → remboursement, share).
  registerDepotsTools(server, ctx);
  registerComptawebClientTools(server, ctx);
  registerSyncReferentielsTools(server, ctx);
  // #180 — créer une activité Comptaweb (aperçu puis confirmation, resync).
  registerActivitesComptawebTools(server, ctx);
  registerVentilationComptawebTools(server, ctx);

  // Phase 2 — Sync incrémentale Comptaweb (2 tools)
  registerSyncTools(server, ctx);
  registerSuggestionsLienTools(server, ctx);

  // Lot 2 — Camps + Répartitions budgétaires (7 + 4 = 11 tools)
  registerCampsTools(server, ctx);
  registerRepartitionsTools(server, ctx);

  // Lot 4 — Vue Année (2 tools, lecture seule)
  registerAnneeTools(server, ctx);

  // #89 — contrôle de clôture mensuelle (cloture_mois, lecture seule)
  registerClotureTools(server, ctx);

  // #88 — relance « justificatif manquant » (parité app ↔ MCP, 1 tool)
  registerRelanceTools(server, ctx);

  // #112 — Intranet SGDF en lecture seule (intranet_connexion, 1 tool).
  registerIntranetTools(server, ctx);

  // #113 — prélèvements du national (Journal structure, 1 tool).
  registerIntranetPrelevementsTools(server, ctx);
}
