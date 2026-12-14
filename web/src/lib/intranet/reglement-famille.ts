// « Enregistrer un règlement de famille » (#170) : construit, SANS jamais
// l'envoyer, le formulaire qui déclarerait un règlement. Fonction pure : la page
// (échantillon capturé) entre, le dry run sort. L'envoi réel passerait par la
// garde (assertWriteAllowed) qui exige une confirmation explicite.

import * as cheerio from 'cheerio';
import { buildPostbackBody, parseAspNetForm } from './aspnet-form';
import { WRITE_CONTROLS } from './guard';

export interface ReglementInput {
  /** Libellé (ou valeur) de la famille, comme proposé par la page. */
  family: string;
  /** Montant en euros, strictement positif. */
  amount: number;
  /** Libellé (ou valeur) du mode proposé par la page : paiement en ligne sécurisé, ou autre. */
  mode: string;
  /** Date du règlement, AAAA-MM-JJ. */
  date: string;
}

export interface DryRunLine {
  label: string;
  field: string;
  value: string;
  /** Texte lisible saisi à l'écran (libellé de l'option choisie ou valeur saisie). */
  display: string;
}

export interface ReglementDryRun {
  lines: DryRunLine[];
  button: { name: string; value: string };
  /** Corps du formulaire ASP.NET tel qu'il serait posté. */
  body: URLSearchParams;
  /** Même contenu, lisible. */
  readable: string;
}

export type ReglementResult = { ok: true; dryRun: ReglementDryRun } | { ok: false; error: string };

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

interface Option {
  value: string;
  label: string;
}

function readOptions($: cheerio.CheerioAPI, suffix: string): { name: string; options: Option[] } | null {
  const sel = $(`select[name$="${suffix}"]`).first();
  if (!sel.length) return null;
  const options: Option[] = [];
  sel.find('option').each((_, el) => {
    const value = $(el).attr('value') ?? '';
    const label = $(el).text().replace(/\s+/g, ' ').trim();
    if (value !== '') options.push({ value, label }); // l'option vide est l'invite « choisir… »
  });
  return { name: sel.attr('name') as string, options };
}

function pick(options: Option[], wanted: string): Option[] {
  const w = norm(wanted);
  return options.filter((o) => norm(o.label) === w || norm(o.value) === w);
}

export function buildReglementFamille(input: Partial<ReglementInput>, html: string): ReglementResult {
  const fail = (error: string): ReglementResult => ({ ok: false, error });

  const missing: string[] = [];
  if (!input.family?.trim()) missing.push('famille');
  if (input.amount === undefined || input.amount === null || Number.isNaN(input.amount)) missing.push('montant');
  if (!input.mode?.trim()) missing.push('mode');
  if (!input.date?.trim()) missing.push('date');
  if (missing.length) return fail(`Champ manquant : ${missing.join(', ')}.`);

  const family = input.family as string;
  const mode = input.mode as string;
  const amount = input.amount as number;
  const date = input.date as string;

  if (!Number.isFinite(amount) || amount <= 0) return fail(`Montant invalide : ${amount} (attendu : > 0).`);
  const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const parsed = dm ? new Date(Date.UTC(+dm[1], +dm[2] - 1, +dm[3])) : null;
  if (!dm || !parsed || parsed.getUTCMonth() !== +dm[2] - 1 || parsed.getUTCDate() !== +dm[3]) {
    return fail(`Date invalide : ${date} (attendu : AAAA-MM-JJ).`);
  }

  let form;
  let $: cheerio.CheerioAPI;
  try {
    form = parseAspNetForm(html);
    $ = cheerio.load(html);
  } catch {
    return fail('Page de règlement illisible : aucun formulaire.');
  }

  const famille = readOptions($, 'ddlFamille');
  const modes = readOptions($, 'ddlMode');
  const montantName = $('input[name$="txtMontant"]').first().attr('name');
  const dateName = $('input[name$="txtDate"]').first().attr('name');
  const buttonEl = $('input[type="submit"], input[type="button"], button')
    .filter((_, el) => WRITE_CONTROLS.some((c) => ($(el).attr('name') ?? '').toLowerCase().endsWith(c.toLowerCase())))
    .first();
  const buttonName = buttonEl.attr('name');
  if (!famille || !modes || !montantName || !dateName || !buttonName) {
    return fail('Page de règlement inattendue : champ famille, mode, montant, date ou bouton introuvable.');
  }

  const fam = pick(famille.options, family);
  if (fam.length === 0) return fail(`Famille inconnue : « ${family} ».`);
  if (fam.length > 1) return fail(`Famille ambiguë : « ${family} » correspond à ${fam.length} familles.`);
  const mod = pick(modes.options, mode);
  if (mod.length !== 1) {
    return fail(
      `Mode non proposé par la page : « ${mode} ». Modes offerts : ${modes.options.map((o) => o.label).join(', ')}.`,
    );
  }

  const amountText = amount.toFixed(2).replace('.', ',');
  const dateText = `${dm[3]}/${dm[2]}/${dm[1]}`;
  const lines: DryRunLine[] = [
    { label: 'Famille', field: famille.name, value: fam[0].value, display: fam[0].label },
    { label: 'Mode', field: modes.name, value: mod[0].value, display: mod[0].label },
    { label: 'Montant', field: montantName, value: amountText, display: `${amountText} €` },
    { label: 'Date', field: dateName, value: dateText, display: dateText },
  ];
  const values: Record<string, string> = {};
  for (const l of lines) values[l.field] = l.value;
  const button = { name: buttonName, value: buttonEl.attr('value') ?? '' };
  const body = buildPostbackBody(form, { values, button });
  const readable = [
    ...lines.map((l) => `${l.label} : ${l.display} (${l.field}=${l.value})`),
    `Bouton : ${button.name}=${button.value}`,
  ].join('\n');
  return { ok: true, dryRun: { lines, button, body, readable } };
}
