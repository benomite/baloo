// Journal structure (Comptabilité) : prélèvements du national sur le compte du
// groupe (cotisations, compte 6586) et leurs annulations (#113).
// Lecture seule, rien n'est stocké : on lit l'export CSV de la page à la demande.

import * as cheerio from 'cheerio';
import { withIntranet, type IntranetClient, type IntranetPage } from './client';
import { ALLOWED_PAGES } from './guard';

export interface PrelevementNational {
  /** YYYY-MM-DD */
  date: string;
  libelle: string;
  /** Centimes : positif = prélèvement (débit), négatif = annulation (crédit). */
  montantCentimes: number;
  sens: 'debit' | 'credit';
  reference: string | null;
}

export interface PrelevementsNational {
  du: string;
  au: string;
  prelevements: PrelevementNational[];
  totalCentimes: number;
}

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .trim();

/** « 1 234,56 », « -12,00 », « (12,00) », « 12,00 € » → centimes (signés). */
export function parseMontantFr(raw: string): number | null {
  let s = raw.replace(/[\s  €]/g, '');
  if (!s) return null;
  let neg = false;
  if (/^\(.*\)$/.test(s)) {
    neg = true;
    s = s.slice(1, -1);
  }
  if (s.startsWith('-') || s.startsWith('−')) {
    neg = true;
    s = s.slice(1);
  } else if (s.startsWith('+')) s = s.slice(1);
  if (!/^\d+(,\d{1,2})?$/.test(s)) return null;
  const [int, dec = ''] = s.split(',');
  const cents = Number(int) * 100 + Number(dec.padEnd(2, '0'));
  return neg ? -cents : cents;
}

export function parseDateFr(raw: string): string | null {
  const m = raw.trim().match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/);
  if (!m) return null;
  return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`;
}

function splitCsvLine(line: string, sep: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted) {
      if (c === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cur += c;
    } else if (c === '"') quoted = true;
    else if (c === sep) {
      out.push(cur);
      cur = '';
    } else cur += c;
  }
  out.push(cur);
  return out.map((v) => v.trim());
}

/** Parse le CSV de l'export ; les colonnes sont choisies par leur en-tête. */
export function parseJournalStructureCsv(csv: string): PrelevementNational[] {
  const lines = csv
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim());
  if (!lines.length) return [];
  const sep = (lines[0].match(/;/g)?.length ?? 0) >= (lines[0].match(/\t/g)?.length ?? 0) ? ';' : '\t';
  const headers = splitCsvLine(lines[0], sep).map(norm);
  const find = (re: RegExp) => headers.findIndex((h) => re.test(h));
  const iDate = find(/^date/);
  const iLibelle = find(/libelle|designation|intitule/);
  const iMontant = find(/^montant/);
  const iDebit = find(/^debit/);
  const iCredit = find(/^credit/);
  const iRef = find(/^ref|reference/);
  if (iDate < 0 || iLibelle < 0 || (iMontant < 0 && iDebit < 0 && iCredit < 0)) {
    throw new Error(
      `Export Journal structure : colonnes introuvables (date, libellé, montant ou débit/crédit). En-têtes lus : ${headers.join(' | ')}`,
    );
  }
  const out: PrelevementNational[] = [];
  for (const line of lines.slice(1)) {
    const cells = splitCsvLine(line, sep);
    const date = parseDateFr(cells[iDate] ?? '');
    if (!date) continue; // ligne de total / vide
    let cents: number | null = null;
    if (iDebit >= 0 || iCredit >= 0) {
      const d = iDebit >= 0 ? parseMontantFr(cells[iDebit] ?? '') : null;
      const c = iCredit >= 0 ? parseMontantFr(cells[iCredit] ?? '') : null;
      if (d) cents = Math.abs(d);
      else if (c) cents = -Math.abs(c);
    } else {
      cents = parseMontantFr(cells[iMontant] ?? '');
    }
    if (cents === null || cents === 0) continue;
    out.push({
      date,
      libelle: cells[iLibelle] ?? '',
      montantCentimes: cents,
      sens: cents > 0 ? 'debit' : 'credit',
      reference: (iRef >= 0 && cells[iRef]) || null,
    });
  }
  return out;
}

export function decodeExport(bytes: Uint8Array): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

function pickField(fields: Record<string, string>, re: RegExp): string | null {
  return Object.keys(fields).find((k) => re.test(norm(k))) ?? null;
}

const EXPORT_RE = /export|excel|csv|xls|telecharg|download/i;

function pickExportControl(html: string): { button: { name: string; value: string } } | { eventTarget: string } {
  const $ = cheerio.load(html);
  const btn = $('input[type=submit], input[type=image], input[type=button], button')
    .toArray()
    .map((el) => ({ name: $(el).attr('name') ?? '', value: $(el).attr('value') ?? '' }))
    .find((b) => b.name && EXPORT_RE.test(b.name));
  if (btn) return { button: btn };
  for (const a of $('a[href*="__doPostBack"]').toArray()) {
    const m = ($(a).attr('href') ?? '').match(/__doPostBack\('([^']+)'/);
    if (m && EXPORT_RE.test(m[1])) return { eventTarget: m[1] };
  }
  throw new Error("Journal structure : bouton d'export introuvable dans la page.");
}

export async function lirePrelevementsNational(
  client: IntranetClient,
  du: string,
  au: string,
): Promise<PrelevementsNational> {
  const page: IntranetPage = await client.getPage(ALLOWED_PAGES.journalStructure);
  if (!page.form) throw new Error('Journal structure : formulaire introuvable.');
  const debut = pickField(page.form.fields, /date.*(debut|du|from|start)|(debut|txtdu|dtdu|from|start).*date|\$(txt|dt)?(du|debut)$/);
  const fin = pickField(page.form.fields, /date.*(fin|au|to|end)|(fin|txtau|dtau|to|end).*date|\$(txt|dt)?(au|fin)$/);
  if (!debut || !fin) throw new Error('Journal structure : champs de dates introuvables dans le formulaire.');
  const [dy, dm, dd] = du.split('-');
  const [ay, am, ad] = au.split('-');
  const values = { [debut]: `${dd}/${dm}/${dy}`, [fin]: `${ad}/${am}/${ay}` };
  const file = await client.download(page, { values, ...pickExportControl(page.html) });
  if (!/csv|text/i.test(file.contentType) && !/\.csv$/i.test(file.filename ?? '')) {
    throw new Error(`Journal structure : export ${file.contentType} non géré (CSV attendu).`);
  }
  const prelevements = parseJournalStructureCsv(decodeExport(file.bytes))
    .filter((p) => p.date >= du && p.date <= au)
    .sort((a, b) => a.date.localeCompare(b.date));
  return {
    du,
    au,
    prelevements,
    totalCentimes: prelevements.reduce((s, p) => s + p.montantCentimes, 0),
  };
}

export function prelevementsNational(du: string, au: string): Promise<PrelevementsNational> {
  return withIntranet((client) => lirePrelevementsNational(client, du, au));
}
