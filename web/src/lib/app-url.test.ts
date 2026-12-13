import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const headersMock = vi.fn();
vi.mock('next/headers', () => ({ headers: () => headersMock() }));

import { resolveAppUrl, PRODUCTION_APP_URL } from './app-url';

const hdrs = (o: Record<string, string>) => ({ get: (k: string) => o[k] ?? null });

describe('resolveAppUrl', () => {
  beforeEach(() => {
    vi.stubEnv('AUTH_URL', '');
    vi.stubEnv('NEXTAUTH_URL', '');
    headersMock.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('hors requête (MCP) : site de production, jamais localhost', async () => {
    headersMock.mockRejectedValue(new Error('headers() outside request scope'));
    const url = await resolveAppUrl();
    expect(url).toBe(PRODUCTION_APP_URL);
    expect(url).not.toContain('localhost');
  });

  it('AUTH_URL prioritaire', async () => {
    vi.stubEnv('AUTH_URL', 'https://baloo.example.org');
    expect(await resolveAppUrl()).toBe('https://baloo.example.org');
  });

  it('AUTH_URL en localhost est ignoré', async () => {
    vi.stubEnv('AUTH_URL', 'http://localhost:3000');
    headersMock.mockRejectedValue(new Error('no request'));
    expect(await resolveAppUrl()).toBe(PRODUCTION_APP_URL);
  });

  it('host de la requête utilisé s’il est public', async () => {
    headersMock.mockResolvedValue(hdrs({ host: 'baloo.benomite.com' }));
    expect(await resolveAppUrl()).toBe('https://baloo.benomite.com');
  });

  it('host localhost de la requête ignoré', async () => {
    headersMock.mockResolvedValue(hdrs({ host: 'localhost:3000', 'x-forwarded-proto': 'http' }));
    expect(await resolveAppUrl()).toBe(PRODUCTION_APP_URL);
  });
});
