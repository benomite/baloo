import * as cheerio from 'cheerio';
import type { AnyNode } from 'domhandler';
import type { ComptawebConfig } from './types';

export interface ReponsePost {
  status: number;
  location: string;
  body: string;
}

export function resoudreLien(config: ComptawebConfig, depuis: string, href: string): string {
  const base = new URL(config.baseUrl);
  const url = new URL(href, new URL(depuis, base));
  if (url.origin !== base.origin) {
    throw new Error(`Lien Comptaweb inattendu hors de ${base.origin} : ${url.href}`);
  }
  return url.pathname + url.search;
}

export function champsEnvoyesParLeNavigateur(
  $: cheerio.CheerioAPI,
  conteneur: cheerio.Cheerio<AnyNode>,
  estExclu: (name: string) => boolean,
): [string, string][] {
  const champs: [string, string][] = [];
  for (const el of conteneur.find('input, select, textarea, button').toArray()) {
    const name = $(el).attr('name');
    if (!name || estExclu(name)) continue;
    const tag = (el as { tagName?: string }).tagName?.toLowerCase();
    if (tag === 'select') {
      const opt = $(el).find('option[selected]').first().length
        ? $(el).find('option[selected]').first()
        : $(el).find('option').first();
      champs.push([name, opt.attr('value') ?? '']);
      continue;
    }
    if (tag === 'textarea') {
      champs.push([name, $(el).text()]);
      continue;
    }
    if (tag === 'button') {
      if (($(el).attr('type') ?? 'submit').toLowerCase() === 'submit') champs.push([name, $(el).attr('value') ?? '']);
      continue;
    }
    const type = ($(el).attr('type') ?? 'text').toLowerCase();
    if (type === 'checkbox' || type === 'radio') {
      if ($(el).is('[checked]')) champs.push([name, $(el).attr('value') ?? 'on']);
      continue;
    }
    if (type === 'file' || type === 'image' || type === 'reset') continue;
    champs.push([name, $(el).attr('value') ?? '']);
  }
  return champs;
}

export function erreursAffichees(html: string): string[] {
  const $ = cheerio.load(html);
  const erreurs: string[] = [];
  $('.alert-danger, .alert-error, .invalid-feedback, .help-block, li.error, .form-error-message').each((_, el) => {
    const t = $(el).text().trim();
    if (t && !erreurs.includes(t)) erreurs.push(t);
  });
  return erreurs;
}

export async function posterFormulaire(
  config: ComptawebConfig,
  path: string,
  body: URLSearchParams,
  referer?: string,
): Promise<ReponsePost> {
  const res = await fetch(new URL(path, config.baseUrl), {
    method: 'POST',
    redirect: 'manual',
    headers: {
      Cookie: config.cookie,
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': 'baloo-compta/0.1',
      Accept: 'text/html',
      ...(referer ? { Referer: new URL(referer, config.baseUrl).href } : {}),
    },
    body: body.toString(),
  });
  return { status: res.status, location: res.headers.get('location') ?? '', body: await res.text() };
}

export function versLaConnexion(location: string): boolean {
  return /\/login\b|auth\.sgdf\.fr|openid-connect/.test(location);
}
