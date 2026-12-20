// #193 — Ce que l'Intranet renvoie vraiment au postback d'export. Un fichier
// CSV, un « Excel » qui n'est qu'un tableau HTML en pièce jointe, un vrai
// classeur (binaire), ou… une page HTML : session non reconnue, page d'erreur,
// ou la page elle-même réaffichée parce que le clic d'export n'a pas été pris.
// Dans ce dernier cas, l'erreur décrit la réponse (sans en recopier le corps :
// il peut porter des noms) pour qu'on sache quoi corriger.

import * as cheerio from 'cheerio';
import type { IntranetDownload } from './client';

export type ContenuExport =
  | { type: 'csv'; texte: string }
  | { type: 'html'; html: string; pieceJointe: boolean }
  | { type: 'binaire'; format: 'xlsx' | 'xls' };

export function decodeTexte(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

/** Nature du contenu, d'après ses premiers octets plutôt que d'après l'en-tête Content-Type. */
export function analyserExport(file: IntranetDownload): ContenuExport {
  const b = file.bytes;
  if (b[0] === 0x50 && b[1] === 0x4b) return { type: 'binaire', format: 'xlsx' };
  if (b[0] === 0xd0 && b[1] === 0xcf && b[2] === 0x11 && b[3] === 0xe0) return { type: 'binaire', format: 'xls' };
  const texte = decodeTexte(b).replace(/^﻿/, '');
  if (/^\s*<(!doctype|html|head|body|table|\?xml|meta|div|form)/i.test(texte)) {
    const pieceJointe =
      /attachment|filename/i.test(file.disposition ?? '') ||
      file.filename !== null ||
      /excel|spreadsheet/i.test(file.contentType);
    return { type: 'html', html: texte, pieceJointe };
  }
  return { type: 'csv', texte };
}

/** Lignes (cellules texte) de chaque tableau HTML, pour un export « Excel » en HTML. */
export function tableauxHtml(html: string): string[][][] {
  const $ = cheerio.load(html);
  return $('table')
    .toArray()
    .map((t) =>
      $(t)
        .find('tr')
        .toArray()
        // Lignes du tableau lui-même (pas celles d'un tableau imbriqué).
        .filter((tr) => $(tr).closest('table')[0] === t)
        .map((tr) =>
          $(tr)
            .children('th, td')
            .toArray()
            .map((c) => $(c).text().replace(/\s+/g, ' ').trim()),
        ),
    );
}

export interface ContexteExport {
  /** Page lue, ex. « Extraction des paiements ». */
  page: string;
  /** Clé de la page dans ALLOWED_PAGES, pour le relevé d'échantillons. */
  cle: string;
  /** Contrôle d'export posté (nom ASP.NET). */
  controle: string;
  /** Champs de dates remplis (vide : aucun reconnu). */
  dates: string[];
  /** Une recherche a-t-elle été postée avant l'export ? */
  recherche: boolean;
}

const MESSAGE = /(error|erreur|validat|alert|message|avertis|warning|info)/i;

/** Messages visibles de la page (erreurs, validateurs, alertes), courts et dédoublonnés. */
function messagesVisibles($: cheerio.CheerioAPI): string[] {
  const out: string[] = [];
  $('[class], [id]').each((_, el) => {
    const $el = $(el);
    if ((el as { tagName?: string }).tagName === 'input' || (el as { tagName?: string }).tagName === 'script') return;
    if (!MESSAGE.test(`${$el.attr('class') ?? ''} ${$el.attr('id') ?? ''}`)) return;
    if (/display\s*:\s*none|visibility\s*:\s*hidden/i.test($el.attr('style') ?? '')) return;
    if ($el.find('[class], [id]').toArray().some((c) => MESSAGE.test(`${$(c).attr('class') ?? ''} ${$(c).attr('id') ?? ''}`))) return;
    const t = $el.text().replace(/\s+/g, ' ').trim();
    if (t && t.length <= 300 && !out.includes(t)) out.push(t.length > 160 ? `${t.slice(0, 157)}…` : t);
  });
  return out.slice(0, 3);
}

/** Liens ou scripts de la page qui pointent vers un fichier (téléchargement en deux temps). */
function liensFichier($: cheerio.CheerioAPI): string[] {
  const FICHIER = /([\w./-]*\.(csv|xlsx?|ashx)\b[^'"\s)]*|[\w./-]*(telecharg|download)[\w./?=&-]*)/i;
  const out = new Set<string>();
  $('a[href], iframe[src], form[action]').each((_, el) => {
    const v = $(el).attr('href') ?? $(el).attr('src') ?? $(el).attr('action') ?? '';
    const m = v.match(FICHIER);
    if (m) out.add(m[0]);
  });
  $('script').each((_, el) => {
    const m = $(el).text().match(/(?:window\.open|location(?:\.href)?\s*=)\s*\(?\s*['"]([^'"]+)['"]/i);
    if (m && FICHIER.test(m[1])) out.add(m[1]);
  });
  return [...out].slice(0, 3);
}

/** Une phrase qui dit ce qu'est la page HTML reçue à la place du fichier. */
export function decrireReponseHtml(html: string, file: IntranetDownload, ctx: ContexteExport): string {
  const $ = cheerio.load(html);
  const titre = $('title').first().text().replace(/\s+/g, ' ').trim();
  const entete = [
    file.status ? `HTTP ${file.status}` : null,
    file.contentType,
    file.disposition ? `Content-Disposition « ${file.disposition} »` : 'sans pièce jointe',
  ]
    .filter(Boolean)
    .join(', ');
  let nature: string;
  if ($('input[type=password]').length || /auth\.sgdf\.fr|connexion|login|identification/i.test(`${titre} ${$('form').attr('action') ?? ''}`)) {
    nature =
      "c'est une page de connexion : la session n'est pas reconnue pour l'export (relancer `intranet_connexion`, au besoin avec `cookie`)";
  } else if (/erreur|error/i.test(titre)) {
    nature = `c'est une page d'erreur de l'Intranet (« ${titre} »)`;
  } else if (html.includes(ctx.controle)) {
    nature = `l'Intranet a réaffiché la page ${ctx.page}${titre ? ` (« ${titre} »)` : ''} sans envoyer de fichier : le clic sur ${ctx.controle} n'a pas été pris comme un export`;
  } else {
    nature = `page « ${titre || 'sans titre'} »`;
  }
  const messages = messagesVisibles($);
  const liens = liensFichier($);
  return [
    `L'export de la page ${ctx.page} a renvoyé une page HTML au lieu du fichier (${entete}) : ${nature}.`,
    messages.length ? `Messages de la page : ${messages.map((m) => `« ${m} »`).join(' ; ')}.` : 'Aucun message d’erreur visible dans la page.',
    liens.length ? `La page cite un fichier : ${liens.join(', ')} (téléchargement en deux temps ? cette adresse n'est pas dans la liste blanche).` : null,
    `Postback envoyé : ${ctx.controle}${ctx.recherche ? ', après une recherche' : ''} ; dates : ${ctx.dates.length ? ctx.dates.join(', ') : 'aucun champ de date reconnu'}.`,
    `Relever la page et sa réponse avec \`pnpm intranet:echantillons ${ctx.cle}\`.`,
  ]
    .filter(Boolean)
    .join(' ');
}
