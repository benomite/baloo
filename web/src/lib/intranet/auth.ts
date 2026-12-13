// Login Intranet SGDF : même compte et même Keycloak (auth.sgdf.fr) que
// Comptaweb. On suit les redirections à la main avec un cookie jar : arrivé sur
// le formulaire Keycloak on poste les identifiants, puis on suit le retour
// (y compris un éventuel formulaire auto-soumis `form_post` OIDC).

import * as cheerio from 'cheerio';
import { CookieJar } from '../comptaweb/cookie-jar';

const USER_AGENT = 'baloo-compta/0.1 (+https://github.com/benomite/baloo)';
export const DEFAULT_INTRANET_BASE_URL = 'https://intranet.sgdf.fr';

export class IntranetSessionExpiredError extends Error {
  constructor() {
    super('Session Intranet expirée ou invalide (redirection vers auth.sgdf.fr).');
    this.name = 'IntranetSessionExpiredError';
  }
}

export function intranetBaseUrl(): string {
  return process.env.INTRANET_BASE_URL ?? DEFAULT_INTRANET_BASE_URL;
}

export function isAuthRedirect(location: string | null): boolean {
  return !!location && /auth\.sgdf\.fr\//i.test(location);
}

async function step(
  jar: CookieJar,
  url: URL,
  init: { method?: string; body?: string } = {},
): Promise<Response> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml',
  };
  const cookie = jar.header(url.hostname);
  if (cookie) headers['Cookie'] = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(url, { method: init.method ?? 'GET', redirect: 'manual', headers, body: init.body });
  jar.absorb(res.headers, url);
  return res;
}

export interface IntranetLoginResult {
  cookieHeader: string;
  capturedAt: string;
}

export async function performIntranetLogin(
  username: string,
  password: string,
  opts: { baseUrl?: string } = {},
): Promise<IntranetLoginResult> {
  if (!username || !password) {
    throw new Error("Identifiants SGDF requis pour se connecter à l'Intranet.");
  }
  const jar = new CookieJar();
  const base = new URL(opts.baseUrl ?? intranetBaseUrl());
  let current = new URL('/', base);
  let method = 'GET';
  let body: string | undefined;
  let credentialsSent = false;

  for (let hop = 0; hop < 15; hop++) {
    const res = await step(jar, current, { method, body });
    method = 'GET';
    body = undefined;

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`Redirection sans Location depuis ${current.href}`);
      current = new URL(loc, current);
      continue;
    }
    if (!res.ok) throw new Error(`Login Intranet : HTTP ${res.status} sur ${current.href}`);

    const html = await res.text();
    const $ = cheerio.load(html);

    const kc = $('#kc-form-login');
    if (kc.length) {
      if (credentialsSent) {
        const hint = $('.kc-feedback-text, .pf-c-alert__title, .alert-error').first().text().trim();
        throw new Error(`Login Keycloak refusé${hint ? ` : "${hint}"` : ''}.`);
      }
      const action = kc.attr('action');
      if (!action) throw new Error('Form Keycloak sans attribut action.');
      const params = new URLSearchParams({ username, password, credentialId: '' });
      current = new URL(action, current);
      method = 'POST';
      body = params.toString();
      credentialsSent = true;
      continue;
    }

    if (/auth\.sgdf\.fr/i.test(current.hostname)) {
      throw new Error('Login Intranet : page Keycloak inattendue (MFA activé ou layout changé).');
    }

    // Retour OIDC en form_post : formulaire sans champ visible, à soumettre tel quel.
    const form = $('form').first();
    const action = form.attr('action');
    const hidden = form.find('input[type=hidden]');
    const visible = form.find('input:not([type=hidden]):not([type=submit]), select, textarea');
    if (credentialsSent && form.length && action && hidden.length && !visible.length && $('input[name=code], input[name=id_token], input[name=state]').length) {
      const params = new URLSearchParams();
      hidden.each((_, el) => {
        const n = $(el).attr('name');
        if (n) params.set(n, $(el).attr('value') ?? '');
      });
      current = new URL(action, current);
      method = 'POST';
      body = params.toString();
      continue;
    }

    const cookieHeader = jar.header(base.hostname);
    if (!cookieHeader) throw new Error('Aucun cookie de session Intranet après login.');
    return { cookieHeader, capturedAt: new Date().toISOString() };
  }
  throw new Error('Login Intranet : trop de redirections.');
}
