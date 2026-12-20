// #181 — Connexion à l'Intranet via auth.sgdf.fr, contre un faux serveur :
// chaque échec doit dire pourquoi (raison) et où (étape), et la double
// authentification doit pouvoir se terminer avec un code.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const state = vi.hoisted(() => ({ store: new Map<string, unknown>() }));
vi.mock('../../comptaweb/session-store', () => ({
  readStoredState: (k: string) => state.store.get(k) ?? null,
  writeStoredState: (k: string, d: unknown) => void state.store.set(k, d),
  clearStoredState: (k: string) => void state.store.delete(k),
  readStoredSession: () => null,
  writeStoredSession: () => {},
  clearStoredSession: () => {},
}));

import { IntranetLoginError, lirePageConnexion, performIntranetLogin, resumeIntranetLogin } from '../auth';

const BASE = 'https://intranet.sgdf.fr';
const AUTH = 'https://auth.sgdf.fr/auth/realms/sgdf_production';
const AUTHZ = `${AUTH}/protocol/openid-connect/auth?client_id=intranet&state=SECRET_STATE`;
const ACTION = `${AUTH}/login-actions/authenticate?session_code=SC&execution=EX&tab_id=T`;

const loginForm = (opts: { username?: boolean; password?: boolean; erreur?: string } = {}) => `
<html><head><title>Sign in</title></head><body>
${opts.erreur ? `<span id="input-error" class="pf-v5-c-helper-text__item-text">${opts.erreur}</span>` : ''}
<form id="kc-form-login" action="${ACTION}" method="post">
  ${opts.username !== false ? '<input id="username" name="username" type="text" value="">' : ''}
  ${opts.password !== false ? '<input id="password" name="password" type="password">' : ''}
  <input type="checkbox" name="rememberMe">
  <input type="hidden" id="id-hidden-input" name="credentialId">
  <input type="submit" name="login" value="Sign In">
</form></body></html>`;

const otpForm = (erreur?: string) => `
<html><body>
${erreur ? `<span id="input-error-otp-code">${erreur}</span>` : ''}
<form id="kc-otp-login-form" action="${ACTION}&otp=1" method="post">
  <input type="hidden" name="selectedCredentialId" value="cred-1">
  <input id="otp" name="otp" type="text" autocomplete="off">
  <input type="submit" name="login" value="Sign In">
</form></body></html>`;

const formPost = `
<html><body onload="document.forms[0].submit()">
<form method="post" action="${BASE}/signin-oidc">
  <input type="hidden" name="code" value="THE-CODE"><input type="hidden" name="state" value="S">
  <noscript><button type="submit">Continuer</button></noscript>
</form></body></html>`;

interface Call { url: string; method: string; body: URLSearchParams; cookie: string }
let calls: Call[];

type Handler = (c: Call) => Response;
function serve(handler: Handler) {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL, init: RequestInit) => {
      const c: Call = {
        url: String(input),
        method: init.method ?? 'GET',
        body: new URLSearchParams(typeof init.body === 'string' ? init.body : ''),
        cookie: (init.headers as Record<string, string>).Cookie ?? '',
      };
      calls.push(c);
      return handler(c);
    }),
  );
}
const html = (body: string, status = 200, headers: Record<string, string> = {}) =>
  new Response(body, { status, headers: { 'content-type': 'text/html', ...headers } });
const redirect = (location: string, setCookie?: string) =>
  new Response(null, { status: 302, headers: { location, ...(setCookie ? { 'set-cookie': setCookie } : {}) } });

/** Début commun : l'Intranet renvoie vers Keycloak qui pose son cookie de session d'auth. */
function debut(c: Call): Response | null {
  if (c.url === `${BASE}/` && !c.cookie.includes('.ASPXAUTH')) return redirect(AUTHZ);
  if (c.url === AUTHZ) return html(loginForm(), 200, { 'set-cookie': 'AUTH_SESSION_ID=kc1; Path=/' });
  return null;
}
/** Fin commune : le retour OIDC pose la session Intranet. */
function fin(c: Call): Response | null {
  if (c.url === `${BASE}/signin-oidc` && c.method === 'POST' && c.body.get('code') === 'THE-CODE') {
    return redirect(`${BASE}/`, '.ASPXAUTH=ok; Path=/; HttpOnly');
  }
  if (c.url === `${BASE}/` && c.cookie.includes('.ASPXAUTH=ok')) return html('<html>Accueil</html>');
  return null;
}

async function echec(p: Promise<unknown>): Promise<IntranetLoginError> {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(IntranetLoginError);
  return err as IntranetLoginError;
}

beforeEach(() => {
  state.store.clear();
  delete process.env.CREDENTIALS_KEY; // sans clé : repli sur le fichier (mocké ici)
});
afterEach(() => vi.unstubAllGlobals());

describe('connexion Intranet (#181)', () => {
  it('suit le retour form_post servi par auth.sgdf.fr lui-même (avant : « page Keycloak inattendue »)', async () => {
    serve((c) => {
      const r = debut(c) ?? fin(c);
      if (r) return r;
      if (c.url === ACTION && c.body.get('password') === 'p') return html(formPost);
      throw new Error(`inattendu ${c.method} ${c.url}`);
    });
    const res = await performIntranetLogin('u', 'p', { baseUrl: BASE });
    expect(res.cookieHeader).toContain('.ASPXAUTH=ok');
    const post = calls.find((c) => c.url === ACTION)!;
    expect(post.body.get('username')).toBe('u');
    expect(post.body.get('login')).toBe('Sign In');
    expect(post.body.has('rememberMe')).toBe(false); // case non cochée : pas envoyée
    expect(post.cookie).toContain('AUTH_SESSION_ID=kc1');
  });

  it('remplit identifiant puis mot de passe quand Keycloak les demande sur deux pages', async () => {
    serve((c) => {
      if (c.url === AUTHZ) return html(loginForm({ password: false }));
      const r = debut(c) ?? fin(c);
      if (r) return r;
      if (c.url === ACTION && c.body.get('username') === 'u' && !c.body.has('password')) return html(loginForm({ username: false }));
      if (c.url === ACTION && c.body.get('password') === 'p') return redirect(`${BASE}/signin-oidc-get`);
      if (c.url === `${BASE}/signin-oidc-get`) return redirect(`${BASE}/`, '.ASPXAUTH=ok; Path=/');
      throw new Error(`inattendu ${c.method} ${c.url}`);
    });
    const res = await performIntranetLogin('u', 'p', { baseUrl: BASE });
    expect(res.cookieHeader).toContain('.ASPXAUTH=ok');
  });

  it('identifiants refusés : raison identifiants_refuses avec le message de Keycloak', async () => {
    serve((c) => debut(c) ?? html(loginForm({ erreur: 'Invalid username or password.' })));
    const err = await echec(performIntranetLogin('u', 'faux', { baseUrl: BASE }));
    expect(err.raison).toBe('identifiants_refuses');
    expect(err.message).toMatch(/Invalid username or password/);
  });

  it('code demandé : raison code_demande, puis la connexion se termine avec le code', async () => {
    serve((c) => {
      const r = debut(c) ?? fin(c);
      if (r) return r;
      if (c.url === ACTION && c.body.get('password') === 'p') return html(otpForm());
      if (c.url === `${ACTION}&otp=1` && c.body.get('otp') === '123456' && c.cookie.includes('AUTH_SESSION_ID=kc1')) {
        return html(formPost);
      }
      if (c.url === `${ACTION}&otp=1`) return html(otpForm('Invalid authenticator code.'));
      throw new Error(`inattendu ${c.method} ${c.url}`);
    });
    const err = await echec(performIntranetLogin('u', 'p', { baseUrl: BASE }));
    expect(err.raison).toBe('code_demande');
    expect(err.message).toMatch(/code/);

    const mauvais = await echec(resumeIntranetLogin('000000'));
    expect(mauvais.raison).toBe('code_demande');
    expect(mauvais.message).toMatch(/refusé.*Invalid authenticator code/);

    const res = await resumeIntranetLogin(' 123456 ');
    expect(res.cookieHeader).toContain('.ASPXAUTH=ok');
    const envoi = calls.find((c) => c.body.get('otp') === '123456')!;
    expect(envoi.body.get('selectedCredentialId')).toBe('cred-1');
    await expect(resumeIntranetLogin('123456')).rejects.toThrow(/Aucune connexion Intranet n'attend de code/);
  });

  it('page inconnue sur auth.sgdf.fr : raison page_changee, étape sans la query', async () => {
    serve((c) => debut(c) ?? html('<html><head><title>Nouvelle connexion SGDF</title></head><body><div id="app"></div></body></html>'));
    const err = await echec(performIntranetLogin('u', 'p', { baseUrl: BASE }));
    expect(err.raison).toBe('page_changee');
    expect(err.message).toMatch(/Nouvelle connexion SGDF/);
    expect(err.etape).toBe('auth.sgdf.fr/auth/realms/sgdf_production/login-actions/authenticate');
    expect(err.message).not.toMatch(/session_code|SECRET_STATE/);
  });

  it('page de connexion introuvable dès le départ : page_changee', async () => {
    serve((c) => (c.url === `${BASE}/` ? redirect(AUTHZ) : html('<html><title>Erreur</title><h1>We are sorry...</h1></html>')));
    const err = await echec(performIntranetLogin('u', 'p', { baseUrl: BASE }));
    expect(err.raison).toBe('page_changee');
    expect(err.message).toMatch(/We are sorry/);
  });

  it('action demandée après le mot de passe (mot de passe à changer) : action_demandee', async () => {
    serve((c) => {
      const r = debut(c);
      if (r) return r;
      return html(
        `<html><h1 id="kc-page-title">Update password</h1><form id="kc-passwd-update-form" action="${ACTION}"><input type="password" name="password-new"></form></html>`,
      );
    });
    const err = await echec(performIntranetLogin('u', 'p', { baseUrl: BASE }));
    expect(err.raison).toBe('action_demandee');
    expect(err.message).toMatch(/Update password/);
  });

  it('HTTP 500 sur le chemin : page_changee avec le statut', async () => {
    serve((c) => (c.url === `${BASE}/` ? redirect(AUTHZ) : html('<html>oops</html>', 500)));
    const err = await echec(performIntranetLogin('u', 'p', { baseUrl: BASE }));
    expect(err.raison).toBe('page_changee');
    expect(err.message).toMatch(/HTTP 500/);
  });

  it('serveur injoignable : raison injoignable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))));
    const err = await echec(performIntranetLogin('u', 'p', { baseUrl: BASE }));
    expect(err.raison).toBe('injoignable');
  });
});

describe('lirePageConnexion', () => {
  it("ne prend pas un champ caché `code` pour une demande de code", () => {
    expect(lirePageConnexion(formPost).type).toBe('retour');
  });
  it('reconnaît un code envoyé par e-mail', () => {
    const p = lirePageConnexion(`<form action="/x"><input name="emailCode" type="text"></form>`);
    expect(p).toMatchObject({ type: 'code', codeField: 'emailCode' });
  });
});
