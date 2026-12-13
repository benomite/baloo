// IP + user agent de l'appelant, preuves d'une signature (ADR-023).
// Une seule règle pour l'app (headers Next) et le MCP (requête HTTP) :
// Vercel pose `x-forwarded-for` ; en local on tombe sur `x-real-ip` ou rien.

export interface ClientMeta {
  ip: string | null;
  userAgent: string | null;
}

export function clientMetaFromHeaders(h: Pick<Headers, 'get'>): ClientMeta {
  const ip = h.get('x-forwarded-for')?.split(',')[0]?.trim() || h.get('x-real-ip') || null;
  const userAgent = h.get('user-agent') || null;
  return { ip, userAgent };
}
