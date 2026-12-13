import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { checkIntranetSession } from '@/lib/intranet/client';

// #112 — Intranet SGDF, lecture seule. Ce tool ne lit aucune donnée métier :
// il ouvre la session et dit si elle fonctionne.
export function registerIntranetTools(server: McpServer, _ctx?: McpContext) {
  server.tool(
    'intranet_connexion',
    "Se connecte à l'Intranet SGDF (même compte que Comptaweb) et dit si la session fonctionne (groupe, utilisateur). Lecture seule : ne lit aucune donnée métier et n'écrit rien, ni dans l'Intranet ni dans la base. La session est réutilisée jusqu'à expiration.",
    {},
    async () => {
      try {
        const id = await checkIntranetSession();
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ connecte: true, ...id }, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ connecte: false, erreur: message }, null, 2) }],
          isError: true,
        };
      }
    },
  );
}
