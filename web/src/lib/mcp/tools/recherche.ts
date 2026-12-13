import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { recherche } from '@/lib/services/recherche';

export function registerRechercheTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'recherche',
    "Recherche par sous-chaîne (LIKE) dans 5 tables seulement : écritures (description, notes, id), remboursements (demandeur, nature, notes, id), abandons (donateur, nature, notes, id), mouvements de caisse (description, notes, id) et dépôts de chèques (notes, détail, id) ; `tables` restreint la recherche. Renvoie { query, total, resultats: { <table>: [lignes résumées : id, date, libellé, montant en centimes, statut selon la table] } }. `limit` (défaut 20, max 100) s'applique À CHAQUE table, les plus récents d'abord ; pas d'offset (affiner la requête pour la suite) et `total` compte les lignes renvoyées, pas toutes les correspondances. Base Baloo lue à cet appel, aucun appel Comptaweb ; lecture seule.",
    {
      query: z.string().min(1).describe('Terme de recherche'),
      tables: z
        .array(z.enum(['ecritures', 'remboursements', 'abandons', 'caisse', 'cheques']))
        .optional(),
      limit: z.number().int().min(1).max(100).default(20),
    },
    async (params) => {
      const results = await recherche({ groupId: ctx.groupId }, params);
      return { content: [{ type: 'text' as const, text: JSON.stringify(results, null, 2) }] };
    },
  );
}
