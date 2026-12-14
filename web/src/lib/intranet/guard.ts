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

// Pages lisibles (chemins relatifs à la base de l'Intranet).
// Les chemins exacts sont à confirmer avec le script `intranet:echantillons`
// (scripts/intranet-samples.ts) : les ajuster ici, nulle part ailleurs.
export const ALLOWED_PAGES = {
  accueil: '/',
  journalStructure: '/Comptabilite/JournalStructure.aspx',
  extractionPaiements: '/Comptabilite/ExtractionPaiements.aspx',
  syntheseJournauxFamille: '/Comptabilite/SyntheseJournauxFamille.aspx',
  // #156 — pages de pilotage (lecture seule, filtres et exports seulement).
  benevolatValorise: '/Comptabilite/CalculBenevolatValorise.aspx',
  prestationActivites: '/Comptabilite/CalculPrestationActivites.aspx',
  chiffreAffaireAdhesions: '/Comptabilite/ChiffreAffaireAdhesions.aspx',
  donsLocaux: '/Comptabilite/DonsLocaux.aspx',
} as const;

export type IntranetPageKey = keyof typeof ALLOWED_PAGES;

export type PostbackKind = 'filter' | 'search' | 'export';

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

export function assertRequestAllowed(
  method: 'GET' | 'POST',
  path: string,
  postback?: { kind: PostbackKind; control: string },
): IntranetPageKey {
  const key = assertPageAllowed(path);
  if (method === 'GET') return key;
  if (!postback) throw new IntranetForbiddenError('POST Intranet sans postback déclaré.');
  assertPostbackAllowed(postback.kind, postback.control);
  return key;
}
