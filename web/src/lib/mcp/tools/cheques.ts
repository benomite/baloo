import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, FETCH_ALL, paginate, listResult, docListe } from '../paging';
import { listDepotsCheques, createDepotCheques } from '@/lib/services/cheques';
import { formatAmount, parseAmount } from '@/lib/format';

export function registerChequesTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'list_depots_cheques',
    `Liste les dépôts de chèques (banque et ANCV) : date, type_depot, confirmation_status, nombre de chèques, total (amount_cents + \`total\` formaté), detail_cheques (liste émetteur / montant / numéro), notes. Filtres type_depot et confirmation_status. ${docListe()}`,
    {
      type_depot: z.enum(['banque', 'ancv']).optional(),
      confirmation_status: z.enum(['en_attente', 'confirme']).optional(),
      ...PAGING_SHAPE,
    },
    async ({ limit, offset, ...filters }) => {
      const rows = await listDepotsCheques({ groupId: ctx.groupId }, { ...filters, limit: FETCH_ALL });
      const items = rows.map((r) => ({
        ...r,
        total: formatAmount(r.total_amount_cents),
        detail_cheques: r.detail_cheques ? JSON.parse(r.detail_cheques) : null,
      }));
      return listResult(paginate(items, { limit, offset }));
    },
  );

  server.tool(
    'create_depot_cheques',
    "Enregistre un dépôt de chèques (banque ou ANCV) dans Baloo (aucun appel Comptaweb, aucune écriture bancaire créée). Renvoie le dépôt créé en JSON (id, total en centimes et `total` formaté, detail_cheques).",
    {
      date_depot: z.string().describe('Date du dépôt (YYYY-MM-DD)'),
      type_depot: z.enum(['banque', 'ancv']).describe('Type : banque ou ANCV'),
      cheques: z
        .array(
          z.object({
            emetteur: z.string().describe("Nom de l'émetteur"),
            montant: z.string().describe('Montant du chèque (ex: "50,00")'),
            numero: z.string().optional().describe('Numéro du chèque'),
          }),
        )
        .describe('Liste des chèques déposés'),
      notes: z.string().optional(),
    },
    async (params) => {
      const created = await createDepotCheques(
        { groupId: ctx.groupId },
        {
          date_depot: params.date_depot,
          type_depot: params.type_depot,
          cheques: params.cheques.map((c) => ({
            emetteur: c.emetteur,
            amount_cents: parseAmount(c.montant),
            numero: c.numero ?? null,
          })),
          notes: params.notes ?? null,
        },
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              { ...created, total: formatAmount(created.total_amount_cents) },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
