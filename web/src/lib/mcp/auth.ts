import { getDb } from '../db';
import { checkAccessToken, type AccessTokenRefusal } from '../services/oauth-access-tokens';
import { loadUserUniteIds } from '../auth/user-unites';
import type { ClientMeta } from '../client-meta';

export interface McpContext {
  userId: string;
  groupId: string;
  role: string;
  scopeUniteIds: string[];
  scope: string;
  clientId: string;
  /** IP + user agent de la requête MCP : preuves des signatures (ADR-023). */
  clientMeta?: ClientMeta;
}

export type OauthAccessCheck =
  | { ok: true; ctx: McpContext }
  | { ok: false; reason: AccessTokenRefusal };

/** Vérifie un access token et dit pourquoi il est refusé (#128). */
export async function checkOauthAccessToken(rawToken: string): Promise<OauthAccessCheck> {
  const res = await checkAccessToken(rawToken);
  if (!res.ok) return res;
  const tokenCtx = res.ctx;

  const db = getDb();
  const row = await db
    .prepare(
      `SELECT group_id, role
       FROM users WHERE id = ?`,
    )
    .get<{ group_id: string; role: string }>(tokenCtx.user_id);

  // Utilisateur disparu : le jeton ne correspond plus à rien.
  if (!row) return { ok: false, reason: 'unknown' };

  return {
    ok: true,
    ctx: {
      userId: tokenCtx.user_id,
      groupId: row.group_id,
      role: row.role,
      scopeUniteIds: await loadUserUniteIds(db, tokenCtx.user_id),
      scope: tokenCtx.scope,
      clientId: tokenCtx.client_id,
    },
  };
}

export async function verifyOauthAccessToken(rawToken: string): Promise<McpContext | null> {
  const res = await checkOauthAccessToken(rawToken);
  return res.ok ? res.ctx : null;
}
