import { getDb } from '../db';
import { generateRefreshToken, hashOauthToken } from '../oauth/tokens';
import { issueAccessToken, type IssuedAccessToken } from './oauth-access-tokens';

// Refresh tokens rotatifs (#128). Chaque échange consomme le jeton et en
// émet un nouveau, avec un nouvel access token (l'ancien est révoqué : une
// connexion = un access token actif). Rejouer un jeton déjà consommé est
// le signe d'un vol : toute la famille est révoquée.

const REFRESH_TOKEN_TTL_DAYS = 90;
const NOW = `strftime('%Y-%m-%dT%H:%M:%SZ', 'now')`;

export class RefreshTokenError extends Error {
  constructor(public reason: 'invalid_grant') {
    super(`OAuth refresh rejected: ${reason}`);
  }
}

export interface IssuedTokenPair {
  access: IssuedAccessToken;
  refresh_token: string;
}

async function insertRefresh(opts: {
  family_id: string | null; // null = nouvelle famille (porte son propre hash)
  client_id: string;
  user_id: string;
  scope: string;
  access_token_hash: string;
}): Promise<string> {
  const { plain, hash } = generateRefreshToken();
  const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 86400 * 1000).toISOString();
  await getDb()
    .prepare(
      `INSERT INTO oauth_refresh_tokens
       (token_hash, family_id, client_id, user_id, scope, access_token_hash, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      hash,
      opts.family_id ?? hash,
      opts.client_id,
      opts.user_id,
      opts.scope,
      opts.access_token_hash,
      expiresAt,
    );
  return plain;
}

/** Premier échange (authorization_code) : access token + refresh token d'une nouvelle famille. */
export async function issueTokenPair(opts: {
  client_id: string;
  user_id: string;
  scope: string;
}): Promise<IssuedTokenPair> {
  const access = await issueAccessToken(opts);
  const refresh_token = await insertRefresh({
    family_id: null,
    ...opts,
    access_token_hash: access.hash,
  });
  return { access, refresh_token };
}

export async function revokeRefreshFamily(familyId: string): Promise<void> {
  const db = getDb();
  await db
    .prepare(
      `UPDATE oauth_access_tokens SET revoked_at = ${NOW}
       WHERE revoked_at IS NULL AND token_hash IN (
         SELECT access_token_hash FROM oauth_refresh_tokens WHERE family_id = ?)`,
    )
    .run(familyId);
  await db
    .prepare(
      `UPDATE oauth_refresh_tokens SET revoked_at = ${NOW}
       WHERE family_id = ? AND revoked_at IS NULL`,
    )
    .run(familyId);
}

/** grant_type=refresh_token : rotation. Lève invalid_grant si rejeté. */
export async function rotateRefreshToken(opts: {
  refresh_token: string;
  client_id: string;
}): Promise<IssuedTokenPair & { scope: string }> {
  const db = getDb();
  const hash = hashOauthToken(opts.refresh_token);
  const row = await db
    .prepare(
      `SELECT family_id, client_id, user_id, scope, access_token_hash, expires_at,
              used_at, revoked_at
       FROM oauth_refresh_tokens WHERE token_hash = ?`,
    )
    .get<{
      family_id: string;
      client_id: string;
      user_id: string;
      scope: string;
      access_token_hash: string;
      expires_at: string;
      used_at: string | null;
      revoked_at: string | null;
    }>(hash);

  if (!row) throw new RefreshTokenError('invalid_grant');
  if (row.client_id !== opts.client_id) throw new RefreshTokenError('invalid_grant');
  if (row.revoked_at) throw new RefreshTokenError('invalid_grant');
  if (row.used_at) {
    // Rejeu d'un jeton déjà consommé : on coupe toute la connexion.
    await revokeRefreshFamily(row.family_id);
    throw new RefreshTokenError('invalid_grant');
  }
  if (new Date(row.expires_at).getTime() < Date.now()) throw new RefreshTokenError('invalid_grant');

  // Consommation atomique : un appel concurrent qui perd la course est rejeté.
  const res = await db
    .prepare(
      `UPDATE oauth_refresh_tokens SET used_at = ${NOW}
       WHERE token_hash = ? AND used_at IS NULL AND revoked_at IS NULL`,
    )
    .run(hash);
  if (res.changes === 0) throw new RefreshTokenError('invalid_grant');

  // L'ancien access token laisse la place au nouveau.
  await db
    .prepare(
      `UPDATE oauth_access_tokens SET revoked_at = ${NOW}
       WHERE token_hash = ? AND revoked_at IS NULL`,
    )
    .run(row.access_token_hash);

  const access = await issueAccessToken({
    client_id: row.client_id,
    user_id: row.user_id,
    scope: row.scope,
  });
  const refresh_token = await insertRefresh({
    family_id: row.family_id,
    client_id: row.client_id,
    user_id: row.user_id,
    scope: row.scope,
    access_token_hash: access.hash,
  });
  return { access, refresh_token, scope: row.scope };
}

/** /oauth/revoke avec un refresh token : coupe toute la connexion. */
export async function revokeByRefreshToken(plain: string): Promise<void> {
  const row = await getDb()
    .prepare(`SELECT family_id FROM oauth_refresh_tokens WHERE token_hash = ?`)
    .get<{ family_id: string }>(hashOauthToken(plain));
  if (row) await revokeRefreshFamily(row.family_id);
}
