import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import { fetchHtml, ComptawebSessionExpiredError } from './http';
import {
  champsEnvoyesParLeNavigateur,
  erreursAffichees,
  posterFormulaire,
  resoudreLien,
  versLaConnexion,
  type ReponsePost,
} from './formulaire';
import { normaliserLibelle } from './activites-write';
import { parseAmount } from '../format';
import type { ComptawebConfig, RefOption } from './types';

export const CHAMPS_VENTILATION = ['nature', 'activite', 'brancheprojet'] as const;
export type ChampVentilation = (typeof CHAMPS_VENTILATION)[number];

export type ImputationCw = Record<ChampVentilation, string>;

export interface LigneVentilationCw extends ImputationCw {
  montantCents: number;
}

interface LigneDuFormulaire extends LigneVentilationCw {
  prefixe: string;
}

interface PrototypeDeLigne {
  prefixe: string;
  champs: [string, string][];
}

export interface FormulaireVentilation {
  formPath: string;
  actionPath: string;
  champs: [string, string][];
  lignes: LigneDuFormulaire[];
  prototype: PrototypeDeLigne | null;
  options: Record<ChampVentilation, RefOption[]>;
}

interface VentilationWriteDeps {
  lire?: (config: ComptawebConfig, path: string, referer?: string) => Promise<string>;
  poster?: (config: ComptawebConfig, path: string, body: URLSearchParams, referer?: string) => Promise<ReponsePost>;
}

const NOM_NATURE = /^(.+)\[nature\]$/;
const PAGE_AFFICHER = (ecritureCwId: number) => `/recettedepense/${ecritureCwId}/afficher`;

export function lienDeModification(html: string, ecritureCwId: number): string | null {
  const $ = cheerio.load(html);
  const liens = $('a[href]')
    .toArray()
    .map((el) => ({ href: $(el).attr('href') ?? '', texte: normaliserLibelle($(el).text()) }))
    .filter((l) => l.href && !l.href.startsWith('#') && !/^javascript:/i.test(l.href));
  const actualiser = new RegExp(`/recettedepense/${ecritureCwId}/actualiser`);
  return (
    liens.find((l) => l.texte.includes('modifier') && l.texte.includes('ventilation'))?.href ??
    liens.find((l) => actualiser.test(l.href))?.href ??
    null
  );
}

function valeurChoisie($: cheerio.CheerioAPI, select: cheerio.Cheerio<AnyNode>): string {
  return select.find('option[selected]').first().attr('value') ?? '';
}

function optionsDu($: cheerio.CheerioAPI, select: cheerio.Cheerio<AnyNode>): RefOption[] {
  return select
    .find('option')
    .toArray()
    .map((el) => ({ value: $(el).attr('value') ?? '', label: $(el).text().trim() }))
    .filter((o) => o.value !== '' && o.label.length > 0);
}

function selectsDeVentilation(prefixe: string): Set<string> {
  return new Set(CHAMPS_VENTILATION.map((c) => `${prefixe}[${c}]`));
}

function lirePrototype(prototypeHtml: string): { prototype: PrototypeDeLigne; $: cheerio.CheerioAPI } | null {
  const $ = cheerio.load(`<table><tbody>${prototypeHtml}</tbody></table>`);
  const nature = $('select[name]')
    .toArray()
    .map((el) => NOM_NATURE.exec($(el).attr('name') ?? ''))
    .find((m) => m && m[1].includes('__name__'));
  if (!nature) return null;
  const prefixe = nature[1];
  const exclus = selectsDeVentilation(prefixe);
  return { prototype: { prefixe, champs: champsEnvoyesParLeNavigateur($, $.root(), (n) => exclus.has(n)) }, $ };
}

export function parseFormulaireVentilation(html: string, formPath: string): FormulaireVentilation | null {
  const $ = cheerio.load(html);
  for (const formEl of $('form').toArray()) {
    const form = $(formEl);
    const prefixes = form
      .find('select[name]')
      .toArray()
      .map((el) => NOM_NATURE.exec($(el).attr('name') ?? '')?.[1])
      .filter((p): p is string => !!p && !p.includes('__name__'))
      .filter((p) => CHAMPS_VENTILATION.every((c) => form.find(`select[name="${p}[${c}]"]`).length));
    const prototypeHtml = form
      .find('[data-prototype]')
      .toArray()
      .map((el) => $(el).attr('data-prototype') ?? '')
      .find((p) => p.includes('[nature]'));
    const prototypeLu = prototypeHtml ? lirePrototype(prototypeHtml) : null;
    if (prefixes.length === 0 && !prototypeLu) continue;

    const exclus = new Set(prefixes.flatMap((p) => [...selectsDeVentilation(p)]));
    const lignes = prefixes.map((prefixe) => {
      const montant = form.find(`input[name="${prefixe}[montant]"]`).attr('value') ?? '';
      const imputation = Object.fromEntries(
        CHAMPS_VENTILATION.map((c) => [c, valeurChoisie($, form.find(`select[name="${prefixe}[${c}]"]`))]),
      ) as ImputationCw;
      return { prefixe, montantCents: montant.trim() ? Math.abs(parseAmount(montant)) : 0, ...imputation };
    });
    const sourceOptions = (c: ChampVentilation) =>
      prefixes.length
        ? optionsDu($, form.find(`select[name="${prefixes[0]}[${c}]"]`))
        : optionsDu(prototypeLu!.$, prototypeLu!.$(`select[name="${prototypeLu!.prototype.prefixe}[${c}]"]`));

    return {
      formPath,
      actionPath: form.attr('action') || formPath,
      champs: champsEnvoyesParLeNavigateur($, form, (n) => exclus.has(n)),
      lignes,
      prototype: prototypeLu?.prototype ?? null,
      options: {
        nature: sourceOptions('nature'),
        activite: sourceOptions('activite'),
        brancheprojet: sourceOptions('brancheprojet'),
      },
    };
  }
  return null;
}

export async function lireFormulaireVentilation(
  config: ComptawebConfig,
  ecritureCwId: number,
  deps: VentilationWriteDeps = {},
): Promise<FormulaireVentilation> {
  const lire = deps.lire ?? fetchHtml;
  const afficher = PAGE_AFFICHER(ecritureCwId);
  const href = lienDeModification(await lire(config, afficher), ecritureCwId);
  if (!href) {
    throw new Error(
      `Lien « Modifier » ou « Modifier ventilation » introuvable sur la page Afficher de l'écriture Comptaweb ${ecritureCwId} — le layout a changé, ou l'écriture n'est plus modifiable.`,
    );
  }
  const path = resoudreLien(config, afficher, href);
  const form = parseFormulaireVentilation(await lire(config, path, afficher), path);
  if (!form) {
    throw new Error(
      `Formulaire de ventilation introuvable sur ${path} (selects nature, activité, branche) — le layout Comptaweb a changé.`,
    );
  }
  return { ...form, actionPath: resoudreLien(config, path, form.actionPath) };
}

function montantComptaweb(cents: number): string {
  return (cents / 100).toFixed(2);
}

export function corpsVentilation(form: FormulaireVentilation, lignes: LigneVentilationCw[]): URLSearchParams {
  const body = new URLSearchParams();
  for (const [k, v] of form.champs) body.append(k, v);
  const indexPris = form.lignes.map((l) => Number(/\[(\d+)\]$/.exec(l.prefixe)?.[1] ?? -1));
  let prochainIndex = Math.max(-1, ...indexPris) + 1;
  lignes.forEach((ligne, i) => {
    let prefixe = form.lignes[i]?.prefixe;
    if (!prefixe) {
      if (!form.prototype) throw new Error('Le formulaire Comptaweb ne permet pas d’ajouter une ligne de ventilation.');
      const index = String(prochainIndex++);
      prefixe = form.prototype.prefixe.replace(/__name__/g, index);
      for (const [k, v] of form.prototype.champs) body.append(k.replace(/__name__/g, index), v);
    }
    body.set(`${prefixe}[montant]`, montantComptaweb(ligne.montantCents));
    if (body.has(`${prefixe}[montantEUR]`)) body.set(`${prefixe}[montantEUR]`, montantComptaweb(ligne.montantCents));
    for (const c of CHAMPS_VENTILATION) body.set(`${prefixe}[${c}]`, ligne[c]);
  });
  return body;
}

export async function envoyerVentilation(
  config: ComptawebConfig,
  form: FormulaireVentilation,
  lignes: LigneVentilationCw[],
  deps: VentilationWriteDeps = {},
): Promise<void> {
  const poster = deps.poster ?? posterFormulaire;
  const res = await poster(config, form.actionPath, corpsVentilation(form, lignes), form.formPath);
  if (res.status >= 300 && res.status < 400) {
    if (versLaConnexion(res.location)) throw new ComptawebSessionExpiredError();
    return;
  }
  const erreurs = erreursAffichees(res.body);
  if (res.status >= 400 || erreurs.length || parseFormulaireVentilation(res.body, form.formPath)) {
    throw new Error(
      `Ventilation rejetée par Comptaweb (HTTP ${res.status})${erreurs.length ? ` : ${erreurs.slice(0, 3).join(' | ')}` : ''}. Rien n'a été modifié.`,
    );
  }
}
