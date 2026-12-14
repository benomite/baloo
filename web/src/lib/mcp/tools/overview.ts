import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { getOverview, currentExercice } from '@/lib/services/overview';

const EXERCICE_RE = /^(\d{4})-(\d{4})$/;

export function exerciceValide(s: string): boolean {
  const m = s.match(EXERCICE_RE);
  return !!m && Number(m[2]) === Number(m[1]) + 1;
}

export function registerOverviewTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'vue_ensemble',
    "Vue d'ensemble de la trésorerie d'UN exercice (sept → août) : totaux dépenses / recettes / solde, ventilation par unité et par catégorie, remboursements en attente, alertes, dernier import. Ne détaille pas le solde de chaque compte bancaire. Exercice courant par défaut ; la réponse indique l'exercice couvert (`exercice`). JSON non paginé, calculé à cet appel sur la base Baloo : les écritures miroir sont celles du dernier sync_run (la date du dernier import figure dans la réponse) ; aucun appel Comptaweb ; lecture seule. Erreur si `exercice` n'est pas de la forme YYYY-YYYY avec des années consécutives.",
    {
      exercice: z
        .string()
        .optional()
        .describe("Exercice 'YYYY-YYYY' (ex. '2025-2026'). Défaut : exercice courant."),
    },
    async (params) => {
      const exercice = params?.exercice ?? currentExercice();
      if (!exerciceValide(exercice)) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Exercice invalide : "${exercice}". Format attendu : 'YYYY-YYYY' avec des années consécutives (ex. '2025-2026').`,
            },
          ],
        };
      }
      const overview = await getOverview({ groupId: ctx.groupId }, { exercice });
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify({ exercice, ...overview }, null, 2) },
        ],
      };
    },
  );
}
