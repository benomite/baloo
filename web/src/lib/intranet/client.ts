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
import {
  ALLOWED_PAGES,
  IntranetForbiddenError,
  assertPageAllowed,
  assertRequestAllowed,
  type IntranetPageKey,
  type PostbackKind,
} from './guard';
import { cheminsDansLeMenu, liensDuMenu, releverPages, type RelevePage } from './menu';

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
  /** #193 — Statut HTTP et en-tête Content-Disposition bruts, pour décrire une réponse inattendue. */
  status?: number;
  disposition?: string | null;
}

export interface PostbackInput {
  kind: PostbackKind;
  values?: Record<string, string>;
  eventTarget?: string;
  button?: { name: string; value: string; image?: boolean };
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

/**
 * #185 — L'Intranet renvoie vers sa page d'erreur quand la page demandée
 * n'existe pas (`/Specialisation/Sgdf/erreurs/Erreur.aspx?aspxerrorpath=…`) :
 * c'est le chemin de la liste blanche qui est faux.
 */
export class IntranetPageIntrouvableError extends Error {
  constructor(
    public readonly chemin: string,
    /** Chemins où le menu de l'Intranet cite la même page (vide si inconnu). */
    public readonly cheminsMenu: string[] = [],
    page?: IntranetPageKey,
  ) {
    const cle = page ? `ALLOWED_PAGES.${page}` : 'ALLOWED_PAGES';
    const indice = !page
      ? ''
      : cheminsMenu.length
        ? ` Le menu de l'Intranet la place à : ${cheminsMenu.join(', ')}.`
        : " Le menu de l'Intranet ne la cite pas sous ce nom : relever son adresse dans un navigateur.";
    super(
      `Page Intranet introuvable : ${chemin} (l'Intranet renvoie vers sa page d'erreur). Chemin à corriger dans ${cle} (web/src/lib/intranet/guard.ts).${indice}`,
    );
    this.name = 'IntranetPageIntrouvableError';
  }
}

const PAGE_ERREUR = /\/erreurs?\/erreur\.aspx$/i;
const MAX_REDIRECTIONS = 3;
const PAGE_AIGUILLAGE = /^\/Specialisation\/Sgdf\/Default\.aspx$/i;

/**
 * #201 — `Default.aspx?redirect=…` est la page d'aiguillage qui pose le contexte
 * (délégation, saison, individu) d'une session neuve. On la suit si `redirect`
 * vise une page de la liste blanche du même hôte ; sinon, refus.
 */
function aiguillageAdmis(suivante: URL, base: URL): boolean {
  if (!PAGE_AIGUILLAGE.test(suivante.pathname)) return false;
  const cible = suivante.searchParams.get('redirect');
  if (!cible) return false;
  try {
    const u = new URL(cible, base);
    return u.host === base.host && pageDeLaListeBlanche(u.pathname) !== null;
  } catch {
    return false;
  }
}

/** Reporte les `Set-Cookie` d'une réponse dans l'en-tête Cookie (nom=valeur, le dernier gagne). */
function fusionnerCookies(cookie: string, res: Response): string {
  const poses = res.headers.getSetCookie?.() ?? [];
  if (!poses.length) return cookie;
  const jar = new Map<string, string>();
  for (const part of cookie.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
  for (const sc of poses) {
    const [nv] = sc.split(';');
    const i = nv.indexOf('=');
    if (i > 0) jar.set(nv.slice(0, i).trim(), nv.slice(i + 1).trim());
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}

function pageDeLaListeBlanche(path: string): IntranetPageKey | null {
  try {
    return assertPageAllowed(path);
  } catch {
    return null;
  }
}

/**
 * Requête gardée. Une redirection vers auth.sgdf.fr = session expirée ; vers
 * la page d'erreur = page introuvable. Un GET suit une redirection vers une
 * page de la liste blanche sur le même hôte (ex. `/Accueil.aspx` →
 * `/Specialisation/Sgdf/Accueil.aspx`) ;
 * toute autre redirection reste une erreur (et jamais suivie après un POST).
 * #201 — Elle suit aussi l'aiguillage `Default.aspx?redirect=<page admise>` ; les
 * `Set-Cookie` des sauts sont reportés dans le Cookie des requêtes suivantes.
 */
async function rawRequest(
  cookie: string,
  method: 'GET' | 'POST',
  path: string,
  body?: URLSearchParams,
): Promise<{ res: Response; path: string; cookie: string }> {
  const base = new URL(intranetBaseUrl());
  let url = new URL(path, base);
  for (let sauts = 0; ; sauts++) {
    const headers: Record<string, string> = {
      Cookie: cookie,
      'User-Agent': USER_AGENT,
      Accept: 'text/html,application/xhtml+xml,application/octet-stream,*/*',
    };
    if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
    const res = await fetch(url, { method, redirect: 'manual', headers, body: body?.toString() });
    if (res.status < 300 || res.status >= 400) {
      if (!res.ok) throw new Error(`${method} ${url.pathname} a échoué : HTTP ${res.status}`);
      return { res, path: url.pathname, cookie };
    }
    cookie = fusionnerCookies(cookie, res);
    const loc = res.headers.get('location');
    if (isAuthRedirect(loc) || /login|signin/i.test(loc ?? '')) throw new IntranetSessionExpiredError();
    let suivante: URL | null = null;
    try {
      suivante = loc ? new URL(loc, url) : null;
    } catch {
      suivante = null;
    }
    if (suivante && PAGE_ERREUR.test(suivante.pathname)) throw new IntranetPageIntrouvableError(url.pathname);
    const admise =
      method === 'GET' &&
      suivante !== null &&
      suivante.host === base.host &&
      sauts < MAX_REDIRECTIONS &&
      (pageDeLaListeBlanche(suivante.pathname) !== null || aiguillageAdmis(suivante, base));
    if (!admise || !suivante) throw new Error(`Redirection inattendue ${res.status} vers ${loc}`);
    url = suivante;
  }
}

/** #185 — Liens du menu de l'accueil : chemins .aspx du même hôte. */
export function liensAccueil(html: string): string[] {
  return liensDuMenu(html, new URL(ALLOWED_PAGES.accueil, intranetBaseUrl()).toString());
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
    let lu: { res: Response; path: string; cookie: string };
    try {
      lu = await rawRequest(this.cookie, 'GET', ALLOWED_PAGES[page]);
    } catch (err) {
      if (!(err instanceof IntranetPageIntrouvableError) || page === 'accueil') throw err;
      throw new IntranetPageIntrouvableError(err.chemin, await this.cheminsDuMenu(page), page);
    }
    this.cookie = lu.cookie; // cookies posés par l'aiguillage, gardés pour les requêtes suivantes
    const html = await lu.res.text();
    // Redirection suivie : la page servie est celle de la liste blanche où l'on a abouti.
    return { page: assertPageAllowed(lu.path), html, form: safeForm(html) };
  }

  /** Où le menu de l'accueil cite la page ; au mieux : une erreur ici ne masque pas « page introuvable ». */
  private async cheminsDuMenu(page: IntranetPageKey): Promise<string[]> {
    try {
      return cheminsDansLeMenu(page, liensAccueil((await this.getPage(ALLOWED_PAGES.accueil)).html));
    } catch {
      return [];
    }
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
      status: res.status,
      disposition: res.headers.get('content-disposition'),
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
    const { res } = await rawRequest(this.cookie, 'POST', path, buildPostbackBody(current.form, input));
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
    return (await rawRequest(this.cookie, 'POST', path, body)).res;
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
    utilisateur: pick('[id*="lblUtilisateur" i], [id*="lblNomUtilisateur" i], [id*="UserName" i], .user-name'),
    groupe: pick('[id*="lblStructure" i], [id*="lblGroupe" i], [id*="StructureCourante" i], .structure-name'),
  };
}

/**
 * #193 — Éléments de l'accueil qui pourraient porter groupe / utilisateur
 * (id ou classe évocateurs), sans leur texte : de quoi choisir les bons
 * sélecteurs d'après la vraie page, sans recopier un nom.
 */
export function candidatsIdentite(html: string): { balise: string; id: string | null; classe: string | null }[] {
  const $ = cheerio.load(html);
  const evocateur = /user|utilisateur|login|structure|groupe|profil|compte|identit|connect/i;
  const out: { balise: string; id: string | null; classe: string | null }[] = [];
  $('[id], [class]').each((_, el) => {
    const $el = $(el);
    const id = $el.attr('id') ?? null;
    const classe = $el.attr('class') ?? null;
    if (!evocateur.test(`${id ?? ''} ${classe ?? ''}`)) return;
    if (el.tagName === 'input' || el.tagName === 'script' || el.tagName === 'form') return;
    if (!$el.text().trim()) return;
    out.push({ balise: el.tagName, id, classe });
  });
  return out;
}

const IDENTITE_NON_LUE =
  "Groupe et utilisateur introuvables dans l'en-tête de l'accueil : la session est pourtant ouverte (l'accueil et son menu ont été lus), ce sont les sélecteurs de parseIdentity qui ne correspondent pas à la page. `pnpm intranet:echantillons` relève les éléments candidats (accueil.identite.json).";

export async function checkIntranetSession(): Promise<{ groupe: string | null; utilisateur: string | null }> {
  return withIntranet(async (client) => parseIdentity((await client.getPage(ALLOWED_PAGES.accueil)).html));
}

export interface ConnexionIntranet {
  groupe: string | null;
  utilisateur: string | null;
  /** #193 — Pourquoi groupe / utilisateur manquent, quand ils manquent (null sinon). */
  identite_note: string | null;
  /** #185 — Chemin de chaque page de la liste blanche, comparé au menu de l'accueil. */
  pages: RelevePage[];
}

/** Identité et relevé des chemins, lus dans l'accueil. */
async function lireAccueil(client: IntranetClient): Promise<ConnexionIntranet> {
  const accueil = await client.getPage(ALLOWED_PAGES.accueil);
  const id = parseIdentity(accueil.html);
  return {
    ...id,
    identite_note: id.groupe && id.utilisateur ? null : IDENTITE_NON_LUE,
    pages: releverPages(liensAccueil(accueil.html)),
  };
}

/**
 * #181 — Ouvre la session Intranet :
 * - `cookie` : réutilise une session ouverte dans un navigateur (vérifiée avant d'être gardée) ;
 * - `code` : termine la connexion arrêtée sur la demande de double authentification ;
 * - rien : session gardée, sinon connexion avec les identifiants SGDF.
 */
export async function connecterIntranet(opts: { code?: string; cookie?: string } = {}): Promise<ConnexionIntranet> {
  if (opts.cookie) {
    const cookie = opts.cookie.trim().replace(/^cookie:\s*/i, '');
    let id: ConnexionIntranet;
    try {
      id = await lireAccueil(new IntranetClient(cookie));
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
  return withIntranet(lireAccueil);
}
