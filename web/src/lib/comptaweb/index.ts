export { loadConfig, withAutoReLogin, loadConfigPourExercice, withComptaweb } from './auth';
export { fetchHtml, ComptawebSessionExpiredError } from './http';
export { fetchExercices, parseExercicesHtml, assurerExercice } from './exercices';
export type { PageExercices, ExercicesDeps } from './exercices';
export { listRapprochementBancaire, parseRapprochementHtml } from './ecritures-bancaires';
export {
  scrapeListeEcritures,
  parseListeEcrituresHtml,
} from './ecritures-list-scrape';
export type { SyncScope } from './ecritures-list-scrape';
export {
  scrapeEcritureDetail,
  parseEcritureDetailHtml,
} from './ecriture-detail-scrape';
export type { EcritureDetail } from './ecriture-detail-scrape';
export { fetchReferentielsCreer, createEcriture } from './ecritures-write';
export { applyReferentielsSync } from './sync-referentiels-logic';
export {
  lireFormulaireActivite,
  envoyerActivite,
  activiteExiste,
  normaliserLibelle,
} from './activites-write';
export type { FormulaireActivite } from './activites-write';
export { fetchCartesProcurement, fetchCartesBancaires, fetchAllCartes } from './cartes-scrape';
export type { ScrapedCarte, CarteType } from './cartes-scrape';
export {
  fetchCaisseGestion,
  fetchCaisseList,
  parseCaisseGestionHtml,
  parseCaisseListHtml,
} from './caisse-scrape';
export { fetchSoldeRapprochement, parseSoldeRapprochementHtml } from './solde-compte-scrape';
export type { SoldeCompteComptaweb, NatureSoldeComptaweb } from './solde-compte-scrape';
export type {
  CaisseGestionData,
  CaisseListItem,
  MouvementCaisseComptaweb,
} from './caisse-scrape';
export type {
  SyncReferentielsReport,
  RefSyncStats,
  ReferentielsInput,
} from './sync-referentiels-logic';
export type {
  ComptawebConfig,
  EcritureBancaireNonRapprochee,
  EcritureComptableNonRapprochee,
  RapprochementBancaireData,
  SousLigneDsp2,
  ReferentielsCreerEcriture,
  RefOption,
  EcritureType,
  VentilationInput,
  CreateEcritureInput,
  CreateEcritureResult,
  CwEcritureRow,
  ScrapeListeEcrituresResult,
} from './types';
