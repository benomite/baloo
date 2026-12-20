// #181 — Sur Vercel, `/tmp` est propre à chaque instance : la connexion qui
// attend le code et la session Intranet doivent vivre en base (chiffrées),
// sinon la relance avec `code` échoue dès qu'elle tombe sur une autre
// instance, et chaque démarrage à froid redemande un code.
// Si ce test rougit : l'état de connexion est repassé par le fichier
// (session-store) ; garde `etat-connexion.ts` en base quand CREDENTIALS_KEY existe.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient } from '../../db';

let testDb: ReturnType<typeof wrapClient>;
vi.mock('../../db', async (orig) => ({ ...(await orig<typeof import('../../db')>()), getDb: () => testDb }));

// Le « /tmp » de chaque instance Vercel : on change d'instance entre deux appels.
const instances = vi.hoisted(() => ({ courante: 'A', fichiers: new Map<string, Map<string, unknown>>() }));
const tmp = () => {
  if (!instances.fichiers.has(instances.courante)) instances.fichiers.set(instances.courante, new Map());
  return instances.fichiers.get(instances.courante)!;
};
vi.mock('../../comptaweb/session-store', () => ({
  readStoredState: (k: string) => tmp().get(k) ?? null,
  writeStoredState: (k: string, d: unknown) => void tmp().set(k, d),
  clearStoredState: (k: string) => void tmp().delete(k),
}));
const creds = vi.hoisted(() => vi.fn());
vi.mock('../../services/comptaweb-credentials', () => ({ resolveComptawebCredentials: creds }));

import { IntranetLoginError } from '../auth';
import { connecterIntranet } from '../client';
import { ecrireEtat, effacerEtat, lireEtat } from '../etat-connexion';

const BASE = 'https://intranet.sgdf.fr';
const AUTHZ = 'https://auth.sgdf.fr/auth/realms/sgdf/protocol/openid-connect/auth?state=S';
const ACTION = 'https://auth.sgdf.fr/auth/realms/sgdf/login-actions/authenticate?session_code=SC';
const LOGIN = `<form id="kc-form-login" action="${ACTION}" method="post"><input name="username"><input name="password" type="password"></form>`;
const OTP = `<form id="kc-otp-login-form" action="${ACTION}&otp=1" method="post"><input name="otp" type="text"></form>`;
const RETOUR = `<form method="post" action="${BASE}/signin-oidc"><input type="hidden" name="code" value="C"><input type="hidden" name="state" value="S"></form>`;
const HOME = '<html><span id="lblUtilisateur">Jeanne Test</span><span id="lblStructure">Groupe Test</span></html>';

const html = (b: string, headers: Record<string, string> = {}) => new Response(b, { headers: { 'content-type': 'text/html', ...headers } });
const redirect = (location: string, setCookie?: string) =>
  new Response(null, { status: 302, headers: { location, ...(setCookie ? { 'set-cookie': setCookie } : {}) } });

/** Faux auth.sgdf.fr qui exige un code ; compte les connexions par mot de passe. */
let connexionsParMotDePasse = 0;
function serveur() {
  connexionsParMotDePasse = 0;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: URL, init: RequestInit) => {
      const url = String(input);
      const body = new URLSearchParams(typeof init.body === 'string' ? init.body : '');
      const cookie = (init.headers as Record<string, string>).Cookie ?? '';
      if (url === `${BASE}/` || url === `${BASE}/Specialisation/Sgdf/Accueil.aspx`) return cookie.includes('.ASPXAUTH=ok') ? html(HOME) : redirect(AUTHZ);
      if (url === AUTHZ) return html(LOGIN, { 'set-cookie': 'AUTH_SESSION_ID=kc1; Path=/' });
      if (url === ACTION && body.get('password') === 'p') {
        connexionsParMotDePasse++;
        return html(OTP);
      }
      if (url === `${ACTION}&otp=1` && body.get('otp') === '123456' && cookie.includes('AUTH_SESSION_ID=kc1')) return html(RETOUR);
      if (url === `${BASE}/signin-oidc`) return redirect(`${BASE}/`, '.ASPXAUTH=ok; Path=/');
      throw new Error(`inattendu ${url}`);
    }),
  );
}

beforeAll(() => {
  process.env.CREDENTIALS_KEY = Buffer.alloc(32, 9).toString('base64');
});
beforeEach(() => {
  testDb = wrapClient(createClient({ url: 'file::memory:' }));
  instances.courante = 'A';
  instances.fichiers.clear();
  creds.mockReset().mockResolvedValue({ username: 'u', password: 'p', baseUrl: null });
});
afterEach(() => vi.unstubAllGlobals());

describe('état de la connexion Intranet en base (#181)', () => {
  it('la relance avec le code aboutit sur une autre instance, et la session survit au démarrage à froid', async () => {
    serveur();
    const err = await connecterIntranet().then(
      () => null,
      (e) => e,
    );
    expect(err).toBeInstanceOf(IntranetLoginError);
    expect((err as IntranetLoginError).raison).toBe('code_demande');

    instances.courante = 'B'; // l'utilisateur donne le code : autre instance, /tmp vide
    expect(await connecterIntranet({ code: '123456' })).toMatchObject({ groupe: 'Groupe Test', utilisateur: 'Jeanne Test' });

    instances.courante = 'C'; // démarrage à froid : la session est encore là, pas de nouveau code
    expect(await connecterIntranet()).toMatchObject({ utilisateur: 'Jeanne Test' });
    expect(connexionsParMotDePasse).toBe(1);
  });

  it('cookie et connexion en attente ne sont jamais en clair en base', async () => {
    await ecrireEtat('intranet-session', { cookieHeader: '.ASPXAUTH=secret-de-session', capturedAt: new Date().toISOString() });
    const rows = await testDb.prepare('SELECT data_encrypted FROM intranet_etat_connexion').all<{ data_encrypted: string }>();
    expect(rows).toHaveLength(1);
    expect(rows[0].data_encrypted).not.toContain('secret-de-session');
    expect(await lireEtat('intranet-session', 60_000)).toMatchObject({ cookieHeader: '.ASPXAUTH=secret-de-session' });
  });

  it('un état périmé ou effacé ne ressort pas (ligne gardée, contenu vidé)', async () => {
    await ecrireEtat('intranet-code', { a: 1 });
    expect(await lireEtat('intranet-code', 60_000)).toEqual({ a: 1 });
    expect(await lireEtat('intranet-code', -1)).toBeNull();
    await effacerEtat('intranet-code');
    expect(await lireEtat('intranet-code', 60_000)).toBeNull();
    expect(await testDb.prepare('SELECT COUNT(*) AS n FROM intranet_etat_connexion').get<{ n: number }>()).toEqual({ n: 1 });
  });
});
