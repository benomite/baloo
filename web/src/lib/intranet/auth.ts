// Login Intranet SGDF : même compte et même Keycloak (auth.sgdf.fr) que
// Comptaweb. On suit les redirections à la main avec un cookie jar et on
// remplit chaque formulaire comme un navigateur (champs cachés compris) :
// identifiant + mot de passe (sur une ou deux pages), code de double
// authentification si on en a un, retour auto-soumis (form_post OIDC, SAML…).
//
// #181 : chaque échec dit pourquoi (`IntranetLoginError.raison`) et où
// (`etape` = hôte + chemin, sans la query qui porte des jetons).

import * as cheerio from 'cheerio';
import { CookieJar } from '../comptaweb/cookie-jar';
import { clearStoredState, readStoredState, writeStoredState } from '../comptaweb/session-store';

const USER_AGENT = 'baloo-compta/0.1 (+https://github.com/benomite/baloo)';
export const DEFAULT_INTRANET_BASE_URL = 'https://intranet.sgdf.fr';

export class IntranetSessionExpiredError extends Error {
  constructor() {
    super('Session Intranet expirée ou invalide (redirection vers auth.sgdf.fr).');
    this.name = 'IntranetSessionExpiredError';
  }
}

export type IntranetLoginRaison =
  | 'identifiants_refuses'
  | 'code_demande'
  | 'action_demandee'
  | 'page_changee'
  /** Le cookie donné à `intranet_connexion` n'ouvre pas l'Intranet. */
  | 'session_invalide'
  | 'injoignable';

export class IntranetLoginError extends Error {
  constructor(
    public readonly raison: IntranetLoginRaison,
    message: string,
    public readonly etape: string | null = null,
  ) {
    super(message);
    this.name = 'IntranetLoginError';
  }
}

export function intranetBaseUrl(): string {
  return process.env.INTRANET_BASE_URL ?? DEFAULT_INTRANET_BASE_URL;
}

export function isAuthRedirect(location: string | null): boolean {
  return !!location && /auth\.sgdf\.fr\//i.test(location);
}

const isAuthHost = (url: URL) => /(^|\.)auth\.sgdf\.fr$/i.test(url.hostname);
/** Hôte + chemin : jamais la query (state, session_code, execution…). */
export const etapeDe = (url: URL) => `${url.hostname}${url.pathname}`;

// ---------------------------------------------------------------------------
// Lecture d'une page de connexion (pur, testé sur des pages simulées)
// ---------------------------------------------------------------------------

const CODE_FIELD = /^(otp|totp|code|email[-_]?code|sms[-_]?code|emailcode|smscode)$/i;
const RETOUR_FIELDS = ['code', 'id_token', 'state', 'SAMLResponse', 'wresult', 'RelayState'];

export type PageConnexion =
  | { type: 'retour'; action: string; fields: Record<string, string>; message: null }
  | { type: 'login'; action: string; fields: Record<string, string>; username: boolean; password: boolean; message: string | null }
  | { type: 'code'; action: string; fields: Record<string, string>; codeField: string; message: string | null }
  | { type: 'autre'; titre: string | null; formulaire: string | null; message: string | null };

type Form = ReturnType<cheerio.CheerioAPI>;

/** Les champs qu'un navigateur enverrait (champs remplis, cases cochées, premier bouton nommé). */
function champsDuFormulaire($: cheerio.CheerioAPI, form: Form): Record<string, string> {
  const fields: Record<string, string> = {};
  form.find('input, select, textarea').each((_, el) => {
    const $el = $(el);
    const name = $el.attr('name');
    if (!name) return;
    const tag = (el as { tagName?: string }).tagName?.toLowerCase();
    const type = ($el.attr('type') ?? 'text').toLowerCase();
    if (tag === 'select') {
      const opt = $el.find('option[selected]').first();
      fields[name] = (opt.length ? opt : $el.find('option').first()).attr('value') ?? '';
      return;
    }
    if (type === 'submit' || type === 'button' || type === 'image' || type === 'reset') return;
    if ((type === 'radio' || type === 'checkbox') && $el.attr('checked') === undefined) return;
    fields[name] = $el.attr('value') ?? (tag === 'textarea' ? $el.text() : '');
  });
  const bouton = form.find('input[type=submit][name], button[name]:not([type=button]):not([type=reset])').first();
  const nomBouton = bouton.attr('name');
  if (nomBouton && !(nomBouton in fields)) fields[nomBouton] = bouton.attr('value') ?? '';
  return fields;
}

function messageErreur($: cheerio.CheerioAPI): string | null {
  const t = $(
    [
      '#input-error',
      '#input-error-username',
      '#input-error-password',
      '#input-error-otp-code',
      '[id^=input-error]',
      '.kc-feedback-text',
      '.alert-error',
      '.pf-m-danger .pf-c-alert__title',
      '.pf-m-danger .pf-v5-c-alert__title',
      '.pf-c-alert.pf-m-danger',
      '.pf-v5-c-alert.pf-m-danger',
      '#kc-error-message',
    ].join(', '),
  )
    .first()
    .text()
    .replace(/\s+/g, ' ')
    .trim();
  return t || null;
}

export function lirePageConnexion(html: string): PageConnexion {
  const $ = cheerio.load(html);
  const message = messageErreur($);
  const forms = $('form').toArray().map((el) => $(el));

  for (const form of forms) {
    const action = form.attr('action');
    if (!action) continue;
    const visibles = form.find('input:not([type=hidden]):not([type=submit]):not([type=button]), select, textarea');
    const cache = (n: string) => form.find(`input[type=hidden][name="${n}"]`).length > 0;
    if (!visibles.length && RETOUR_FIELDS.some(cache)) {
      return { type: 'retour', action, fields: champsDuFormulaire($, form), message: null };
    }
  }

  for (const form of forms) {
    const action = form.attr('action');
    if (!action) continue;
    const visible = (sel: string) => form.find(sel).filter((_, el) => ($(el).attr('type') ?? 'text').toLowerCase() !== 'hidden');
    const codeInput = form
      .find('input[name]')
      .filter((_, el) => ($(el).attr('type') ?? 'text').toLowerCase() !== 'hidden' && CODE_FIELD.test($(el).attr('name') ?? ''))
      .first();
    if (codeInput.length || form.attr('id') === 'kc-otp-login-form') {
      return {
        type: 'code',
        action,
        fields: champsDuFormulaire($, form),
        codeField: codeInput.attr('name') ?? 'otp',
        message,
      };
    }
    const username = visible('input[name=username]').length > 0;
    const password = form.find('input[name=password]').length > 0;
    if (username || password || form.attr('id') === 'kc-form-login') {
      return { type: 'login', action, fields: champsDuFormulaire($, form), username, password, message };
    }
  }

  const titre =
    $('#kc-page-title, h1').first().text().replace(/\s+/g, ' ').trim() || $('title').first().text().trim() || null;
  return { type: 'autre', titre, formulaire: forms[0]?.attr('id') ?? null, message };
}

// ---------------------------------------------------------------------------
// Flow
// ---------------------------------------------------------------------------

async function step(jar: CookieJar, url: URL, init: { method?: string; body?: string } = {}): Promise<Response> {
  const headers: Record<string, string> = {
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml',
  };
  const cookie = jar.header(url.hostname);
  if (cookie) headers['Cookie'] = cookie;
  if (init.body !== undefined) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  let res: Response;
  try {
    res = await fetch(url, { method: init.method ?? 'GET', redirect: 'manual', headers, body: init.body });
  } catch (err) {
    throw new IntranetLoginError(
      'injoignable',
      `Connexion Intranet : ${url.hostname} injoignable (${err instanceof Error ? err.message : String(err)}).`,
      etapeDe(url),
    );
  }
  jar.absorb(res.headers, url);
  return res;
}

export interface IntranetLoginResult {
  cookieHeader: string;
  capturedAt: string;
}

const PENDING_KEY = 'intranet-code';
const PENDING_TTL_MS = 10 * 60 * 1000;

interface PendingLogin {
  base: string;
  action: string;
  fields: Record<string, string>;
  codeField: string;
  cookies: Array<{ domain: string; name: string; value: string }>;
}

const AIDE_CODE =
  'Relance `intranet_connexion` avec `code` (le code reçu ou affiché par ton application) dans les 10 minutes, ou donne une session déjà ouverte dans un navigateur avec `cookie`.';

interface FlowState {
  jar: CookieJar;
  base: URL;
  current: URL;
  method: string;
  body?: string;
  username?: string;
  password?: string;
  code?: string;
  usernameSent?: boolean;
  passwordSent?: boolean;
  codeSent?: boolean;
}

async function runFlow(s: FlowState): Promise<IntranetLoginResult> {
  let { current, method, body } = s;
  for (let hop = 0; hop < 20; hop++) {
    const res = await step(s.jar, current, { method, body });
    method = 'GET';
    body = undefined;
    const etape = etapeDe(current);

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new IntranetLoginError('page_changee', `Connexion Intranet : redirection sans adresse (HTTP ${res.status}).`, etape);
      current = new URL(loc, current);
      continue;
    }

    const html = await res.text();
    const page = lirePageConnexion(html);

    if (!res.ok) {
      // Keycloak renvoie un 200 ou un 400/401 pour un mot de passe refusé : on
      // laisse le formulaire parler s'il y en a un, sinon l'erreur HTTP.
      if (page.type !== 'login' && page.type !== 'code') {
        throw new IntranetLoginError(
          'page_changee',
          `Connexion Intranet : HTTP ${res.status} sur ${etape}${page.message ? ` (« ${page.message} »)` : ''}. La page de connexion a peut-être changé.`,
          etape,
        );
      }
    }

    if (page.type === 'retour') {
      current = new URL(page.action, current);
      method = 'POST';
      body = new URLSearchParams(page.fields).toString();
      continue;
    }

    if (page.type === 'code') {
      if (s.code && !s.codeSent) {
        const fields = { ...page.fields, [page.codeField]: s.code };
        current = new URL(page.action, current);
        method = 'POST';
        body = new URLSearchParams(fields).toString();
        s.codeSent = true;
        continue;
      }
      writeStoredState(PENDING_KEY, {
        base: s.base.href,
        action: new URL(page.action, current).href,
        fields: page.fields,
        codeField: page.codeField,
        cookies: s.jar.entries(),
      } satisfies PendingLogin);
      const debut = s.codeSent
        ? `Code de double authentification refusé${page.message ? ` (« ${page.message} »)` : ''}.`
        : `auth.sgdf.fr demande un code de vérification (double authentification)${page.message ? ` : « ${page.message} »` : ''}.`;
      throw new IntranetLoginError('code_demande', `${debut} ${AIDE_CODE}`, etape);
    }

    if (page.type === 'login') {
      const demandeIdentifiant = page.username && !s.usernameSent;
      const demandeMotDePasse = page.password && !s.passwordSent;
      if ((!demandeIdentifiant && !demandeMotDePasse) || !s.username || !s.password) {
        if (!s.username || !s.password) {
          throw new IntranetLoginError(
            'code_demande',
            "auth.sgdf.fr redemande l'identifiant : la connexion qui attendait le code a expiré. Relance `intranet_connexion` sans code pour en demander un nouveau.",
            etape,
          );
        }
        throw new IntranetLoginError(
          'identifiants_refuses',
          `Identifiants SGDF refusés par auth.sgdf.fr${page.message ? ` : « ${page.message} »` : ''}. Vérifie-les dans /admin/parametres (même compte que Comptaweb).`,
          etape,
        );
      }
      const fields = { ...page.fields };
      if (page.username) fields.username = s.username;
      if (page.password) fields.password = s.password;
      if (page.password && !('credentialId' in fields)) fields.credentialId = '';
      if (page.username) s.usernameSent = true;
      if (page.password) s.passwordSent = true;
      current = new URL(page.action, current);
      method = 'POST';
      body = new URLSearchParams(fields).toString();
      continue;
    }

    // page.type === 'autre'
    if (isAuthHost(current)) {
      const quoi = page.titre ? `« ${page.titre} »` : page.formulaire ? `formulaire ${page.formulaire}` : 'page sans formulaire reconnu';
      if (s.passwordSent && page.formulaire) {
        throw new IntranetLoginError(
          'action_demandee',
          `auth.sgdf.fr demande une action avant d'ouvrir la session (${quoi}${page.message ? `, « ${page.message} »` : ''}) : connecte-toi une fois sur intranet.sgdf.fr dans un navigateur pour la faire, puis relance.`,
          etape,
        );
      }
      throw new IntranetLoginError(
        'page_changee',
        `La page de connexion SGDF a changé : ${quoi}${page.message ? `, « ${page.message} »` : ''} sur ${etape}. Le client de session de Baloo doit être adapté ; en attendant, donne une session ouverte à \`intranet_connexion\` avec \`cookie\`.`,
        etape,
      );
    }

    const cookieHeader = s.jar.header(s.base.hostname);
    if (!cookieHeader) {
      throw new IntranetLoginError(
        'page_changee',
        `Connexion Intranet : arrivé sur ${etape} sans cookie de session Intranet. La page de connexion a peut-être changé.`,
        etape,
      );
    }
    clearStoredState(PENDING_KEY);
    return { cookieHeader, capturedAt: new Date().toISOString() };
  }
  throw new IntranetLoginError('page_changee', 'Connexion Intranet : trop de redirections (boucle de connexion).', etapeDe(current));
}

export async function performIntranetLogin(
  username: string,
  password: string,
  opts: { baseUrl?: string } = {},
): Promise<IntranetLoginResult> {
  if (!username || !password) {
    throw new Error("Identifiants SGDF requis pour se connecter à l'Intranet.");
  }
  const base = new URL(opts.baseUrl ?? intranetBaseUrl());
  return runFlow({ jar: new CookieJar(), base, current: new URL('/', base), method: 'GET', username, password });
}

/** Reprend la connexion arrêtée sur la demande de code (#181). */
export async function resumeIntranetLogin(code: string): Promise<IntranetLoginResult> {
  const pending = readStoredState<PendingLogin>(PENDING_KEY, PENDING_TTL_MS);
  if (!pending) {
    throw new IntranetLoginError(
      'code_demande',
      "Aucune connexion Intranet n'attend de code (ou elle a plus de 10 minutes) : relance `intranet_connexion` sans code pour en demander un nouveau.",
    );
  }
  const fields = { ...pending.fields, [pending.codeField]: code.trim() };
  return runFlow({
    jar: CookieJar.fromEntries(pending.cookies),
    base: new URL(pending.base),
    current: new URL(pending.action),
    method: 'POST',
    body: new URLSearchParams(fields).toString(),
    code: code.trim(),
    codeSent: true,
    usernameSent: true,
    passwordSent: true,
  });
}
