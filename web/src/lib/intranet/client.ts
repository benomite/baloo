// Client Intranet SGDF en lecture seule (#112). Aucune donnée lue n'est
// persistée : seul le cookie de session est mis en cache (comme Comptaweb).

import * as cheerio from 'cheerio';
import { ecrireEtat, effacerEtat, lireEtat } from './etat-connexion';
import { resolveComptawebCredentials } from '../services/comptaweb-credentials';
import {
  IntranetLoginError,
  IntranetSessionExpiredError,
  intranetBaseUrl,
  isAuthRedirect,
  performIntranetLogin,
  resumeIntranetLogin,
} from './auth';
import { buildPostbackBody, parseAspNetForm, postbackControls, type AspNetForm } from './aspnet-form';
import { ALLOWED_PAGES, IntranetForbiddenError, assertRequestAllowed, type IntranetPageKey, type PostbackKind } from './guard';

// #181 : en base (chiffrée), pour survivre aux démarrages à froid : avec la
// double authentification, une session perdue coûte un code à l'utilisateur.
const SESSION_KEY = 'intranet-session';
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;

interface StoredSession {
  cookieHeader: string;
  capturedAt: string;
  username?: string;
}
const readStoredSession = () => lireEtat<StoredSession>(SESSION_KEY, SESSION_TTL_MS);
const writeStoredSession = (s: StoredSession) => ecrireEtat(SESSION_KEY, s);
const clearStoredSession = () => effacerEtat(SESSION_KEY);
const USER_AGENT = 'baloo-compta/0.1 (+https://github.com/benomite/baloo)';

export class IntranetCredentialsError extends Error {
  constructor() {
    super(
      "Aucun identifiant SGDF configuré. Configure-les dans /admin/parametres (ou COMPTAWEB_USERNAME + COMPTAWEB_PASSWORD) : l'Intranet utilise le même compte.",
    );
    this.name = 'IntranetCredentialsError';
  }
}

export interface IntranetPage {
  page: IntranetPageKey;
  html: string;
  form: AspNetForm | null;
}

export interface IntranetDownload {
  filename: string | null;
  contentType: string;
  bytes: Uint8Array;
}

export interface PostbackInput {
  kind: PostbackKind;
  values?: Record<string, string>;
  eventTarget?: string;
  button?: { name: string; value: string };
}

async function openCookie(): Promise<string> {
  const stored = await readStoredSession();
  if (stored?.cookieHeader) return stored.cookieHeader;
  const creds = await resolveComptawebCredentials();
  if (!creds) throw new IntranetCredentialsError();
  const result = await performIntranetLogin(creds.username, creds.password);
  await writeStoredSession({
    cookieHeader: result.cookieHeader,
    capturedAt: result.capturedAt,
    username: creds.username,
  });
  return result.cookieHeader;
}

async function rawRequest(
  cookie: string,
  method: 'GET' | 'POST',
  path: string,
  body?: URLSearchParams,
): Promise<Response> {
  const url = new URL(path, intranetBaseUrl());
  const headers: Record<string, string> = {
    Cookie: cookie,
    'User-Agent': USER_AGENT,
    Accept: 'text/html,application/xhtml+xml,application/octet-stream,*/*',
  };
  if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const res = await fetch(url, { method, redirect: 'manual', headers, body: body?.toString() });
  if (res.status >= 300 && res.status < 400) {
    const loc = res.headers.get('location');
    if (isAuthRedirect(loc) || /login|signin/i.test(loc ?? '')) throw new IntranetSessionExpiredError();
    throw new Error(`Redirection inattendue ${res.status} vers ${loc}`);
  }
  if (!res.ok) throw new Error(`${method} ${path} a échoué : HTTP ${res.status}`);
  return res;
}

function safeForm(html: string): AspNetForm | null {
  try {
    return parseAspNetForm(html);
  } catch {
    return null;
  }
}

export class IntranetClient {
  constructor(private cookie: string) {}

  async getPage(path: string): Promise<IntranetPage> {
    const page = assertRequestAllowed('GET', path); // avant tout appel réseau
    const res = await rawRequest(this.cookie, 'GET', ALLOWED_PAGES[page]);
    const html = await res.text();
    return { page, html, form: safeForm(html) };
  }

  /** Postback de filtre / recherche : renvoie la page rafraîchie. */
  async postFilter(current: IntranetPage, input: PostbackInput): Promise<IntranetPage> {
    if (input.kind === 'export') throw new Error('Utiliser download() pour un export.');
    const res = await this.post(current, input);
    const html = await res.text();
    return { page: current.page, html, form: safeForm(html) };
  }

  /** Postback d'export : renvoie le fichier (CSV / Excel). */
  async download(current: IntranetPage, input: Omit<PostbackInput, 'kind'>): Promise<IntranetDownload> {
    const res = await this.post(current, { ...input, kind: 'export' });
    const disposition = res.headers.get('content-disposition') ?? '';
    const m = disposition.match(/filename\*?=(?:UTF-8'')?"?([^";]+)"?/i);
    return {
      filename: m ? decodeURIComponent(m[1]) : null,
      contentType: res.headers.get('content-type') ?? 'application/octet-stream',
      bytes: new Uint8Array(await res.arrayBuffer()),
    };
  }

  /**
   * #171 — Seule écriture : le bouton « Enregistrer un règlement de famille »,
   * avec confirmation explicite (la garde la refuse sinon, avant tout réseau).
   */
  async submitWrite(
    current: IntranetPage,
    input: { values: Record<string, string>; button: { name: string; value: string } },
    confirmWrite: boolean,
  ): Promise<IntranetPage> {
    const path = ALLOWED_PAGES[current.page];
    assertRequestAllowed('POST', path, { kind: 'write', control: input.button.name }, { confirmWrite });
    if (!current.form) throw new Error('Page sans formulaire ASP.NET : envoi impossible.');
    for (const key of Object.keys(input.values)) {
      if (!Object.hasOwn(current.form.fields, key) || key === '__EVENTTARGET' || key === '__EVENTARGUMENT') {
        throw new IntranetForbiddenError(`Valeur refusée (champ absent du formulaire) : ${key}`);
      }
    }
    const res = await rawRequest(this.cookie, 'POST', path, buildPostbackBody(current.form, input));
    const html = await res.text();
    return { page: current.page, html, form: safeForm(html) };
  }

  private async post(current: IntranetPage, input: PostbackInput): Promise<Response> {
    const path = ALLOWED_PAGES[current.page];
    const controls = postbackControls(input);
    if (!controls.length) assertRequestAllowed('POST', path, { kind: input.kind, control: '' });
    // Tous les contrôles déclencheurs (cible ET bouton) doivent passer la garde.
    for (const control of controls) assertRequestAllowed('POST', path, { kind: input.kind, control });
    if (!current.form) throw new Error('Page sans formulaire ASP.NET : postback impossible.');
    // Une valeur ne peut viser qu'un champ du formulaire parsé : pas de bouton glissé.
    for (const key of Object.keys(input.values ?? {})) {
      if (!Object.hasOwn(current.form.fields, key) || key === '__EVENTTARGET' || key === '__EVENTARGUMENT') {
        throw new IntranetForbiddenError(`Valeur refusée (champ absent du formulaire) : ${key}`);
      }
    }
    const body = buildPostbackBody(current.form, input);
    return rawRequest(this.cookie, 'POST', path, body);
  }
}

/** Ouvre (ou réutilise) la session ; si elle a expiré, se reconnecte une fois. */
export async function withIntranet<T>(fn: (client: IntranetClient) => Promise<T>): Promise<T> {
  const client = new IntranetClient(await openCookie());
  try {
    return await fn(client);
  } catch (err) {
    if (!(err instanceof IntranetSessionExpiredError)) throw err;
    await clearStoredSession();
    try {
      return await fn(new IntranetClient(await openCookie()));
    } catch (again) {
      if (!(again instanceof IntranetSessionExpiredError)) throw again;
      await clearStoredSession();
      throw new IntranetLoginError(
        'page_changee',
        "La connexion à auth.sgdf.fr a abouti mais l'Intranet renvoie encore vers la page de connexion : le retour de connexion a peut-être changé. En attendant, donne une session ouverte à `intranet_connexion` avec `cookie`.",
      );
    }
  }
}

/** Lit groupe / utilisateur dans l'en-tête de l'accueil (au mieux, sans donnée métier). */
export function parseIdentity(html: string): { groupe: string | null; utilisateur: string | null } {
  const $ = cheerio.load(html);
  const pick = (sel: string) => $(sel).first().text().replace(/\s+/g, ' ').trim() || null;
  return {
    utilisateur: pick('[id*="lblUtilisateur"], [id*="lblNomUtilisateur"], [id*="UserName"], .user-name'),
    groupe: pick('[id*="lblStructure"], [id*="lblGroupe"], [id*="StructureCourante"], .structure-name'),
  };
}

export async function checkIntranetSession(): Promise<{ groupe: string | null; utilisateur: string | null }> {
  return withIntranet(async (client) => parseIdentity((await client.getPage('/')).html));
}

/**
 * #181 — Ouvre la session Intranet :
 * - `cookie` : réutilise une session ouverte dans un navigateur (vérifiée avant d'être gardée) ;
 * - `code` : termine la connexion arrêtée sur la demande de double authentification ;
 * - rien : session gardée, sinon connexion avec les identifiants SGDF.
 */
export async function connecterIntranet(
  opts: { code?: string; cookie?: string } = {},
): Promise<{ groupe: string | null; utilisateur: string | null }> {
  if (opts.cookie) {
    const cookie = opts.cookie.trim().replace(/^cookie:\s*/i, '');
    let id: { groupe: string | null; utilisateur: string | null };
    try {
      id = parseIdentity((await new IntranetClient(cookie).getPage('/')).html);
    } catch (err) {
      if (!(err instanceof IntranetSessionExpiredError)) throw err;
      throw new IntranetLoginError(
        'session_invalide',
        "Le cookie donné n'ouvre pas l'Intranet (session fermée ou expirée) : recopie l'en-tête Cookie d'une page intranet.sgdf.fr ouverte dans ton navigateur.",
      );
    }
    await writeStoredSession({ cookieHeader: cookie, capturedAt: new Date().toISOString() });
    return id;
  }
  if (opts.code) {
    const result = await resumeIntranetLogin(opts.code);
    await writeStoredSession({ cookieHeader: result.cookieHeader, capturedAt: result.capturedAt });
  }
  return checkIntranetSession();
}
