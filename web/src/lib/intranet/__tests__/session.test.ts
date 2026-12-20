import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const store = vi.hoisted(() => ({ session: null as null | { cookieHeader: string; capturedAt: string } }));
const login = vi.hoisted(() => vi.fn());
const resume = vi.hoisted(() => vi.fn());
const creds = vi.hoisted(() => vi.fn());

vi.mock('../etat-connexion', () => ({
  lireEtat: async () => store.session,
  ecrireEtat: async (_k: string, s: { cookieHeader: string; capturedAt: string }) => {
    store.session = s;
  },
  effacerEtat: async () => {
    store.session = null;
  },
}));
vi.mock('../../services/comptaweb-credentials', () => ({ resolveComptawebCredentials: creds }));
vi.mock('../auth', async (orig) => ({
  ...(await orig<typeof import('../auth')>()),
  performIntranetLogin: login,
  resumeIntranetLogin: resume,
}));

import { checkIntranetSession } from '../client';
import { IntranetLoginError } from '../auth';
import { registerIntranetTools } from '../../mcp/tools/intranet';
import { captureTools } from '../../mcp/tools/__tests__/test-helpers';

const HOME = '<html><span id="lblUtilisateur">Jeanne Test</span><span id="lblStructure">Groupe Test</span></html>';

beforeEach(() => {
  store.session = null;
  login.mockReset().mockResolvedValue({ cookieHeader: 'sess=new', capturedAt: new Date().toISOString() });
  resume.mockReset().mockResolvedValue({ cookieHeader: 'sess=mfa', capturedAt: new Date().toISOString() });
  creds.mockReset().mockResolvedValue({ username: 'u', password: 'p', baseUrl: null });
});
afterEach(() => vi.unstubAllGlobals());

describe('session Intranet', () => {
  it('se connecte une fois puis réutilise la session', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(HOME)));
    const a = await checkIntranetSession();
    await checkIntranetSession();
    expect(a).toEqual({ groupe: 'Groupe Test', utilisateur: 'Jeanne Test' });
    expect(login).toHaveBeenCalledTimes(1);
  });

  it('se reconnecte seule quand la session a expiré', async () => {
    store.session = { cookieHeader: 'sess=old', capturedAt: new Date().toISOString() };
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: 'https://auth.sgdf.fr/auth/x' } }))
      .mockResolvedValueOnce(new Response(HOME));
    vi.stubGlobal('fetch', fetchSpy);
    await checkIntranetSession();
    expect(login).toHaveBeenCalledTimes(1);
    const second = fetchSpy.mock.calls[1] as unknown as [URL, RequestInit];
    expect((second[1].headers as Record<string, string>).Cookie).toBe('sess=new');
  });
});

describe('tool intranet_connexion', () => {
  const tool = () => captureTools(registerIntranetTools).intranet_connexion;

  it('rapporte une session qui fonctionne', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(HOME)));
    const res = (await tool().handler()) as { content: { text: string }[]; isError?: boolean };
    expect(JSON.parse(res.content[0].text)).toMatchObject({ connecte: true, groupe: 'Groupe Test' });
    expect(res.isError).toBeUndefined();
  });

  it("#185 — lit l'accueil sous /Specialisation/Sgdf et rend le relevé des chemins d'après son menu", async () => {
    const menu = `${HOME.replace('</html>', '')}<a href="Pilotage/Extraction/Paiements.aspx">x</a><a href="/Specialisation/Sgdf/Ailleurs/DonsLocaux.aspx">y</a></html>`;
    const fetchSpy = vi.fn(async () => new Response(menu));
    vi.stubGlobal('fetch', fetchSpy);
    const res = (await tool().handler()) as { content: { text: string }[] };
    const json = JSON.parse(res.content[0].text);
    expect((fetchSpy.mock.calls[0] as unknown as [URL])[0].pathname).toBe('/Specialisation/Sgdf/Accueil.aspx');
    expect(json.pages).toContainEqual({
      page: 'extractionPaiements',
      chemin: '/Specialisation/Sgdf/Pilotage/Extraction/Paiements.aspx',
      statut: 'ok',
      chemins_menu: ['/Specialisation/Sgdf/Pilotage/Extraction/Paiements.aspx'],
    });
    expect(json.pages).toContainEqual({
      page: 'donsLocaux',
      chemin: '/Specialisation/Sgdf/Pilotage/Adherents/DonsLocaux.aspx',
      statut: 'a_corriger',
      chemins_menu: ['/Specialisation/Sgdf/Ailleurs/DonsLocaux.aspx'],
    });
  });

  it('renvoie une erreur claire sans identifiants', async () => {
    creds.mockResolvedValue(null);
    const res = (await tool().handler()) as { content: { text: string }[]; isError?: boolean };
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text).erreur).toMatch(/Aucun identifiant SGDF/);
  });

  it('renvoie une erreur claire avec des identifiants invalides', async () => {
    login.mockRejectedValue(new Error('Login Keycloak refusé : "Invalid username or password."'));
    const res = (await tool().handler()) as { content: { text: string }[]; isError?: boolean };
    expect(res.isError).toBe(true);
    expect(JSON.parse(res.content[0].text)).toMatchObject({ connecte: false });
    expect(JSON.parse(res.content[0].text).erreur).toMatch(/refusé/);
  });

  type Res = { content: { text: string }[]; isError?: boolean };
  const call = async (input?: Record<string, unknown>) => {
    const res = (await tool().handler(input)) as Res;
    return { ...res, json: JSON.parse(res.content[0].text) };
  };

  it('#181 — dit pourquoi et où la connexion échoue (raison + étape)', async () => {
    login.mockRejectedValue(new IntranetLoginError('code_demande', 'auth.sgdf.fr demande un code…', 'auth.sgdf.fr/x'));
    const res = await call();
    expect(res.isError).toBe(true);
    expect(res.json).toMatchObject({ connecte: false, raison: 'code_demande', etape: 'auth.sgdf.fr/x' });
  });

  it('#181 — termine la connexion avec le code de double authentification', async () => {
    const fetchSpy = vi.fn(async () => new Response(HOME));
    vi.stubGlobal('fetch', fetchSpy);
    const res = await call({ code: '123456' });
    expect(resume).toHaveBeenCalledWith('123456');
    expect(res.json).toMatchObject({ connecte: true, utilisateur: 'Jeanne Test' });
    expect(store.session?.cookieHeader).toBe('sess=mfa');
    expect(login).not.toHaveBeenCalled();
  });

  it('#181 — réutilise une session ouverte dans un navigateur (cookie vérifié puis gardé)', async () => {
    const fetchSpy = vi.fn(async () => new Response(HOME));
    vi.stubGlobal('fetch', fetchSpy);
    const res = await call({ cookie: 'Cookie: .ASPXAUTH=abc; ASP.NET_SessionId=s' });
    expect(res.json).toMatchObject({ connecte: true, groupe: 'Groupe Test' });
    const first = fetchSpy.mock.calls[0] as unknown as [URL, RequestInit];
    expect((first[1].headers as Record<string, string>).Cookie).toBe('.ASPXAUTH=abc; ASP.NET_SessionId=s');
    expect(store.session?.cookieHeader).toBe('.ASPXAUTH=abc; ASP.NET_SessionId=s');
    expect(login).not.toHaveBeenCalled();
  });

  it('#181 — refuse un cookie qui n’ouvre pas l’Intranet, sans le garder', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://auth.sgdf.fr/auth/x' } })));
    const res = await call({ cookie: 'x=1' });
    expect(res.isError).toBe(true);
    expect(res.json).toMatchObject({ connecte: false, raison: 'session_invalide' });
    expect(store.session).toBeNull();
  });

  it("#181 — login réussi mais l'Intranet renvoie encore vers auth.sgdf.fr : page_changee, pas « session expirée »", async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 302, headers: { location: 'https://auth.sgdf.fr/auth/x' } })));
    const res = await call();
    expect(res.json).toMatchObject({ connecte: false, raison: 'page_changee' });
    expect(res.json.erreur).toMatch(/renvoie encore/);
    expect(store.session).toBeNull();
  });
});
