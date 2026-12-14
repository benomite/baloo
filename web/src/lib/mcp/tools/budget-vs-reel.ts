import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { lastSuccessfulSyncAt } from '../paging';
import { currentExercice } from '@/lib/services/overview';
import { getBudgetVsReel } from '@/lib/services/budget-vs-reel';
import { exerciceValide } from './overview';

export function registerBudgetVsReelTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'budget_vs_reel',
    "Compare le budget prévu et le réel d'UN exercice (sept → août), pour le groupe puis pour chaque unité : dépenses et recettes prévues (lignes du budget de la saison), dépenses et recettes réelles (écritures de l'exercice, hors catégories hors résultat comme dépôt d'espèces et flux entre structures, hors brouillons fusionnés), et l'écart réel − prévu en centimes et en % du prévu (`null` si prévu = 0). Réponse JSON non paginée : `exercice`, `budget` (id, statut, vote_le ; `null` s'il n'y a pas de budget pour la saison — le prévu est alors à 0, ce n'est pas une erreur), `groupe` (total de tout), `groupe_non_affecte` (lignes de budget et écritures SANS unité, jamais perdues), `unites` (toutes les unités du groupe, même sans budget ni écriture), `source: 'comptaweb_copy'` et `last_sync_at`. Lit la base Baloo : les écritures miroir sont la copie Comptaweb du dernier sync_run (`last_sync_at`, null = jamais synchronisé) ; n'appelle PAS Comptaweb ; lecture seule. Exercice courant par défaut ; erreur si `exercice` n'est pas de la forme YYYY-YYYY avec des années consécutives.",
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
      const [res, lastSyncAt] = await Promise.all([
        getBudgetVsReel({ groupId: ctx.groupId }, { exercice }),
        lastSuccessfulSyncAt(ctx.groupId),
      ]);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ ...res, source: 'comptaweb_copy', last_sync_at: lastSyncAt }, null, 2),
          },
        ],
      };
    },
  );
}
