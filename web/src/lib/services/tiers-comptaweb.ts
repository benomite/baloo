// Catégorie tiers d'une écriture envoyée à Comptaweb (#189).
//
// Comptaweb demande, pour chaque écriture, une « catégorie tiers » (Boutique
// (scoutik), Mon territoire, Echelon National, Autre : pas structure SGDF…)
// et parfois une « structure tiers ». Baloo garde sur le brouillon le LIBELLÉ
// de l'option choisie (`ecritures.tiers_categ` / `tiers_structure`) : il est
// résolu en id dans le formulaire Comptaweb du jour au moment de l'envoi
// (`resolveTiers`, comptaweb/ecritures-write.ts), aucun id n'est figé ici.
//
// Tiers envoyé, par ordre de priorité :
//   1. le choix porté par le brouillon (update_ecriture / create_brouillon_ecriture) ;
//   2. la proposition d'après le libellé bancaire brut (`libelle_origine`) ;
//   3. le comportement d'avant #189 : « Autre : pas structure SGDF » (id 10).

// Ancien défaut, conservé tel quel quand rien n'est choisi ni proposé.
export const TIERS_CATEG_DEFAUT_ID = '10';
export const TIERS_CATEG_DEFAUT_LABEL = 'Autre : pas structure SGDF';

export interface RegleTiers {
  /** Testé sur le libellé bancaire brut. */
  motif: RegExp;
  /** Libellé de l'option Comptaweb proposée. */
  tiers: string;
  /** Pourquoi, en clair (montré dans l'aperçu). */
  raison: string;
}

// Règles simples, testées dans l'ordre : la première qui correspond l'emporte.
// Pour en ajouter une : un motif sur le libellé bancaire, le libellé exact de
// l'option Comptaweb (casse et accents indifférents), une raison, et un cas
// dans tiers-comptaweb.test.ts.
export const REGLES_TIERS: readonly RegleTiers[] = [
  {
    motif: /scoutik|boutique\s+(du\s+)?scout/i,
    tiers: 'Boutique (scoutik)',
    raison: 'achat à la boutique du scoutisme',
  },
  {
    motif: /\bPRLV\b.*(scouts?\s+et\s+guides|\bSGDF\b)/i,
    tiers: 'Echelon National',
    raison: 'prélèvement SGDF (national)',
  },
];

export interface PropositionTiers {
  tiers_categ: string;
  raison: string;
}

export function proposerTiers(libelleBancaire: string | null | undefined): PropositionTiers | null {
  if (!libelleBancaire) return null;
  const regle = REGLES_TIERS.find((r) => r.motif.test(libelleBancaire));
  return regle ? { tiers_categ: regle.tiers, raison: regle.raison } : null;
}

export type SourceTiers = 'choisi' | 'propose' | 'defaut';

export interface TiersAEnvoyer {
  /** Libellé de l'option Comptaweb ; null = l'id par défaut (TIERS_CATEG_DEFAUT_ID). */
  tiers_categ: string | null;
  tiers_structure: string | null;
  source: SourceTiers;
  raison?: string;
}

function vide(s: string | null | undefined): boolean {
  return !s || !s.trim();
}

export function tiersAEnvoyer(ecr: {
  tiers_categ?: string | null;
  tiers_structure?: string | null;
  libelle_origine?: string | null;
}): TiersAEnvoyer {
  if (!vide(ecr.tiers_categ)) {
    return {
      tiers_categ: ecr.tiers_categ!.trim(),
      tiers_structure: vide(ecr.tiers_structure) ? null : ecr.tiers_structure!.trim(),
      source: 'choisi',
    };
  }
  const p = proposerTiers(ecr.libelle_origine);
  if (p) return { tiers_categ: p.tiers_categ, tiers_structure: null, source: 'propose', raison: p.raison };
  return { tiers_categ: null, tiers_structure: null, source: 'defaut' };
}

// Champs tiers du `CreateEcritureInput` : l'id par défaut, que le libellé
// (s'il y en a un) remplace à l'envoi.
export function tiersPourInput(t: TiersAEnvoyer): {
  tiersCategId: string;
  tiersStructureId: string;
  tiersCategLabel?: string;
  tiersStructureLabel?: string;
} {
  return {
    tiersCategId: TIERS_CATEG_DEFAUT_ID,
    tiersStructureId: '',
    ...(t.tiers_categ ? { tiersCategLabel: t.tiers_categ } : {}),
    ...(t.tiers_structure ? { tiersStructureLabel: t.tiers_structure } : {}),
  };
}
