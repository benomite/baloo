import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { ensureBusinessSchema } from '@/lib/db/business-schema';
import { checkOauthAccessToken } from '@/lib/mcp/auth';
import { registerAllTools } from '@/lib/mcp/register-all';
import { issuerUrlFromRequest } from '@/lib/oauth/issuer';
import { clientMetaFromHeaders } from '@/lib/client-meta';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const REFUSAL_TEXT: Record<string, string> = {
  expired: 'Le jeton a expiré : rafraîchis-le (refresh_token) ou reconnecte le connecteur.',
  revoked: 'Le jeton a été révoqué : reconnecte le connecteur.',
  unknown: 'Jeton inconnu.',
  missing: 'Aucun jeton Bearer fourni.',
};

/** 401 : `reason` dit pourquoi (RFC 6750). Sans jeton, pas d'`error` (RFC 6750 §3.1). */
function unauthorized(request: Request, reason: string): Response {
  const issuer = issuerUrlFromRequest(request);
  const meta = `resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
  const challenge =
    reason === 'missing'
      ? `Bearer ${meta}`
      : `Bearer error="invalid_token", error_description="${reason}", ${meta}`;
  return new Response(
    JSON.stringify({
      error: reason === 'missing' ? 'unauthorized' : 'invalid_token',
      error_description: REFUSAL_TEXT[reason] ?? reason,
      reason,
    }),
    {
      status: 401,
      headers: { 'Content-Type': 'application/json', 'WWW-Authenticate': challenge },
    },
  );
}

function insufficientScope(request: Request): Response {
  const issuer = issuerUrlFromRequest(request);
  return new Response(
    JSON.stringify({
      error: 'insufficient_scope',
      error_description: 'Le jeton n’a pas le droit « treso » requis.',
    }),
    {
      status: 403,
      headers: {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `Bearer error="insufficient_scope", scope="treso", resource_metadata="${issuer}/.well-known/oauth-protected-resource"`,
      },
    },
  );
}

async function handle(request: Request): Promise<Response> {
  await ensureBusinessSchema();

  const auth = request.headers.get('authorization');
  if (!auth?.toLowerCase().startsWith('bearer ')) return unauthorized(request, 'missing');

  const check = await checkOauthAccessToken(auth.slice(7).trim());
  if (!check.ok) return unauthorized(request, check.reason);
  const ctx = check.ctx;
  if (ctx.scope !== 'treso') return insufficientScope(request);

  const server = new McpServer({ name: 'baloo', version: '1.0.0' });
  registerAllTools(server, { ...ctx, clientMeta: clientMetaFromHeaders(request.headers) });

  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}

export async function POST(request: Request) {
  return handle(request);
}

export async function GET(request: Request) {
  return handle(request);
}

export async function DELETE(request: Request) {
  return handle(request);
}
