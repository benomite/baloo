// Garde « lecture seule par construction » du client Intranet (#112).
//
// Toute requête vers l'Intranet passe par `assertRequestAllowed` AVANT le
// moindre appel réseau. Liste blanche de pages ; seuls les postbacks de
// filtre / recherche / export sont admis. Tout le reste lève une erreur.

export class IntranetForbiddenError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IntranetForbiddenError';
  }
}

// Pages lisibles (chemins relatifs à la base de l'Intranet), à ajuster ici,
// nulle part ailleurs. #185 — relevés le 20/12/2026 dans le menu du vrai
// Intranet (chacune répond 200 en GET, sans redirection) : tout vit sous
// `/Specialisation/Sgdf/` (`/` et `/Accueil.aspx` redirigent vers l'accueil).
// Si un chemin change, la page fait remonter « page introuvable » avec le
// chemin que lui donne le menu ; `intranet_connexion` (ou
// `pnpm intranet:echantillons`) rend ce relevé.
export const ALLOWED_PAGES = {
  accueil: '/Specialisation/Sgdf/Accueil.aspx',
  journalStructure: '/Specialisation/Sgdf/FluxFinanciers/ConsultationEcrituresStructure.aspx',
  extractionPaiements: '/Specialisation/Sgdf/Pilotage/Extraction/Paiements.aspx',
  syntheseJournauxFamille: '/Specialisation/Sgdf/FluxFinanciers/SyntheseJournauxFamille.aspx',
  // #156 — pages de pilotage (lecture seule, filtres et exports seulement).
  benevolatValorise: '/Specialisation/Sgdf/Pilotage/ActivitesAnnee/BenevolatValorise.aspx',
  prestationActivites: '/Specialisation/Sgdf/Pilotage/ActivitesAnnee/PrestationPSCAF.aspx',
  chiffreAffaireAdhesions: '/Specialisation/Sgdf/Pilotage/Adherents/ChiffreAffaire.aspx',
  donsLocaux: '/Specialisation/Sgdf/Pilotage/Adherents/DonsLocaux.aspx',
  // #170 — page « Enregistrer un règlement de famille » : lisible (échantillon,
  // filtres) ; sa seule écriture admise est WRITE_CONTROLS, sous confirmation.
  reglementFamille: '/Specialisation/Sgdf/FluxFinanciers/EnregistrementReglementFamille.aspx',
} as const;

/** Seule page où une écriture est possible (#170). */
export const WRITE_PAGE: IntranetPageKey = 'reglementFamille';

/**
 * Seuls boutons d'écriture admis, par nom exact (dernier segment du nom ASP.NET).
 * Tout le reste de la page (supprimer, modifier, annuler…) reste refusé.
 */
export const WRITE_CONTROLS: readonly string[] = ['btnEnregistrerReglement'];

export type IntranetPageKey = keyof typeof ALLOWED_PAGES;

export type PostbackKind = 'filter' | 'search' | 'export';
/** Postback d'écriture : voir assertWriteAllowed. */
export type RequestKind = PostbackKind | 'write';

// Un contrôle (cible d'événement ou bouton) doit ressembler à son type...
const KIND_PATTERNS: Record<PostbackKind, RegExp> = {
  filter: /(filtre|filter|periode|exercice|annee|type|statut|dropdown|ddl|cbo|select)/i,
  search: /(recherch|search|btnok|btnvalider|btnafficher|afficher|rafraich|refresh)/i,
  export: /(export|excel|csv|xls|telecharg|download)/i,
};

// ... et ne jamais évoquer une écriture / action métier.
const FORBIDDEN_CONTROL =
  /(delete|supprim|remove|save|enregistr|creer|create|ajout|add|modif|edit|update|annul|cancel|envoy|send|approuv|rejet|refus|import|upload|payer|pay)/i;

export function assertPageAllowed(path: string): IntranetPageKey {
  const clean = path.split('?')[0].split('#')[0];
  for (const [key, allowed] of Object.entries(ALLOWED_PAGES)) {
    if (clean.toLowerCase() === allowed.toLowerCase()) return key as IntranetPageKey;
  }
  throw new IntranetForbiddenError(`Page Intranet hors liste blanche : ${clean}`);
}

export function assertPostbackAllowed(kind: PostbackKind, control: string): void {
  const pattern = KIND_PATTERNS[kind];
  if (!pattern) throw new IntranetForbiddenError(`Type de postback inconnu : ${String(kind)}`);
  if (!control) throw new IntranetForbiddenError('Postback sans contrôle cible.');
  if (FORBIDDEN_CONTROL.test(control)) {
    throw new IntranetForbiddenError(`Postback refusé (contrôle d'écriture) : ${control}`);
  }
  if (!pattern.test(control)) {
    throw new IntranetForbiddenError(`Postback refusé (ni filtre, ni recherche, ni export) : ${control}`);
  }
}

/**
 * Écriture admise : page de règlement de famille uniquement, bouton de la liste
 * WRITE_CONTROLS uniquement, et seulement avec une confirmation explicite.
 */
export function assertWriteAllowed(key: IntranetPageKey, control: string, confirmWrite: boolean | undefined): void {
  if (key !== WRITE_PAGE) {
    throw new IntranetForbiddenError(`Écriture refusée : la page ${key} est en lecture seule.`);
  }
  const name = control.split('$').pop()?.toLowerCase() ?? '';
  if (!WRITE_CONTROLS.some((c) => c.toLowerCase() === name)) {
    throw new IntranetForbiddenError(`Écriture refusée (contrôle non admis) : ${control}`);
  }
  if (confirmWrite !== true) {
    throw new IntranetForbiddenError('Écriture refusée : confirmation explicite (confirmWrite: true) absente.');
  }
}

export function assertRequestAllowed(
  method: 'GET' | 'POST',
  path: string,
  postback?: { kind: RequestKind; control: string },
  options?: { confirmWrite?: boolean },
): IntranetPageKey {
  const key = assertPageAllowed(path);
  if (method === 'GET') return key;
  if (!postback) throw new IntranetForbiddenError('POST Intranet sans postback déclaré.');
  if (postback.kind === 'write') {
    assertWriteAllowed(key, postback.control, options?.confirmWrite);
    return key;
  }
  assertPostbackAllowed(postback.kind, postback.control);
  return key;
}
