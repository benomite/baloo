import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const store = vi.hoisted(() => ({ session: null as null | { cookieHeader: string; capturedAt: string } }));
const login = vi.hoisted(() => vi.fn());
const creds = vi.hoisted(() => vi.fn());

vi.mock('../../comptaweb/session-store', () => ({
  readStoredSession: () => store.session,
  writeStoredSession: (_k: string, s: { cookieHeader: string; capturedAt: string }) => {
    store.session = s;
  },
  clearStoredSession: () => {
    store.session = null;
  },
}));
vi.mock('../../services/comptaweb-credentials', () => ({ resolveComptawebCredentials: creds }));
vi.mock('../auth', async (orig) => ({ ...(await orig<typeof import('../auth')>()), performIntranetLogin: login }));

import { checkIntranetSession } from '../client';
import { registerIntranetTools } from '../../mcp/tools/intranet';
import { captureTools } from '../../mcp/tools/__tests__/test-helpers';

const HOME = '<html><span id="lblUtilisateur">Jeanne Test</span><span id="lblStructure">Groupe Test</span></html>';

beforeEach(() => {
  store.session = null;
  login.mockReset().mockResolvedValue({ cookieHeader: 'sess=new', capturedAt: new Date().toISOString() });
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
});
