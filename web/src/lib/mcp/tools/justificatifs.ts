import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, FETCH_ALL, paginate, listResult, docListe } from '../paging';
import { listJustificatifs } from '@/lib/services/justificatifs';

// NB : `attach_justificatif` et `upload_justificatif_orphan` NE SONT PAS
// portés côté MCP HTTP (décisions actées dans le brief Task 2) :
// multipart filesystem-local impossible en MCP HTTP. L'upload reste
// UI-only via le drag-and-drop /api/depots/upload.
export function registerJustificatifTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'list_justificatifs',
    `Liste les justificatifs attachés à une entité (entity_type + entity_id, ex: 'ecriture', 'mouvement_caisse', 'remboursement', 'abandon') ou tous les justificatifs du groupe, les plus récents d'abord : id, entity_type, entity_id, nom et chemin du fichier, type MIME, taille, date d'ajout. Les justificatifs rendus obsolètes sont exclus. ${docListe()}`,
    {
      entity_type: z.string().optional(),
      entity_id: z.string().optional(),
      ...PAGING_SHAPE,
    },
    async ({ limit, offset, ...filters }) => {
      const rows = await listJustificatifs({ groupId: ctx.groupId }, { ...filters, limit: FETCH_ALL });
      return listResult(paginate(rows, { limit, offset }));
    },
  );
}
