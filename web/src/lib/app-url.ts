// URL publique de l'app, pour les liens dans les emails.
//
// Ordre : AUTH_URL / NEXTAUTH_URL, puis le host de la requête en cours
// (s'il y en a une), puis le site de production. Jamais localhost : un
// lien localhost dans un email est cassé pour son destinataire (cas du
// MCP, où il n'y a pas de contexte de requête Next).

export const PRODUCTION_APP_URL = 'https://baloo.benomite.com';

function isLocal(url: string): boolean {
  try {
    const h = new URL(url).hostname;
    return h === 'localhost' || h === '::1' || h === '[::1]' || h.startsWith('127.') || h === '0.0.0.0';
  } catch {
    return true;
  }
}

export async function resolveAppUrl(): Promise<string> {
  const explicit = process.env.AUTH_URL || process.env.NEXTAUTH_URL;
  if (explicit && !isLocal(explicit)) return explicit;
  try {
    const { headers } = await import('next/headers');
    const h = await headers();
    const host = h.get('x-forwarded-host') || h.get('host');
    const proto = h.get('x-forwarded-proto') || 'https';
    if (host) {
      const candidate = `${proto}://${host}`;
      if (!isLocal(candidate)) return candidate;
    }
  } catch {
    // Hors contexte de requête (MCP, scripts) : on retombe sur la prod.
  }
  return PRODUCTION_APP_URL;
}
