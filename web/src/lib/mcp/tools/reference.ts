import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, paginate, listResult, lastSuccessfulSyncAt } from '../paging';
import {
  listCategories,
  listModesPaiement,
  listUnites,
  listActivites,
} from '@/lib/services/reference';

export function registerReferenceTools(server: McpServer, ctx: McpContext) {
  // Référentiels issus de Comptaweb : copie locale, donc on dit à quand elle date.
  const reply = async (rows: unknown[], paging: { limit?: number; offset?: number }) =>
    listResult(
      paginate(rows, paging, {
        source: 'comptaweb_copy',
        lastSyncAt: await lastSuccessfulSyncAt(ctx.groupId),
      }),
    );

  server.tool(
    'list_categories',
    'Liste les catégories de dépense/recette (référentiel SGDF national, partagé entre groupes).',
    { ...PAGING_SHAPE },
    async (params) => reply(await listCategories(), params),
  );

  server.tool(
    'list_unites',
    'Liste les unités du groupe (Farfadets, LJ, SG, PC, CO, etc.).',
    { ...PAGING_SHAPE },
    async (params) => reply(await listUnites({ groupId: ctx.groupId }), params),
  );

  server.tool(
    'list_modes_paiement',
    'Liste les modes de paiement (CB, virement, espèces, chèque, ...).',
    { ...PAGING_SHAPE },
    async (params) => reply(await listModesPaiement(), params),
  );

  server.tool(
    'list_activites',
    'Liste les activités (ventilation) du groupe.',
    { ...PAGING_SHAPE },
    async (params) => reply(await listActivites({ groupId: ctx.groupId }), params),
  );
}
