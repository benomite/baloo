// Extraction des paiements des familles (#114) — lecture seule, rien n'est
// stocké. L'export détaillé est parsé par nom d'en-tête ; seules les colonnes
// famille, montant, date, type et référence sont gardées : tout le reste
// (enfant, naissance, adresse, e-mail…) est abandonné dès le parsing.

import * as cheerio from 'cheerio';
import { withIntranet, type IntranetClient, type IntranetPage } from './client';
import { ALLOWED_PAGES } from './guard';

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
  const rows = splitCsv(text, sep);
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

const isoToFr = (iso: string) => iso.split('-').reverse().join('/');

function exportButton(html: string): { name: string; value: string } | null {
  const $ = cheerio.load(html);
  const buttons = $('input[type=submit], input[type=image], button[type=submit]')
    .toArray()
    .map((el) => ({ name: $(el).attr('name') ?? '', value: $(el).attr('value') ?? $(el).text() }))
    .filter((b) => /(export|excel|csv|xls|telecharg|download)/i.test(b.name));
  return buttons.find((b) => /detail/i.test(b.name + b.value)) ?? buttons[0] ?? null;
}

function dateFields(page: IntranetPage): { debut?: string; fin?: string } {
  // Les champs techniques ASP.NET (__VIEWSTATE, __VIEWSTATEGENERATOR…) sont exclus.
  const names = Object.keys(page.form?.fields ?? {}).filter((n) => !n.split('$').pop()!.startsWith('__'));
  const last = (n: string) => n.split('$').pop() ?? '';
  return {
    debut: names.find((n) => /(datedebut|txtdebut|datedu|^debut$|^du$)/i.test(last(n))),
    fin: names.find((n) => /(datefin|txtfin|dateau|^fin$|^au$)/i.test(last(n))),
  };
}

export async function lirePaiementsFamilles(
  du: string,
  au: string,
  type?: TypePaiement,
  clientFor: typeof withIntranet = withIntranet,
): Promise<PaiementsResult> {
  const csv = await clientFor(async (client: IntranetClient) => {
    const page = await client.getPage(ALLOWED_PAGES.extractionPaiements);
    const button = exportButton(page.html);
    if (!button) throw new Error("Bouton d'export introuvable sur la page Extraction des paiements.");
    const { debut, fin } = dateFields(page);
    const values: Record<string, string> = {};
    if (debut) values[debut] = isoToFr(du);
    if (fin) values[fin] = isoToFr(au);
    const file = await client.download(page, { values, button });
    if (!/csv|text|octet/i.test(file.contentType) || (file.filename && /\.xlsx?$/i.test(file.filename))) {
      throw new Error(
        `Export non CSV (${file.contentType}${file.filename ? `, ${file.filename}` : ''}) : seul le CSV est lu.`,
      );
    }
    let text = new TextDecoder('utf-8').decode(file.bytes);
    if (text.includes('�')) text = new TextDecoder('windows-1252').decode(file.bytes);
    return text;
  });
  // Filtrage local aussi : ne dépend pas du fonctionnement des filtres de la page.
  const paiements = parseExtractionPaiements(csv).filter(
    (p) => p.date >= du && p.date <= au && (!type || p.type === type),
  );
  return { du, au, type: type ?? null, paiements, totaux_par_type: totauxParType(paiements) };
}
