import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { forbiddenError } from '../errors';
import { computeClotureReport, previousMonth } from '@/lib/services/cloture';

// Parité MCP ↔ app (ADR-038) pour la page /cloture : même service
// (`computeClotureReport`), donc mêmes contrôles et mêmes chiffres. Lecture
// seule : la clôture effective se fait dans Comptaweb.

export function registerClotureTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'cloture_mois',
    "Contrôle de clôture mensuelle (page /cloture) : écritures sans justificatif, justificatifs orphelins, remboursements non terminés, abandons non envoyés au national, pour un mois donné. `cloturable` = true quand plus rien ne bloque côté Baloo. Réservé aux trésoriers / RG. Renvoie le rapport JSON (une section par contrôle, avec ses éléments bloquants, `totalBlocked`, `cloturable`), non paginé, calculé à cet appel sur la base Baloo ; aucun appel Comptaweb (la clôture effective se fait dans Comptaweb) ; lecture seule.",
    {
      mois: z
        .string()
        .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
        .optional()
        .describe('Mois au format YYYY-MM. Par défaut : le mois précédent, comme la page.'),
    },
    async ({ mois }) => {
      // Comme `requireAdmin` sur la page /cloture.
      if (ctx.role !== 'tresorier' && ctx.role !== 'RG') {
        return forbiddenError('le contrôle de clôture', 'aux trésoriers / RG');
      }
      const def = previousMonth();
      const [y, m] = mois ? mois.split('-').map(Number) : [def.year, def.month];
      const report = await computeClotureReport(ctx.groupId, y, m);
      const out = { ...report, cloturable: report.totalBlocked === 0 };
      return { content: [{ type: 'text' as const, text: JSON.stringify(out, null, 2) }] };
    },
  );
}
