// #155 — Pages de pilotage « Chiffre d'affaire des adhésions » et « Dons
// locaux » (Intranet SGDF), lecture seule. Libellé et montant uniquement :
// aucun nom, aucune donnée sur les enfants. Rien n'est stocké.

import * as cheerio from 'cheerio';
import { withIntranet, type IntranetClient, type IntranetPage } from './client';
import { ALLOWED_PAGES } from './guard';
import { parseMontantCents } from './reste-a-encaisser';

export interface LigneRecette {
  libelle: string;
  montantCents: number;
}

export interface Recettes {
  /** Total en centimes : ligne « Total » de la page, sinon somme des lignes. */
  totalCents: number;
  lignes: LigneRecette[];
}

export interface PilotageRecettes {
  saison: string;
  adhesions: Recettes;
  donsLocaux: Recettes;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();

/** Lit le tableau « libellé / montant » d'une page de pilotage. */
export function parseRecettes(html: string): Recettes {
  const $ = cheerio.load(html);
  for (const table of $('table').toArray()) {
    const rows = $(table).find('tr').toArray();
    for (let h = 0; h < rows.length; h++) {
      const heads = $(rows[h])
        .find('th, td')
        .toArray()
        .map((c) => norm($(c).text()).trim());
      const iMontant = heads.findIndex((t) => /montant|chiffre|total|somme/.test(t));
      if (iMontant < 0 || heads.length < 2) continue;
      const iLibelle = heads.findIndex(
        (t, i) => i !== iMontant && /libelle|designation|type|structure|produit|nature|categorie|origine|source/.test(t),
      );
      const iLib = iLibelle >= 0 ? iLibelle : iMontant === 0 ? 1 : 0;
      const lignes: LigneRecette[] = [];
      let totalPage: number | null = null;
      for (const row of rows.slice(h + 1)) {
        const cells = $(row).find('td').toArray();
        if (cells.length <= Math.max(iLib, iMontant)) continue;
        const libelle = $(cells[iLib]).text().replace(/\s+/g, ' ').trim();
        const montant = parseMontantCents($(cells[iMontant]).text());
        if (montant === null) continue;
        if (/^total/.test(norm(libelle))) {
          totalPage = montant;
          continue;
        }
        if (libelle) lignes.push({ libelle, montantCents: montant });
      }
      if (totalPage === null && lignes.length === 0) continue;
      return { totalCents: totalPage ?? lignes.reduce((t, l) => t + l.montantCents, 0), lignes };
    }
  }
  throw new Error('Tableau des montants introuvable sur la page de pilotage.');
}

/** Choisit la saison dans la liste déroulante de la page et lance l'affichage. */
export async function filtrerSaison(
  client: Pick<IntranetClient, 'postFilter'>,
  page: IntranetPage,
  saison: string,
): Promise<IntranetPage> {
  if (!page.form) throw new Error('Page sans formulaire : filtres inapplicables.');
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
    .find((b) => /(recherch|afficher|valider|btnok|rafraich)/i.test(b.name));
  return client.postFilter(
    page,
    bouton ? { kind: 'search', values, button: bouton } : { kind: 'filter', values, eventTarget: select },
  );
}

async function lire(client: IntranetClient, chemin: string, saison: string): Promise<Recettes> {
  const page = await client.getPage(chemin);
  const filtree = await filtrerSaison(client, page, saison);
  return parseRecettes(filtree.html);
}

export async function pilotageRecettes(saison: string): Promise<PilotageRecettes> {
  return withIntranet(async (client) => ({
    saison,
    adhesions: await lire(client, ALLOWED_PAGES.chiffreAffaireAdhesions, saison),
    donsLocaux: await lire(client, ALLOWED_PAGES.donsLocaux, saison),
  }));
}
