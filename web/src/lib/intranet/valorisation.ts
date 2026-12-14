// #156 — Pages de pilotage « Calcul du bénévolat valorisé » et « Calcul de la
// prestation activités » (subvention CAF) de l'Intranet : lecture seule.
// On ne garde que des libellés de calcul, des quantités et des montants en
// centimes ; rien n'est stocké.

import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import { withIntranet, type IntranetClient, type IntranetPage } from './client';
import { ALLOWED_PAGES } from './guard';
import { parseMontantCents } from './reste-a-encaisser';

export interface ElementCalcul {
  libelle: string;
  /** Quantité affichée (heures, journées…), null si la ligne n'en a pas. */
  quantite: number | null;
  /** Montant affiché en centimes (taux compris), null si la ligne n'en a pas. */
  montantCents: number | null;
}

export interface CalculValorise {
  /** Montant total de la page, en centimes. */
  montantCents: number;
  /** Éléments du calcul affichés par la page (hors ligne de total). */
  elements: ElementCalcul[];
}

export interface Valorisation {
  saison: string;
  benevolat_valorise: CalculValorise;
  prestation_activites: CalculValorise;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

const clean = (s: string) => s.replace(/[\s  ]+/g, ' ').trim();

function parseQuantite(raw: string): number | null {
  const s = raw.replace(/[\s  ]/g, '').replace(',', '.');
  return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : null;
}

/**
 * Lit le tableau de calcul : une ligne = un libellé, puis une quantité
 * (nombre nu) et/ou un montant (nombre avec « € » ou décimales).
 * La ligne de total est celle dont le libellé dit « total », sinon celle qui
 * porte le mot-clé de la page (`motCle`).
 */
const COLONNE_PERSONNE = /\b(nom|prenom|enfant|jeune|naissance|adherent|beneficiaire|famille)s?\b/;

/** Un tableau de détail (une ligne par personne) : jamais lu. */
function tableauDePersonnes($: cheerio.CheerioAPI, table: cheerio.Cheerio<AnyNode>): boolean {
  const premiere = table
    .find('tr')
    .toArray()
    .find((tr) => $(tr).closest('table')[0] === table[0]);
  if (!premiere) return false;
  return $(premiere)
    .children('th,td')
    .toArray()
    .some((c) => COLONNE_PERSONNE.test(norm(clean($(c).text()))));
}

export function parseCalcul(html: string, motCle: RegExp): CalculValorise {
  const $ = cheerio.load(html);
  type Ligne = ElementCalcul & { total: boolean; cle: boolean };
  const tableaux: Ligne[][] = [];
  $('table').each((_, t) => {
    const table = $(t);
    if (tableauDePersonnes($, table)) return;
    const lignes: Ligne[] = [];
    table.find('tr').each((_, tr) => {
      if ($(tr).closest('table')[0] !== t) return;
      const cells = $(tr).children('td').toArray();
      if (cells.length < 2) return;
      const libelle = clean($(cells[0]).text());
      if (!libelle) return;
      let quantite: number | null = null;
      let montantCents: number | null = null;
      for (const c of cells.slice(1)) {
        const txt = clean($(c).text());
        if (!txt) continue;
        if (/[€,]/.test(txt) || /^[-−–(]/.test(txt)) montantCents = parseMontantCents(txt);
        else quantite = parseQuantite(txt);
      }
      if (quantite === null && montantCents === null) return;
      const n = norm(libelle);
      lignes.push({ libelle, quantite, montantCents, total: /^total/.test(n), cle: motCle.test(n) });
    });
    tableaux.push(lignes);
  });
  // Seul le tableau du calcul (celui de la ligne de total) est lu.
  const avec = (f: (l: Ligne) => boolean) => tableaux.find((tb) => tb.some((l) => f(l) && l.montantCents !== null));
  const lignes = avec((l) => l.total) ?? avec((l) => l.cle) ?? [];
  const total =
    lignes.find((l) => l.total && l.montantCents !== null) ?? lignes.find((l) => l.cle && l.montantCents !== null);
  if (!total || total.montantCents === null) throw new Error('Montant introuvable dans la page de calcul.');
  return {
    montantCents: total.montantCents,
    elements: lignes
      .filter((l) => l !== total)
      .map(({ libelle, quantite, montantCents }) => ({ libelle, quantite, montantCents })),
  };
}

export const parseBenevolatValorise = (html: string) => parseCalcul(html, /benevolat|valoris/);
export const parsePrestationActivites = (html: string) => parseCalcul(html, /prestation/);

/** Choisit la saison dans la liste déroulante et lance l'affichage (postback de filtre / recherche). */
export async function choisirSaison(
  client: Pick<IntranetClient, 'postFilter'>,
  page: IntranetPage,
  saison: string,
): Promise<IntranetPage> {
  if (!page.form) throw new Error('Page sans formulaire : saison inapplicable.');
  const $ = cheerio.load(page.html);
  const values: Record<string, string> = {};
  let select: string | null = null;
  $('select').each((_, el) => {
    const name = $(el).attr('name');
    if (!name || select) return;
    const opt = $(el)
      .find('option')
      .toArray()
      .find((o) => norm($(o).text()).includes(norm(saison)) || $(o).attr('value') === saison);
    if (opt) {
      select = name;
      values[name] = $(opt).attr('value') ?? $(opt).text();
    }
  });
  if (!select) throw new Error(`Saison « ${saison} » absente des filtres de la page.`);
  const bouton = $('input[type="submit"], button[type="submit"]')
    .toArray()
    .map((el) => ({ name: $(el).attr('name') ?? '', value: $(el).attr('value') ?? $(el).text() }))
    .find((b) => /(recherch|afficher|valider|btnok|rafraich|calcul)/i.test(b.name));
  return client.postFilter(
    page,
    bouton ? { kind: 'search', values, button: bouton } : { kind: 'filter', values, eventTarget: select },
  );
}

export async function lireValorisation(saison: string): Promise<Valorisation> {
  return withIntranet(async (client) => {
    const lire = async (path: string) => choisirSaison(client, await client.getPage(path), saison);
    const benevolat = await lire(ALLOWED_PAGES.benevolatValorise);
    const prestation = await lire(ALLOWED_PAGES.prestationActivites);
    return {
      saison,
      benevolat_valorise: parseBenevolatValorise(benevolat.html),
      prestation_activites: parsePrestationActivites(prestation.html),
    };
  });
}
