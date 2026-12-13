// Anonymisation des échantillons Intranet (script dev uniquement, #112).
// Noms → jetons stables, montants → montants fictifs, e-mails / longues suites
// de chiffres (IBAN, téléphones) masqués, états ASP.NET remplacés.

import * as cheerio from 'cheerio';

const EMAIL = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;
const LONG_DIGITS = /\d{6,}/g;
const AMOUNT = /^-?\d{1,3}([  .]?\d{3})*[,.]\d{2}\s*€?$/;
const DATE = /^\d{1,4}[/.-]\d{1,2}[/.-]\d{1,4}$/;
const PURE_NUMBER = /^-?\d+$/;

export function createAnonymiser() {
  const tokens = new Map<string, string>();
  const token = (s: string) => {
    if (!tokens.has(s)) tokens.set(s, `Libellé ${tokens.size + 1}`);
    return tokens.get(s)!;
  };
  let amountSeq = 0;

  /** Anonymise le texte d'une cellule / d'un champ. */
  function cell(raw: string): string {
    const t = raw.trim();
    if (!t) return raw;
    if (DATE.test(t) || PURE_NUMBER.test(t)) return raw;
    if (AMOUNT.test(t)) {
      amountSeq += 1;
      return `${10 + amountSeq},00`;
    }
    return token(t).replace(EMAIL, 'x@example.org').replace(LONG_DIGITS, '000000');
  }

  function html(source: string): string {
    const $ = cheerio.load(source);
    $('td, th span, td span, a').each((_, el) => {
      const $el = $(el);
      if ($el.children().length) return;
      if (el.tagName === 'th') return;
      $el.text(cell($el.text()));
    });
    $('input[type=text], input:not([type])').each((_, el) => {
      const v = $(el).attr('value');
      if (v) $(el).attr('value', cell(v));
    });
    for (const name of ['__VIEWSTATE', '__EVENTVALIDATION', '__VIEWSTATEGENERATOR', '__PREVIOUSPAGE']) {
      $(`input[name="${name}"]`).attr('value', `${name}-anonymise`);
    }
    return $.html().replace(EMAIL, 'x@example.org').replace(LONG_DIGITS, '000000');
  }

  /** CSV `;` ou `,` : l'en-tête est conservée, chaque cellule de données passe par `cell`. */
  function csv(source: string): string {
    const lines = source.split(/\r?\n/);
    const sep = (lines[0] ?? '').split(';').length >= (lines[0] ?? '').split(',').length ? ';' : ',';
    return lines
      .map((line, i) => {
        if (i === 0 || !line) return line;
        return line.split(sep).map((c) => {
          const quoted = /^".*"$/.test(c);
          const out = cell(quoted ? c.slice(1, -1) : c);
          return quoted ? `"${out}"` : out;
        }).join(sep);
      })
      .join('\n');
  }

  return { cell, html, csv };
}
