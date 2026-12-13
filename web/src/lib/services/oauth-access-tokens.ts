import { getDb } from '../db';
import { generateAccessToken, hashOauthToken } from '../oauth/tokens';

const ACCESS_TOKEN_TTL_DAYS = 30;

export interface IssuedAccessToken {
  plain: string;
  hash: string;
  expires_at: string;
}

export async function issueAccessToken(opts: {
  client_id: string;
  user_id: string;
  scope: string;
}): Promise<IssuedAccessToken> {
  const { plain, hash } = generateAccessToken();
  const expiresAt = new Date(Date.now() + ACCESS_TOKEN_TTL_DAYS * 86400 * 1000).toISOString();
  await getDb()
    .prepare(
      `INSERT INTO oauth_access_tokens (token_hash, client_id, user_id, scope, expires_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(hash, opts.client_id, opts.user_id, opts.scope, expiresAt);
  return { plain, hash, expires_at: expiresAt };
}

export interface AccessTokenContext {
  user_id: string;
  scope: string;
  client_id: string;
}

export type AccessTokenRefusal = 'expired' | 'revoked' | 'unknown';

export type AccessTokenCheck =
  | { ok: true; ctx: AccessTokenContext }
  | { ok: false; reason: AccessTokenRefusal };

export async function verifyAccessToken(plain: string): Promise<AccessTokenContext | null> {
  const res = await checkAccessToken(plain);
  return res.ok ? res.ctx : null;
}

/** Comme verifyAccessToken, mais dit pourquoi un jeton est refusé (#128). */
export async function checkAccessToken(plain: string): Promise<AccessTokenCheck> {
  const hash = hashOauthToken(plain);
  const db = getDb();
  const row = await db
    .prepare(
      `SELECT user_id, scope, client_id, expires_at, revoked_at
       FROM oauth_access_tokens WHERE token_hash = ?`,
    )
    .get<{
      user_id: string;
      scope: string;
      client_id: string;
      expires_at: string;
      revoked_at: string | null;
    }>(hash);

  if (!row) return { ok: false, reason: 'unknown' };
  if (row.revoked_at) return { ok: false, reason: 'revoked' };
  if (new Date(row.expires_at).getTime() < Date.now()) return { ok: false, reason: 'expired' };

  // Fire-and-forget : on n'attend pas l'update pour ne pas ralentir la verif.
  void db
    .prepare(
      `UPDATE oauth_access_tokens SET last_used_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE token_hash = ?`,
    )
    .run(hash)
    .catch(() => {});

  return {
    ok: true,
    ctx: { user_id: row.user_id, scope: row.scope, client_id: row.client_id },
  };
}

/**
 * Révoque une connexion à partir d'un de ses access tokens : toute la
 * famille de refresh tokens et les access tokens émis avec. Sans refresh
 * token valide, le client ne peut plus se reconnecter seul.
 */
async function revokeFamilyOfAccessHash(tokenHash: string): Promise<void> {
  const db = getDb();
  const now = `strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`;
  await db
    .prepare(
      `UPDATE oauth_access_tokens SET revoked_at = ${now}
       WHERE revoked_at IS NULL AND token_hash IN (
         SELECT access_token_hash FROM oauth_refresh_tokens
         WHERE family_id IN (
           SELECT family_id FROM oauth_refresh_tokens WHERE access_token_hash = ?))`,
    )
    .run(tokenHash);
  await db
    .prepare(
      `UPDATE oauth_refresh_tokens SET revoked_at = ${now}
       WHERE revoked_at IS NULL AND family_id IN (
         SELECT family_id FROM oauth_refresh_tokens WHERE access_token_hash = ?)`,
    )
    .run(tokenHash);
}

export async function revokeAccessToken(plain: string): Promise<void> {
  const hash = hashOauthToken(plain);
  await revokeFamilyOfAccessHash(hash);
  await getDb()
    .prepare(
      `UPDATE oauth_access_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE token_hash = ? AND revoked_at IS NULL`,
    )
    .run(hash);
}

export interface UserAccessToken {
  token_hash: string;
  client_id: string;
  client_name: string;
  scope: string;
  created_at: string;
  last_used_at: string | null;
  expires_at: string;
}

export async function listActiveTokensForUser(userId: string): Promise<UserAccessToken[]> {
  const rows = await getDb()
    .prepare(
      `SELECT t.token_hash, t.client_id, c.client_name, t.scope,
              t.created_at, t.last_used_at, t.expires_at
       FROM oauth_access_tokens t
       JOIN oauth_clients c ON c.client_id = t.client_id
       WHERE t.user_id = ?
         AND t.revoked_at IS NULL
         AND (t.expires_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
              OR EXISTS (
                SELECT 1 FROM oauth_refresh_tokens r
                WHERE r.access_token_hash = t.token_hash
                  AND r.used_at IS NULL AND r.revoked_at IS NULL
                  AND r.expires_at > strftime('%Y-%m-%dT%H:%M:%SZ', 'now')))
       ORDER BY t.created_at DESC`,
    )
    .all<UserAccessToken>(userId);
  return rows;
}

export async function revokeTokenByHash(userId: string, tokenHash: string): Promise<void> {
  const owned = await getDb()
    .prepare(`SELECT 1 AS ok FROM oauth_access_tokens WHERE token_hash = ? AND user_id = ?`)
    .get<{ ok: number }>(tokenHash, userId);
  if (owned) await revokeFamilyOfAccessHash(tokenHash);
  await getDb()
    .prepare(
      `UPDATE oauth_access_tokens SET revoked_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE token_hash = ? AND user_id = ? AND revoked_at IS NULL`,
    )
    .run(tokenHash, userId);
}
