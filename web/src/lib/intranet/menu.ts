// #185 — Relevé des chemins des pages dans le menu de l'Intranet.
//
// Les chemins de la liste blanche (guard.ts) se devinent mal : l'accueil de
// l'Intranet porte dans son menu les liens vers les pages, et c'est là qu'on
// lit leur vrai chemin. Rien n'est suivi ni ajouté à la liste blanche : on
// compare, et on dit quoi corriger.

import * as cheerio from 'cheerio';
import { ALLOWED_PAGES, type IntranetPageKey } from './guard';

/** Chemins des pages .aspx du même hôte cités par les liens de la page, sans paramètres. */
export function liensDuMenu(html: string, pageUrl: string): string[] {
  const base = new URL(pageUrl);
  const $ = cheerio.load(html);
  const out = new Set<string>();
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href') ?? '';
    if (/^(javascript|mailto):/i.test(href.trim())) return;
    let url: URL;
    try {
      url = new URL(href, base);
    } catch {
      return;
    }
    if (url.host !== base.host || !/\.aspx$/i.test(url.pathname)) return;
    out.add(url.pathname);
  });
  return [...out];
}

const nomDeFichier = (path: string) => path.split('/').pop()?.toLowerCase() ?? '';

/** Chemins du menu qui portent le même nom de page (ex. SyntheseJournauxFamille.aspx). */
export function cheminsDansLeMenu(key: IntranetPageKey, liens: string[]): string[] {
  const nom = nomDeFichier(ALLOWED_PAGES[key]);
  return liens.filter((l) => nomDeFichier(l) === nom);
}

export interface RelevePage {
  page: IntranetPageKey;
  chemin: string;
  /** ok : le menu cite ce chemin ; a_corriger : il cite la page ailleurs ; absente_du_menu : il ne la cite pas. */
  statut: 'ok' | 'a_corriger' | 'absente_du_menu';
  chemins_menu: string[];
}

/** Pour chaque page de la liste blanche : son chemin, et ce que le menu en dit. */
export function releverPages(liens: string[]): RelevePage[] {
  return (Object.keys(ALLOWED_PAGES) as IntranetPageKey[])
    .filter((key) => key !== 'accueil')
    .map((key) => {
      const chemin = ALLOWED_PAGES[key];
      const menu = cheminsDansLeMenu(key, liens);
      const statut = menu.some((m) => m.toLowerCase() === chemin.toLowerCase())
        ? 'ok'
        : menu.length
          ? 'a_corriger'
          : 'absente_du_menu';
      return { page: key, chemin, statut, chemins_menu: menu };
    });
}
