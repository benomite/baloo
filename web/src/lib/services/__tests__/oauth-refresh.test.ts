// OAuth MCP (#128) : refresh tokens rotatifs, révocation de la connexion,
// et motifs de refus explicites sur /api/mcp.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient, type DbWrapper } from '../../db';

let testDb: DbWrapper;

vi.mock('../../db', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../db')>();
  return { ...actual, getDb: () => testDb };
});
vi.mock('@/lib/db/business-schema', () => ({ ensureBusinessSchema: async () => {} }));
vi.mock('@/lib/log', () => ({ logError: () => {} }));

import { POST as tokenPost } from '../../../app/oauth/token/route';
import { POST as revokePost } from '../../../app/oauth/revoke/route';
import { GET as metadataGet } from '../../../app/.well-known/oauth-authorization-server/route';
import { GET as mcpGet } from '../../../app/api/mcp/route';
import { issueAuthorizationCode } from '../oauth-codes';
import { listActiveTokensForUser, revokeTokenByHash } from '../oauth-access-tokens';
import { hashOauthToken } from '../../oauth/tokens';
import { createHash } from 'crypto';

const VERIFIER = 'v'.repeat(50);
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url');

async function setup(): Promise<DbWrapper> {
  const client = createClient({ url: 'file::memory:' });
  await client.execute('PRAGMA foreign_keys = OFF');
  const db = wrapClient(client);
  await db.exec(`
    CREATE TABLE oauth_clients (client_id TEXT PRIMARY KEY, client_name TEXT);
    CREATE TABLE oauth_authorization_codes (
      code_hash TEXT PRIMARY KEY, client_id TEXT, user_id TEXT, scope TEXT, code_challenge TEXT,
      code_challenge_method TEXT, redirect_uri TEXT, expires_at TEXT, used_at TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE oauth_access_tokens (
      token_hash TEXT PRIMARY KEY, client_id TEXT, user_id TEXT, scope TEXT, expires_at TEXT,
      revoked_at TEXT, last_used_at TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE oauth_refresh_tokens (
      token_hash TEXT PRIMARY KEY, family_id TEXT NOT NULL, client_id TEXT, user_id TEXT,
      scope TEXT, access_token_hash TEXT NOT NULL, expires_at TEXT, used_at TEXT, revoked_at TEXT,
      created_at TEXT DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE TABLE users (id TEXT PRIMARY KEY, group_id TEXT, role TEXT);
    CREATE TABLE user_unites (user_id TEXT, unite_id TEXT);
    INSERT INTO oauth_clients VALUES ('c1', 'Claude'), ('c2', 'Autre');
    INSERT INTO users VALUES ('u1', 'g1', 'tresorier');
  `);
  return db;
}

function form(body: Record<string, string>): Request {
  return new Request('http://localhost/oauth/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(body).toString(),
  });
}

async function connect(scope = 'treso') {
  const code = await issueAuthorizationCode({
    client_id: 'c1',
    user_id: 'u1',
    scope,
    code_challenge: CHALLENGE,
    code_challenge_method: 'S256',
    redirect_uri: 'http://localhost/cb',
  });
  const res = await tokenPost(
    form({
      grant_type: 'authorization_code',
      code,
      redirect_uri: 'http://localhost/cb',
      client_id: 'c1',
      code_verifier: VERIFIER,
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as {
    access_token: string;
    refresh_token: string;
    expires_in: number;
  };
}

function refresh(refresh_token: string, client_id = 'c1') {
  return tokenPost(form({ grant_type: 'refresh_token', refresh_token, client_id }));
}

function mcp(token?: string) {
  return mcpGet(
    new Request('http://localhost/api/mcp', {
      headers: token ? { authorization: `Bearer ${token}`, host: 'localhost' } : { host: 'localhost' },
    }),
  );
}

beforeEach(async () => {
  testDb = await setup();
});
afterEach(() => {
  vi.useRealTimers();
});

describe('émission et métadonnées', () => {
  it('émet un refresh_token avec l’access token', async () => {
    const t = await connect();
    expect(t.access_token).toMatch(/^boa_/);
    expect(t.refresh_token).toMatch(/^bor_/);
  });

  it('annonce refresh_token dans grant_types_supported', async () => {
    const meta = await (await metadataGet(new Request('http://localhost/x'))).json();
    expect(meta.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
  });
});

describe('grant_type=refresh_token', () => {
  it('fait tourner les jetons ; le client continue après l’expiration de l’access token', async () => {
    const t = await connect();
    // Après expiration (31 j) l’ancien jeton est refusé…
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 31 * 86400 * 1000));
    expect((await mcp(t.access_token)).status).toBe(401);

    // … le refresh donne un nouveau couple, valable.
    const res = await refresh(t.refresh_token);
    expect(res.status).toBe(200);
    const next = await res.json();
    expect(next.access_token).not.toBe(t.access_token);
    expect(next.refresh_token).not.toBe(t.refresh_token);
    expect(next.token_type).toBe('Bearer');
    const ok = await mcp(next.access_token);
    expect(ok.status).not.toBe(401);
    expect(ok.status).not.toBe(403);
  });

  it('rejette un refresh token rejoué (invalid_grant) et coupe toute la connexion', async () => {
    const t = await connect();
    const next = await (await refresh(t.refresh_token)).json();

    const replay = await refresh(t.refresh_token);
    expect(replay.status).toBe(400);
    expect((await replay.json()).error).toBe('invalid_grant');

    // Le rejeu laisse penser à un vol : le jeton rotaté et l’access token tombent aussi.
    const after = await refresh(next.refresh_token);
    expect((await after.json()).error).toBe('invalid_grant');
    const refused = await mcp(next.access_token);
    expect(refused.status).toBe(401);
    expect(refused.headers.get('WWW-Authenticate')).toContain('error_description="revoked"');
  });

  it('rejette un refresh token inconnu, expiré ou d’un autre client', async () => {
    const t = await connect();
    expect((await (await refresh('bor_inconnu')).json()).error).toBe('invalid_grant');
    expect((await (await refresh(t.refresh_token, 'c2')).json()).error).toBe('invalid_grant');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 91 * 86400 * 1000));
    expect((await (await refresh(t.refresh_token)).json()).error).toBe('invalid_grant');
  });

  it('exige refresh_token et client_id', async () => {
    const res = await tokenPost(form({ grant_type: 'refresh_token' }));
    expect(res.status).toBe(400);
    expect((await res.json()).error).toBe('invalid_request');
  });
});

describe('révocation de la connexion', () => {
  it('/oauth/revoke avec l’access token révoque aussi le refresh token', async () => {
    const t = await connect();
    const res = await revokePost(
      new Request('http://localhost/oauth/revoke', {
        method: 'POST',
        body: new URLSearchParams({ token: t.access_token }).toString(),
      }),
    );
    expect(res.status).toBe(200);
    expect((await (await refresh(t.refresh_token)).json()).error).toBe('invalid_grant');
  });

  it('/oauth/revoke avec le refresh token coupe aussi l’access token', async () => {
    const t = await connect();
    await revokePost(
      new Request('http://localhost/oauth/revoke', {
        method: 'POST',
        body: new URLSearchParams({ token: t.refresh_token }).toString(),
      }),
    );
    expect((await refresh(t.refresh_token)).status).toBe(400);
    expect((await mcp(t.access_token)).status).toBe(401);
  });

  it('/moi/connexions (revokeTokenByHash) révoque la connexion et ses refresh tokens', async () => {
    const t = await connect();
    const next = await (await refresh(t.refresh_token)).json();

    const listed = await listActiveTokensForUser('u1');
    expect(listed).toHaveLength(1);
    await revokeTokenByHash('u1', listed[0].token_hash);

    expect((await (await refresh(next.refresh_token)).json()).error).toBe('invalid_grant');
    expect(await listActiveTokensForUser('u1')).toHaveLength(0);
  });

  it('un autre utilisateur ne peut pas révoquer la connexion', async () => {
    const t = await connect();
    await revokeTokenByHash('u2', hashOauthToken(t.access_token));
    expect((await refresh(t.refresh_token)).status).toBe(200);
  });
});

describe('refus sur /api/mcp', () => {
  it('sans jeton : 401 avec resource_metadata, sans error', async () => {
    const res = await mcp();
    expect(res.status).toBe(401);
    const h = res.headers.get('WWW-Authenticate')!;
    expect(h).toContain('resource_metadata=');
    expect(h).not.toContain('error=');
  });

  it('jeton inconnu', async () => {
    const res = await mcp('boa_nope');
    expect(res.status).toBe(401);
    const h = res.headers.get('WWW-Authenticate')!;
    expect(h).toContain('error="invalid_token"');
    expect(h).toContain('error_description="unknown"');
    const body = await res.json();
    expect(body.error).toBe('invalid_token');
    expect(body.reason).toBe('unknown');
  });

  it('jeton expiré', async () => {
    const t = await connect();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 31 * 86400 * 1000));
    const res = await mcp(t.access_token);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error_description="expired"');
    expect((await res.json()).reason).toBe('expired');
  });

  it('jeton révoqué', async () => {
    const t = await connect();
    await revokeTokenByHash('u1', hashOauthToken(t.access_token));
    const res = await mcp(t.access_token);
    expect(res.status).toBe(401);
    expect(res.headers.get('WWW-Authenticate')).toContain('error_description="revoked"');
    expect((await res.json()).reason).toBe('revoked');
  });

  it('droit manquant : 403 insufficient_scope', async () => {
    const t = await connect('lecture');
    const res = await mcp(t.access_token);
    expect(res.status).toBe(403);
    expect(res.headers.get('WWW-Authenticate')).toContain('error="insufficient_scope"');
    expect((await res.json()).error).toBe('insufficient_scope');
  });
});
