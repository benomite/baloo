// Rapprochement des paiements des familles (Intranet) avec ce que Baloo sait
// déjà (#117). Fonction pure : aucune lecture ni écriture ici. Rien de l'Intranet
// n'est stocké ; la sortie ne montre que famille, montant, date et type
// (la référence Intranet sert au calcul mais n'est jamais renvoyée).

import type { PaiementFamille, TypePaiement } from './paiements';

export const TOLERANCE_JOURS = 7;

export interface DepotBaloo {
  id: string;
  date: string; // AAAA-MM-JJ
  montant_centimes: number;
  /** Texte libre où un numéro de remise / bordereau peut figurer (id, notes…). */
  texte?: string | null;
}

export interface CreditBancaire {
  id: string;
  date: string;
  montant_centimes: number;
  libelle: string;
}

export interface DonneesBaloo {
  depots_cheques: DepotBaloo[]; // type_depot = banque
  depots_ancv: DepotBaloo[]; // type_depot = ancv
  depots_especes: DepotBaloo[];
  credits_bancaires: CreditBancaire[];
}

export interface PaiementSorti {
  famille: string;
  montant_centimes: number;
  date: string;
  type: string;
}

export interface ElementBaloo {
  source: 'depot_cheques' | 'depot_ancv' | 'depot_especes' | 'ligne_bancaire';
  id: string;
  date: string;
  montant_centimes: number;
  libelle?: string;
}

export interface Rapproche {
  baloo: ElementBaloo;
  paiements: PaiementSorti[];
  total_centimes: number;
}

export interface ResultatType {
  mode: 'depots' | 'virements' | 'totaux_comptes' | 'non_rapprochable_ici';
  intranet: { nombre: number; total_centimes: number };
  rapproches: Rapproche[];
  /** Déclaré dans l'Intranet, argent introuvable dans Baloo. */
  intranet_sans_argent: PaiementSorti[];
  /** Reçu dans Baloo, non déclaré dans l'Intranet. */
  baloo_non_declare: ElementBaloo[];
  /** Mode `totaux_comptes` : comparaison des totaux avec les crédits bancaires au libellé reconnu. */
  comparaison_totaux?: { intranet_centimes: number; banque_centimes: number; ecart_centimes: number };
  note?: string;
}

export interface RapprochementResult {
  du: string;
  au: string;
  par_type: Record<string, ResultatType>;
}

const MODE_PAR_TYPE: Record<string, ResultatType['mode']> = {
  cheque: 'depots',
  ancv: 'depots',
  especes: 'depots',
  virement: 'virements',
  cb_terminal: 'totaux_comptes',
  paiement_en_ligne: 'totaux_comptes',
};

const RE_VIREMENT = /(\bvir\b|virement|\bvir\.)/i;
const RE_CARTE_TERMINAL = /(sumup|\btpe\b|terminal|remise cb|\bcb\b|carte)/i;
const RE_EN_LIGNE = /(helloasso|lemon ?way|payline|stripe|paypal|en ligne|internet|\bweb\b)/i;

const estVirementNu = (libelle: string) =>
  RE_VIREMENT.test(libelle) && !RE_EN_LIGNE.test(libelle) && !RE_CARTE_TERMINAL.test(libelle);

const jours = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86_400_000);
};
const ecartJours = (a: string, b: string) => Math.abs(jours(a) - jours(b));
const somme = (xs: { montant_centimes: number }[]) => xs.reduce((s, x) => s + x.montant_centimes, 0);

const sortie = (p: PaiementFamille): PaiementSorti => ({
  famille: p.famille,
  montant_centimes: p.montant_centimes,
  date: p.date,
  type: p.type,
});

const dansPeriode = (date: string, du: string, au: string) => date >= du && date <= au;

/** Regroupe en lots : par référence (remise/bordereau) si l'export en donne une, sinon par date. */
function lots(paiements: PaiementFamille[]): PaiementFamille[][] {
  const m = new Map<string, PaiementFamille[]>();
  for (const p of paiements) {
    const k = p.reference ? `ref:${p.reference}` : `date:${p.date}`;
    (m.get(k) ?? m.set(k, []).get(k)!).push(p);
  }
  return [...m.values()];
}

function rapprocherDepots(
  paiements: PaiementFamille[],
  depots: DepotBaloo[],
  source: ElementBaloo['source'],
  du: string,
  au: string,
): Pick<ResultatType, 'rapproches' | 'intranet_sans_argent' | 'baloo_non_declare'> {
  const utilises = new Set<string>();
  const rapproches: Rapproche[] = [];
  const sansArgent: PaiementSorti[] = [];
  for (const lot of lots(paiements)) {
    const total = lot.reduce((s, p) => s + p.montant_centimes, 0);
    const ref = lot[0].reference;
    const dateLot = lot.map((p) => p.date).sort().at(-1)!;
    const candidats = depots
      .filter((d) => !utilises.has(d.id) && d.montant_centimes === total)
      .map((d) => ({
        d,
        parRef: !!ref && `${d.id} ${d.texte ?? ''}`.toLowerCase().includes(ref.toLowerCase()),
        ecart: ecartJours(d.date, dateLot),
      }))
      .filter((c) => c.parRef || c.ecart <= TOLERANCE_JOURS)
      .sort((a, b) => Number(b.parRef) - Number(a.parRef) || a.ecart - b.ecart);
    const choisi = candidats[0]?.d;
    if (!choisi) {
      sansArgent.push(...lot.map(sortie));
      continue;
    }
    utilises.add(choisi.id);
    rapproches.push({
      baloo: { source, id: choisi.id, date: choisi.date, montant_centimes: choisi.montant_centimes },
      paiements: lot.map(sortie),
      total_centimes: total,
    });
  }
  const nonDeclares: ElementBaloo[] = depots
    .filter((d) => !utilises.has(d.id) && dansPeriode(d.date, du, au))
    .map((d) => ({ source, id: d.id, date: d.date, montant_centimes: d.montant_centimes }));
  return { rapproches, intranet_sans_argent: sansArgent, baloo_non_declare: nonDeclares };
}

function rapprocherVirements(
  paiements: PaiementFamille[],
  credits: CreditBancaire[],
  du: string,
  au: string,
): Pick<ResultatType, 'rapproches' | 'intranet_sans_argent' | 'baloo_non_declare'> {
  const utilises = new Set<string>();
  const rapproches: Rapproche[] = [];
  const sansArgent: PaiementSorti[] = [];
  for (const p of paiements) {
    const c = credits
      .filter((x) => !utilises.has(x.id) && x.montant_centimes === p.montant_centimes && ecartJours(x.date, p.date) <= TOLERANCE_JOURS)
      .sort((a, b) => ecartJours(a.date, p.date) - ecartJours(b.date, p.date))[0];
    if (!c) {
      sansArgent.push(sortie(p));
      continue;
    }
    utilises.add(c.id);
    rapproches.push({
      baloo: { source: 'ligne_bancaire', id: c.id, date: c.date, montant_centimes: c.montant_centimes, libelle: c.libelle },
      paiements: [sortie(p)],
      total_centimes: p.montant_centimes,
    });
  }
  // Seuls les crédits dont le libellé dit « virement » comptent comme reçus non déclarés :
  // les autres recettes (chèques, subventions…) n'ont pas à figurer à l'Intranet.
  const nonDeclares: ElementBaloo[] = credits
    .filter((c) => !utilises.has(c.id) && estVirementNu(c.libelle) && dansPeriode(c.date, du, au))
    .map((c) => ({ source: 'ligne_bancaire', id: c.id, date: c.date, montant_centimes: c.montant_centimes, libelle: c.libelle }));
  return { rapproches, intranet_sans_argent: sansArgent, baloo_non_declare: nonDeclares };
}

export function rapprocherPaiementsFamilles(
  paiements: PaiementFamille[],
  baloo: DonneesBaloo,
  du: string,
  au: string,
  type?: TypePaiement,
): RapprochementResult {
  const types = [...new Set(paiements.map((p) => p.type))];
  if (type && !types.includes(type)) types.push(type);
  const par_type: Record<string, ResultatType> = {};

  for (const t of types.filter((x) => !type || x === type)) {
    const ps = paiements.filter((p) => p.type === t);
    const intranet = { nombre: ps.length, total_centimes: somme(ps) };
    const mode = MODE_PAR_TYPE[t] ?? 'non_rapprochable_ici';
    let res: ResultatType;
    if (mode === 'depots') {
      const [depots, source] =
        t === 'cheque'
          ? ([baloo.depots_cheques, 'depot_cheques'] as const)
          : t === 'ancv'
            ? ([baloo.depots_ancv, 'depot_ancv'] as const)
            : ([baloo.depots_especes, 'depot_especes'] as const);
      res = { mode, intranet, ...rapprocherDepots(ps, depots, source, du, au) };
    } else if (mode === 'virements') {
      res = { mode, intranet, ...rapprocherVirements(ps, baloo.credits_bancaires, du, au) };
    } else if (mode === 'totaux_comptes') {
      const re = t === 'cb_terminal' ? RE_CARTE_TERMINAL : RE_EN_LIGNE;
      const credits = baloo.credits_bancaires.filter((c) => re.test(c.libelle) && dansPeriode(c.date, du, au));
      if (credits.length) {
        const banque = somme(credits);
        res = {
          mode,
          intranet,
          rapproches: [],
          intranet_sans_argent: [],
          baloo_non_declare: [],
          comparaison_totaux: {
            intranet_centimes: intranet.total_centimes,
            banque_centimes: banque,
            ecart_centimes: banque - intranet.total_centimes,
          },
          note: `${credits.length} crédit(s) bancaire(s) au libellé reconnu ; comparaison des totaux seulement.`,
        };
      } else {
        res = {
          mode: 'non_rapprochable_ici',
          intranet,
          rapproches: [],
          intranet_sans_argent: [],
          baloo_non_declare: [],
          note: 'Aucun crédit bancaire au libellé reconnaissable : non rapprochable ici, totaux seulement.',
        };
      }
    } else {
      res = {
        mode,
        intranet,
        rapproches: [],
        intranet_sans_argent: [],
        baloo_non_declare: [],
        note: 'Pas de mouvement d’argent à retrouver pour ce type : non rapprochable ici, totaux seulement.',
      };
    }
    par_type[t] = res;
  }

  // Dépôts Baloo d'un type absent de l'Intranet sur la période : reçus mais non déclarés.
  const manquants: [string, DepotBaloo[], ElementBaloo['source']][] = [
    ['cheque', baloo.depots_cheques, 'depot_cheques'],
    ['ancv', baloo.depots_ancv, 'depot_ancv'],
    ['especes', baloo.depots_especes, 'depot_especes'],
  ];
  for (const [t, depots, source] of manquants) {
    if (par_type[t] || (type && type !== t)) continue;
    const nd = depots.filter((d) => dansPeriode(d.date, du, au));
    if (!nd.length) continue;
    par_type[t] = {
      mode: 'depots',
      intranet: { nombre: 0, total_centimes: 0 },
      rapproches: [],
      intranet_sans_argent: [],
      baloo_non_declare: nd.map((d) => ({ source, id: d.id, date: d.date, montant_centimes: d.montant_centimes })),
    };
  }
  if (!par_type.virement && (!type || type === 'virement')) {
    const nd = baloo.credits_bancaires.filter((c) => estVirementNu(c.libelle) && dansPeriode(c.date, du, au));
    if (nd.length) {
      par_type.virement = {
        mode: 'virements',
        intranet: { nombre: 0, total_centimes: 0 },
        rapproches: [],
        intranet_sans_argent: [],
        baloo_non_declare: nd.map((c) => ({
          source: 'ligne_bancaire',
          id: c.id,
          date: c.date,
          montant_centimes: c.montant_centimes,
          libelle: c.libelle,
        })),
      };
    }
  }

  return { du, au, par_type };
}
