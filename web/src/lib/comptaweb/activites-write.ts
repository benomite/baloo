// Création d'une activité dans Comptaweb (#180) — Administration > Activités >
// Ajouter.
//
// Le formulaire n'a pas été cartographié par une discovery : on le TROUVE au
// lieu de figer une URL. Depuis une page connue (`/exercice?m=1`), on suit le
// lien « Activités » du menu, puis le lien « Ajouter » de la liste, et on lit
// le formulaire (Symfony) : champ libellé, select catégorie, champs cachés
// (jeton CSRF compris). Tout écart de layout lève une erreur explicite plutôt
// que d'envoyer un formulaire deviné.
//
// Seule la présence de l'activité dans Comptaweb APRÈS l'envoi prouve la
// création (`activiteExiste`) : une redirection seule ne suffit pas (cf. les
// écritures « créées » hors exercice, 2026-09-11).
import * as cheerio from 'cheerio';
import { fetchHtml, ComptawebSessionExpiredError } from './http';
import {
  champsEnvoyesParLeNavigateur,
  erreursAffichees,
  posterFormulaire,
  resoudreLien,
  versLaConnexion,
  type ReponsePost,
} from './formulaire';
import type { ComptawebConfig, RefOption } from './types';

const PAGE_DEPART = '/exercice?m=1';

export interface FormulaireActivite {
  /** Page (chemin ou URL) où le formulaire a été lu. */
  formPath: string;
  /** Cible du POST. */
  actionPath: string;
  /** Champs envoyés tels quels (cachés, jeton CSRF, valeurs par défaut). */
  champs: [string, string][];
  champLibelle: string;
  champCategorie: string;
  categories: RefOption[];
}

export interface ActivitesWriteDeps {
  lire?: (config: ComptawebConfig, path: string) => Promise<string>;
  poster?: (config: ComptawebConfig, path: string, body: URLSearchParams) => Promise<ReponsePost>;
}

/** Libellé comparable : sans accents, casse, tirets ni espaces multiples. */
export function normaliserLibelle(s: string): string {
  return s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[-_'’.]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function liens($: cheerio.CheerioAPI): { href: string; texte: string }[] {
  return $('a[href]')
    .toArray()
    .map((el) => ({ href: $(el).attr('href') ?? '', texte: normaliserLibelle($(el).text()) }))
    .filter((l) => l.href && !l.href.startsWith('#') && !/^javascript:/i.test(l.href));
}

/** Lien du menu vers la liste des activités (Administration > Activités). */
export function trouverLienActivites(html: string): string | null {
  const ls = liens(cheerio.load(html));
  const parTexte = ls.find((l) => l.texte === 'activites' || l.texte === 'activite');
  if (parTexte) return parTexte.href;
  const parHref = ls.find((l) => /\/activites?(\/|\?|$)/i.test(l.href) && !/recettedepense/i.test(l.href));
  return parHref?.href ?? null;
}

/** Lien « Ajouter » de la liste des activités. */
export function trouverLienAjout(html: string): string | null {
  const ls = liens(cheerio.load(html));
  const parHref = ls.find((l) => /\/activites?\/(creer|nouveau|nouvelle|new|ajouter|add)\b/i.test(l.href));
  if (parHref) return parHref.href;
  const parTexte = ls.find((l) => /^(ajouter|creer|nouvelle activite|nouveau)\b/.test(l.texte));
  return parTexte?.href ?? null;
}

const NOM_LIBELLE = /\[(libelle|libel|nom|intitule|designation|name|label)\]$/i;
const NOM_CATEGORIE = /categ/i;

/** Lit le formulaire d'ajout d'activité d'une page, ou null s'il n'y en a pas. */
export function parseFormulaireActivite(html: string, formPath: string): FormulaireActivite | null {
  const $ = cheerio.load(html);
  for (const formEl of $('form').toArray()) {
    const form = $(formEl);
    const textes = form
      .find('input')
      .toArray()
      .filter((el) => ['', 'text'].includes(($(el).attr('type') ?? '').toLowerCase()) && $(el).attr('name'));
    const libelle = textes.find((el) => NOM_LIBELLE.test($(el).attr('name')!)) ?? (textes.length === 1 ? textes[0] : undefined);
    const selects = form.find('select[name]').toArray();
    const categorie = selects.find((el) => NOM_CATEGORIE.test($(el).attr('name')!));
    if (!libelle || !categorie) continue;

    const champLibelle = $(libelle).attr('name')!;
    const champCategorie = $(categorie).attr('name')!;
    const champs = champsEnvoyesParLeNavigateur($, form, (name) => name === champLibelle || name === champCategorie);

    const categories = $(categorie)
      .find('option')
      .toArray()
      .map((el) => ({ value: $(el).attr('value') ?? '', label: $(el).text().trim() }))
      .filter((o) => o.value !== '' && o.label.length > 0);

    return {
      formPath,
      actionPath: form.attr('action') || formPath,
      champs,
      champLibelle,
      champCategorie,
      categories,
    };
  }
  return null;
}

/** Trouve et lit le formulaire Administration > Activités > Ajouter. */
export async function lireFormulaireActivite(
  config: ComptawebConfig,
  deps: ActivitesWriteDeps = {},
): Promise<FormulaireActivite> {
  const lire = deps.lire ?? fetchHtml;

  const menu = await lire(config, PAGE_DEPART);
  const hrefListe = trouverLienActivites(menu);
  if (!hrefListe) {
    throw new Error('Lien « Activités » introuvable dans le menu Comptaweb — le layout a changé, ou le compte n’a pas accès à l’administration des activités.');
  }
  const pathListe = resoudreLien(config, PAGE_DEPART, hrefListe);
  const liste = await lire(config, pathListe);
  const surListe = parseFormulaireActivite(liste, pathListe);
  if (surListe) return surListe;

  const hrefAjout = trouverLienAjout(liste);
  if (!hrefAjout) {
    throw new Error(`Lien « Ajouter » introuvable sur la liste des activités Comptaweb (${pathListe}) — le layout a changé.`);
  }
  const pathAjout = resoudreLien(config, pathListe, hrefAjout);
  const form = parseFormulaireActivite(await lire(config, pathAjout), pathAjout);
  if (!form) {
    throw new Error(`Formulaire d'ajout d'activité introuvable sur ${pathAjout} (champ libellé + select catégorie) — le layout Comptaweb a changé.`);
  }
  return { ...form, actionPath: resoudreLien(config, pathAjout, form.actionPath) };
}

export function corpsActivite(form: FormulaireActivite, libelle: string, categorieValue: string): URLSearchParams {
  const body = new URLSearchParams();
  for (const [k, v] of form.champs) body.append(k, v);
  body.set(form.champLibelle, libelle);
  body.set(form.champCategorie, categorieValue);
  return body;
}

/**
 * Envoie le formulaire. Lève si Comptaweb refuse (formulaire ré-affiché avec
 * erreurs, HTTP ≥ 400) ou si la session a expiré (rien n'est alors créé). Une
 * réponse acceptée ne PROUVE pas la création : l'appelant relit la liste.
 */
export async function envoyerActivite(
  config: ComptawebConfig,
  form: FormulaireActivite,
  libelle: string,
  categorieValue: string,
  deps: ActivitesWriteDeps = {},
): Promise<void> {
  const poster = deps.poster ?? posterFormulaire;
  const res = await poster(config, form.actionPath, corpsActivite(form, libelle, categorieValue));
  if (res.status >= 300 && res.status < 400) {
    if (versLaConnexion(res.location)) throw new ComptawebSessionExpiredError();
    return;
  }
  const erreurs = erreursAffichees(res.body);
  // Formulaire ré-affiché (Symfony rend 200 sur un formulaire invalide) ou erreur HTTP.
  if (res.status >= 400 || erreurs.length || parseFormulaireActivite(res.body, form.formPath)) {
    throw new Error(
      `Création de l'activité rejetée par Comptaweb (HTTP ${res.status})${erreurs.length ? ` : ${erreurs.slice(0, 3).join(' | ')}` : ''}.`,
    );
  }
}

/** L'activité de ce libellé parmi celles de l'exercice de la session, ou null. */
export function activiteExiste(activites: RefOption[], libelle: string): RefOption | null {
  const cible = normaliserLibelle(libelle);
  return activites.find((a) => a.value !== '' && normaliserLibelle(a.label) === cible) ?? null;
}
