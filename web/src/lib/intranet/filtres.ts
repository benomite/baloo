// #193 — Filtres communs des pages Intranet : saison (liste déroulante) et
// champs de dates. Le libellé d'une saison varie d'une page à l'autre
// (« 2026-2027 », « 2026/2027 », « Saison 2026 - 2027 », « 2026-27 ») : on
// compare les années, pas le texte. Quand rien ne correspond, l'erreur cite
// les options réellement lues, pour corriger sans deviner.

import * as cheerio from 'cheerio';

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .trim();

/** Années de début et de fin d'une saison (« 2026-2027 », « 2026/2027 », « 2026 - 27 »). */
export function anneesSaison(saison: string): { debut: number; fin: number } | null {
  let m = saison.match(/(?<!\d)(\d{4})\s*[-/–_ ]\s*(\d{4})(?!\d)/);
  if (m && Number(m[2]) === Number(m[1]) + 1) return { debut: Number(m[1]), fin: Number(m[2]) };
  m = saison.match(/(?<!\d)(\d{4})\s*[-/–_]\s*(\d{2})(?!\d)/);
  if (m && (Number(m[1]) + 1) % 100 === Number(m[2])) return { debut: Number(m[1]), fin: Number(m[1]) + 1 };
  return null;
}

export interface OptionSaison {
  /** Nom de la liste déroulante. */
  select: string;
  /** Valeur à poster. */
  value: string;
  /** Libellé affiché. */
  libelle: string;
}

/**
 * Option de saison, par ordre de confiance (toutes listes confondues) :
 * libellé ou valeur identique, puis mêmes années de début et de fin, puis
 * l'année de fin seule (« Saison 2027 ») dans une liste qui parle de saison.
 */
export function trouverOptionSaison(html: string, saison: string): OptionSaison | null {
  const $ = cheerio.load(html);
  const voulu = anneesSaison(saison);
  const candidats: Array<OptionSaison & { rang: number }> = [];
  $('select').each((_, sel) => {
    const name = $(sel).attr('name');
    if (!name) return;
    const options = $(sel).find('option').toArray();
    const parleDeSaison = /saison/i.test(name) || options.some((o) => /saison/.test(norm($(o).text())));
    for (const o of options) {
      const libelle = $(o).text().replace(/\s+/g, ' ').trim();
      const value = $(o).attr('value') ?? libelle;
      let rang = 0;
      if (norm(libelle).includes(norm(saison)) || value === saison) rang = 3;
      else if (voulu) {
        const a = anneesSaison(libelle) ?? anneesSaison(value);
        if (a && a.debut === voulu.debut && a.fin === voulu.fin) rang = 2;
        else if (parleDeSaison && new RegExp(`^(saison )?${voulu.fin}$`).test(norm(libelle))) rang = 1;
      }
      if (rang) candidats.push({ select: name, value, libelle, rang });
    }
  });
  const meilleur = candidats.sort((a, b) => b.rang - a.rang)[0];
  return meilleur ? { select: meilleur.select, value: meilleur.value, libelle: meilleur.libelle } : null;
}

export function aUneListeDeSaison(html: string): boolean {
  const $ = cheerio.load(html);
  return $('select')
    .toArray()
    .some((sel) => {
      const libelles = $(sel)
        .find('option')
        .toArray()
        .map((o) => $(o).text());
      return /saison/i.test($(sel).attr('name') ?? '') || libelles.some((l) => /saison/.test(norm(l)) || anneesSaison(l) !== null);
    });
}

/**
 * Listes déroulantes de la page et leurs options (libellés), pour les messages
 * d'erreur. Seules les listes de période (nom ou options qui parlent de
 * saison / année) sont détaillées : une liste de familles n'est que comptée.
 */
export function optionsDesListes(html: string, max = 12): string {
  const $ = cheerio.load(html);
  const listes = $('select')
    .toArray()
    .map((sel) => {
      const name = $(sel).attr('name') ?? '(sans nom)';
      const options = $(sel)
        .find('option')
        .toArray()
        .map((o) => $(o).text().replace(/\s+/g, ' ').trim() || `(valeur ${$(o).attr('value') ?? ''})`);
      const periode = /(saison|periode|annee|exercice|year)/i.test(name) || options.some((o) => /(?<!\d)\d{4}(?!\d)/.test(o));
      if (!periode) return `${name} = ${options.length} options (pas une liste de période)`;
      const extrait = options.slice(0, max).map((o) => `« ${o} »`).join(', ');
      const reste = options.length > max ? `, … (${options.length} options)` : '';
      return `${name} = ${options.length ? extrait + reste : '(aucune option)'}`;
    });
  return listes.length ? `Listes lues : ${listes.join(' ; ')}.` : 'Aucune liste déroulante dans la page.';
}

export class SaisonAbsenteError extends Error {
  constructor(saison: string, html: string) {
    super(
      `Saison « ${saison} » absente des filtres de la page. ${optionsDesListes(html)} Si la saison y figure sous un autre libellé, passer ce libellé tel quel.`,
    );
    this.name = 'SaisonAbsenteError';
  }
}

// --- Champs de dates -------------------------------------------------------

const DEBUT = /(debut|datedu|startdate|datestart|^(txt|tb|dt|dp|rdp|cal)?_?du$)/i;
const FIN = /(datefin|findate|enddate|dateend|dateau|^(txt|tb|dt|dp|rdp|cal)?_?(fin|au)$)/i;

/**
 * Champs « date de début » et « date de fin » du formulaire, par segment de
 * nom ASP.NET (`ctl00$MainContent$tbDateDebut`, `…$rdpDebut$dateInput`). Les
 * champs techniques (`__VIEWSTATE`…, états clients JSON) sont exclus.
 */
export function champsDates(fields: Record<string, string>): { debut: string[]; fin: string[] } {
  const out = { debut: [] as string[], fin: [] as string[] };
  for (const [name, value] of Object.entries(fields)) {
    if (/clientstate$/i.test(name) || /^\s*[[{]/.test(value)) continue;
    const segments = name.split('$').filter((s) => s && !s.startsWith('__') && s.toLowerCase() !== 'dateinput');
    if (!segments.length) continue;
    if (segments.some((s) => DEBUT.test(s))) out.debut.push(name);
    else if (segments.some((s) => FIN.test(s))) out.fin.push(name);
  }
  return out;
}

/** Date AAAA-MM-JJ au format du champ : celui de sa valeur actuelle, sinon JJ/MM/AAAA. */
export function valeurDate(iso: string, actuelle = ''): string {
  if (/^\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(actuelle)) return `${iso}-00-00-00`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(actuelle)) return iso;
  return iso.split('-').reverse().join('/');
}

/** Valeurs à poster pour une période, sur tous les champs de dates reconnus. */
export function valeursPeriode(fields: Record<string, string>, du: string, au: string): Record<string, string> {
  const { debut, fin } = champsDates(fields);
  const values: Record<string, string> = {};
  for (const n of debut) values[n] = valeurDate(du, fields[n]);
  for (const n of fin) values[n] = valeurDate(au, fields[n]);
  return values;
}
