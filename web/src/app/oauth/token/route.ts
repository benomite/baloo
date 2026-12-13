import { ensureBusinessSchema } from '@/lib/db/business-schema';
import { consumeAuthorizationCode, AuthorizationCodeError } from '@/lib/services/oauth-codes';
import {
  issueTokenPair,
  rotateRefreshToken,
  RefreshTokenError,
  type IssuedTokenPair,
} from '@/lib/services/oauth-refresh-tokens';
import { logError } from '@/lib/log';

export async function POST(request: Request) {
  await ensureBusinessSchema();

  const text_raw = await request.text();
  const form_log: Record<string, string | null> = {};
  try {
    const parsed_form = new URLSearchParams(text_raw);
    for (const [k, v] of parsed_form.entries()) {
      if (k === 'code' || k === 'code_verifier' || k === 'refresh_token') {
        form_log[k] = v.slice(0, 8) + '...(len=' + v.length + ')';
      } else {
        form_log[k] = v;
      }
    }
  } catch {
    // ignore
  }
  logError('oauth/token', 'token exchange request', null, {
    content_type: request.headers.get('content-type'),
    form: form_log,
    user_agent: request.headers.get('user-agent')?.slice(0, 80),
  });

  let form: URLSearchParams;
  try {
    form = new URLSearchParams(text_raw);
  } catch {
    return errorResponse('invalid_request', 'Body invalide.', 400);
  }

  const grant_type = form.get('grant_type');
  const code = form.get('code');
  const redirect_uri = form.get('redirect_uri');
  const client_id = form.get('client_id');
  const code_verifier = form.get('code_verifier');

  if (grant_type === 'refresh_token') {
    const refresh_token = form.get('refresh_token');
    if (!refresh_token || !client_id) {
      return errorResponse('invalid_request', 'Paramètres manquants.', 400);
    }
    try {
      const rotated = await rotateRefreshToken({ refresh_token, client_id });
      return tokenResponse(rotated, rotated.scope);
    } catch (err) {
      if (err instanceof RefreshTokenError) {
        logError('oauth/token', 'refresh token rejected', err, {
          client_id: client_id.slice(0, 12),
        });
        return errorResponse(err.reason, undefined, 400);
      }
      throw err;
    }
  }

  if (grant_type !== 'authorization_code') {
    return errorResponse(
      'unsupported_grant_type',
      'Seuls authorization_code et refresh_token sont supportés.',
      400,
    );
  }
  if (!code || !redirect_uri || !client_id || !code_verifier) {
    return errorResponse('invalid_request', 'Paramètres manquants.', 400);
  }

  try {
    const { user_id, scope } = await consumeAuthorizationCode({
      code,
      client_id,
      redirect_uri,
      code_verifier,
    });
    const pair = await issueTokenPair({ client_id, user_id, scope });
    return tokenResponse(pair, scope);
  } catch (err) {
    if (err instanceof AuthorizationCodeError) {
      logError('oauth/token', 'consumeAuthorizationCode rejected', err, {
        reason: err.reason,
        client_id: client_id?.slice(0, 12),
      });
      return errorResponse(err.reason, undefined, 400);
    }
    throw err;
  }
}

function tokenResponse(pair: IssuedTokenPair, scope: string): Response {
  const expiresIn = Math.floor((new Date(pair.access.expires_at).getTime() - Date.now()) / 1000);
  return Response.json(
    {
      access_token: pair.access.plain,
      token_type: 'Bearer',
      expires_in: expiresIn,
      refresh_token: pair.refresh_token,
      scope,
    },
    { headers: { 'Cache-Control': 'no-store' } },
  );
}

function errorResponse(error: string, description: string | undefined, status: number): Response {
  return Response.json(
    description ? { error, error_description: description } : { error },
    { status },
  );
}
