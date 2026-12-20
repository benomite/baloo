import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { getDb } from '@/lib/db';
import { ensureDepotsSchema } from '@/lib/services/depots';
import {
  getQueFaire,
  QUE_FAIRE_CATEGORIES,
  QUE_FAIRE_DEFAULT_LIMIT,
} from '@/lib/services/que-faire';

// Jour courant à Paris (YYYY-MM-DD) : une tâche due « aujourd'hui » ne doit
// pas passer en retard à 23 h UTC.
function todayParis(): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Paris' }).format(new Date());
}

export function registerQueFaireTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'que_faire',
    "Répond à « que dois-je faire maintenant ? » en un appel : tâches en retard et échéances proches, écritures divergentes et sync Comptaweb à relancer, écritures miroir dont une ventilation n'a pas de nature, d'activité ou d'unité (alerte bloquante de clôture dans Comptaweb : `lien` donne la page de l'écriture à corriger ; prélèvement de cotisations du national → imputation proposée Cotisations SGDF / Fonctionnement / Groupe), remboursements et abandons en attente, dépôts de justificatifs à rattacher, brouillons à compléter (titre, catégorie, unité, justificatif), écritures sans justificatif. Classé par urgence ; renvoie les compteurs par catégorie et les premiers items, chacun avec ce qui est attendu et le tool qui le règle. Pour la suite : `offset` (limit : défaut " + QUE_FAIRE_DEFAULT_LIMIT + ", max 100), ou `categorie` pour une seule catégorie ; Renvoie { date, resume, total, compteurs, items, suite } (`suite` dit comment voir la suite) ; ce n'est PAS l'enveloppe { items, has_more } des list_*. Calculé à cet appel sur la base Baloo (l'état de la sync vient du dernier sync_run) ; n'appelle pas Comptaweb et n'écrit rien ; lecture seule.",
    {
      categorie: z
        .enum(QUE_FAIRE_CATEGORIES)
        .optional()
        .describe('Ne renvoyer que les items de cette catégorie (les compteurs restent globaux).'),
      limit: z
        .number()
        .int()
        .min(1)
        .max(100)
        .optional()
        .describe(`Nombre d'items renvoyés (défaut ${QUE_FAIRE_DEFAULT_LIMIT}).`),
      offset: z.number().int().min(0).optional().describe('Décalage, pour voir les items suivants.'),
    },
    async (params) => {
      await ensureDepotsSchema();
      const result = await getQueFaire(getDb(), ctx.groupId, {
        today: todayParis(),
        categorie: params.categorie,
        limit: params.limit,
        offset: params.offset,
      });
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    },
  );
}
