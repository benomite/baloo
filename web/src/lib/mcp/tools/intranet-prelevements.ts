import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { prelevementsNational } from '@/lib/intranet/journal-structure';

// #113 — Journal structure de l'Intranet : prélèvements du national. Lecture
// à la demande, rien n'est écrit dans l'Intranet ni stocké dans Baloo.
export function registerIntranetPrelevementsTools(server: McpServer, _ctx?: McpContext) {
  server.tool(
    'intranet_prelevements_national',
    "Lit dans l'Intranet SGDF (Comptabilité > Journal structure) les prélèvements du national sur le compte du groupe (cotisations, compte 6586) et leurs annulations, sur une période. Retourne date, libellé, montant en centimes (annulation = crédit, négatif), référence Intranet, et le total. Lecture seule : n'écrit rien dans l'Intranet, ne stocke rien dans Baloo.",
    {
      date_debut: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Début de période (YYYY-MM-DD)'),
      date_fin: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fin de période (YYYY-MM-DD)'),
    },
    async ({ date_debut, date_fin }) => {
      try {
        const res = await prelevementsNational(date_debut, date_fin);
        return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }) }], isError: true };
      }
    },
  );
}
