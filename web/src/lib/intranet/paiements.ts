// Extraction des paiements des familles (#114) — lecture seule, rien n'est
// stocké. L'export détaillé est parsé par nom d'en-tête ; seules les colonnes
// famille, montant, date, type et référence sont gardées : tout le reste
// (enfant, naissance, adresse, e-mail…) est abandonné dès le parsing.

import * as cheerio from 'cheerio';
import { withIntranet, type IntranetClient, type IntranetDownload, type IntranetPage } from './client';
import { ALLOWED_PAGES, assertPostbackAllowed } from './guard';
import { valeursPeriode } from './filtres';
import { analyserExport, decrireReponseHtml, tableauxHtml, type ContexteExport } from './reponse-export';

export type TypePaiement =
  | 'cheque'
  | 'ancv'
  | 'especes'
  | 'cb_terminal'
  | 'paiement_en_ligne'
  | 'ajustement'
  | 'virement';

export const TYPES_PAIEMENT: TypePaiement[] = [
  'cheque',
  'ancv',
  'especes',
  'cb_terminal',
  'paiement_en_ligne',
  'ajustement',
  'virement',
];

export interface PaiementFamille {
  date: string; // AAAA-MM-JJ
  famille: string;
  montant_centimes: number;
  type: TypePaiement | string; // libellé brut si type inconnu
  reference: string | null;
}

export interface PaiementsResult {
  du: string;
  au: string;
  type: TypePaiement | null;
  paiements: PaiementFamille[];
  totaux_par_type: Record<string, { nombre: number; montant_centimes: number }>;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

export function normaliseType(raw: string): TypePaiement | string {
  const t = norm(raw);
  if (/ancv|vacances/.test(t)) return 'ancv';
  if (/cheque/.test(t)) return 'cheque';
  if (/espece/.test(t)) return 'especes';
  if (/(ligne|internet|web|securise)/.test(t)) return 'paiement_en_ligne';
  if (/(terminal|tpe|\bcb\b|carte)/.test(t)) return 'cb_terminal';
  if (/(ajust|regul)/.test(t)) return 'ajustement';
  if (/virement/.test(t)) return 'virement';
  return raw.trim();
}

export function parseMontantCentimes(raw: string): number | null {
  const s = raw.replace(/[\s  €]/g, '').replace(',', '.');
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Math.round(parseFloat(s) * 100);
}

export function parseDateIso(raw: string): string | null {
  const t = raw.trim();
  let m = t.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})/);
  if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
  m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function splitCsv(text: string, sep: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      row.push(cur);
      cur = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cur);
      cur = '';
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else cur += c;
  }
  row.push(cur);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows;
}

// Colonne retenue = en-tête normalisé qui correspond ; la première trouvée gagne.
const COLONNES = {
  date: /^date( (de )?(paiement|reglement|encaissement|operation))?$/,
  famille: /^(famille|nom (de la )?famille|payeur|nom payeur)$/,
  montant: /^(montant|somme)( .*)?$/,
  type: /^(type|mode|moyen)( de)?( paiement| reglement)?$/,
  reference: /(reference|remise|bordereau|depot)/,
} as const;

/** Parse l'export détaillé (CSV). Les colonnes inconnues ne sont jamais lues. */
export function parseExtractionPaiements(csv: string): PaiementFamille[] {
  const text = csv.replace(/^﻿/, '');
  const first = text.split(/\r?\n/, 1)[0] ?? '';
  const sep = first.split(';').length >= first.split(',').length ? ';' : ',';
  return parseLignesPaiements(splitCsv(text, sep));
}

const aLesColonnes = (row: string[]) =>
  (['date', 'famille', 'montant', 'type'] as const).every((k) => row.map(norm).some((h) => COLONNES[k].test(h)));

/**
 * #193 — Export « Excel » qui n'est qu'un tableau HTML : le tableau dont une
 * ligne porte les colonnes attendues est lu comme le CSV (mêmes colonnes
 * gardées, le reste abandonné).
 */
export function parseExtractionPaiementsHtml(html: string): PaiementFamille[] {
  for (const rows of tableauxHtml(html)) {
    const h = rows.findIndex(aLesColonnes);
    if (h >= 0) return parseLignesPaiements(rows.slice(h));
  }
  throw new Error("Tableau des paiements introuvable dans l'export (colonnes date, famille, montant, type).");
}

/** Lignes déjà découpées, en-tête en premier. */
function parseLignesPaiements(rows: string[][]): PaiementFamille[] {
  if (!rows.length) return [];
  const headers = rows[0].map(norm);
  const find = (re: RegExp) => headers.findIndex((h) => re.test(h));
  const idx = {
    date: find(COLONNES.date),
    famille: find(COLONNES.famille),
    montant: find(COLONNES.montant),
    type: find(COLONNES.type),
    reference: find(COLONNES.reference),
  };
  const manquantes = (['date', 'famille', 'montant', 'type'] as const).filter((k) => idx[k] < 0);
  if (manquantes.length) {
    throw new Error(`Colonnes introuvables dans l'export (${manquantes.join(', ')}). En-têtes : ${rows[0].join(' | ')}`);
  }
  const out: PaiementFamille[] = [];
  for (const r of rows.slice(1)) {
    const date = parseDateIso(r[idx.date] ?? '');
    const montant = parseMontantCentimes(r[idx.montant] ?? '');
    if (!date || montant === null) continue; // ligne de total / vide
    out.push({
      date,
      famille: (r[idx.famille] ?? '').trim(),
      montant_centimes: montant,
      type: normaliseType(r[idx.type] ?? ''),
      reference: idx.reference >= 0 ? (r[idx.reference] ?? '').trim() || null : null,
    });
  }
  return out;
}

export function totauxParType(paiements: PaiementFamille[]): PaiementsResult['totaux_par_type'] {
  const t: PaiementsResult['totaux_par_type'] = {};
  for (const p of paiements) {
    const e = (t[p.type] ??= { nombre: 0, montant_centimes: 0 });
    e.nombre += 1;
    e.montant_centimes += p.montant_centimes;
  }
  return t;
}

const EXPORT = /(export|excel|csv|xls|telecharg|download)/i;

export type ControleExport =
  | { button: { name: string; value: string; image?: boolean } }
  | { eventTarget: string };

/**
 * #193 — Contrôle d'export, cliqué comme le ferait un navigateur : bouton
 * submit, bouton image (posté en `.x` / `.y`), ou lien / bouton qui appelle
 * `__doPostBack('cible', …)`. L'export « détaillé » est préféré.
 */
export function controleExport(html: string): ControleExport | null {
  const $ = cheerio.load(html);
  const candidats: Array<{ ctrl: ControleExport; texte: string }> = [];
  $('input[type=submit], input[type=image], button').each((_, el) => {
    const name = $(el).attr('name') ?? '';
    if (!name || !EXPORT.test(name)) return;
    const image = ($(el).attr('type') ?? '').toLowerCase() === 'image';
    const value = $(el).attr('value') ?? $(el).text().trim();
    const texte = `${name} ${value} ${$(el).attr('title') ?? ''} ${$(el).attr('alt') ?? ''}`;
    candidats.push({ ctrl: { button: image ? { name, value: '', image: true } : { name, value } }, texte });
  });
  $('a[href*="__doPostBack"], [onclick*="__doPostBack"]').each((_, el) => {
    const js = `${$(el).attr('href') ?? ''} ${$(el).attr('onclick') ?? ''}`;
    const m = js.match(/__doPostBack\(\s*['"]([^'"]+)['"]/);
    if (!m || !EXPORT.test(m[1])) return;
    const texte = `${m[1]} ${$(el).text()} ${$(el).attr('title') ?? ''}`;
    candidats.push({ ctrl: { eventTarget: m[1] }, texte });
  });
  return (candidats.find((c) => /detail/i.test(norm(c.texte))) ?? candidats[0])?.ctrl ?? null;
}

const nomControle = (c: ControleExport) => ('button' in c ? c.button.name : c.eventTarget);

/** Bouton « Rechercher / Afficher » admis par la garde, s'il y en a un. */
function boutonRecherche(html: string): { name: string; value: string } | null {
  const $ = cheerio.load(html);
  for (const el of $('input[type=submit], button[type=submit]').toArray()) {
    const name = $(el).attr('name') ?? '';
    if (!name || EXPORT.test(name)) continue;
    try {
      assertPostbackAllowed('search', name);
    } catch {
      continue;
    }
    return { name, value: $(el).attr('value') ?? $(el).text().trim() };
  }
  return null;
}

/** Valeurs de période limitées aux champs que le formulaire porte vraiment. */
function valeursDuFormulaire(page: IntranetPage, du: string, au: string): Record<string, string> {
  return page.form ? valeursPeriode(page.form.fields, du, au) : {};
}

/**
 * Lit l'export détaillé comme un navigateur : dates remplies, « Rechercher »
 * d'abord s'il existe (l'export porte sur le résultat affiché), puis le clic
 * d'export sur la page rafraîchie. Une réponse HTML est lue si c'est un
 * tableau en pièce jointe, sinon l'erreur dit ce que l'Intranet a renvoyé.
 */
export async function exporterPaiements(client: IntranetClient, du: string, au: string): Promise<PaiementFamille[]> {
  const { file, contexte } = await telechargerExportPaiements(client, du, au);
  const contenu = analyserExport(file);
  if (contenu.type === 'csv') return parseExtractionPaiements(contenu.texte);
  if (contenu.type === 'binaire') {
    throw new Error(
      `Export Excel (${contenu.format}, ${file.contentType}${file.filename ? `, ${file.filename}` : ''}) : seul le CSV (ou un tableau HTML) est lu.`,
    );
  }
  if (contenu.pieceJointe) return parseExtractionPaiementsHtml(contenu.html);
  throw new Error(decrireReponseHtml(contenu.html, file, contexte));
}

/** Réponse brute de l'export (aussi relevée par `pnpm intranet:echantillons`). */
export async function telechargerExportPaiements(
  client: IntranetClient,
  du: string,
  au: string,
): Promise<{ file: IntranetDownload; contexte: ContexteExport }> {
  const page = await client.getPage(ALLOWED_PAGES.extractionPaiements);
  if (!controleExport(page.html)) {
    throw new Error("Bouton d'export introuvable sur la page Extraction des paiements.");
  }
  let courante = page;
  const recherche = boutonRecherche(page.html);
  if (recherche) {
    courante = await client.postFilter(page, { kind: 'search', values: valeursDuFormulaire(page, du, au), button: recherche });
  }
  const ctrl = controleExport(courante.html);
  if (!ctrl) {
    const titre = cheerio.load(courante.html)('title').first().text().replace(/\s+/g, ' ').trim();
    throw new Error(
      `Bouton d'export absent de la page Extraction des paiements après la recherche (${recherche!.name}) : page reçue « ${titre || 'sans titre'} ».`,
    );
  }
  const values = valeursDuFormulaire(courante, du, au);
  const file = await client.download(courante, { values, ...ctrl });
  return {
    file,
    contexte: {
      page: 'Extraction des paiements',
      cle: 'extractionPaiements',
      controle: nomControle(ctrl),
      dates: Object.keys(values),
      recherche: recherche !== null,
    },
  };
}

export async function lirePaiementsFamilles(
  du: string,
  au: string,
  type?: TypePaiement,
  clientFor: typeof withIntranet = withIntranet,
): Promise<PaiementsResult> {
  const lus = await clientFor((client: IntranetClient) => exporterPaiements(client, du, au));
  // Filtrage local aussi : ne dépend pas du fonctionnement des filtres de la page.
  const paiements = lus.filter(
    (p) => p.date >= du && p.date <= au && (!type || p.type === type),
  );
  return { du, au, type: type ?? null, paiements, totaux_par_type: totauxParType(paiements) };
}
