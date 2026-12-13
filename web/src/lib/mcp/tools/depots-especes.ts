import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, FETCH_ALL, paginate, listResult, docListe } from '../paging';
import {
  listDepotsEspeces,
  attachDepotEspecesToEcriture,
} from '@/lib/services/depots-especes';
import { createDepotEspecesAvecMouvement } from '@/lib/services/caisse';
import { formatAmount, parseAmount } from '@/lib/format';

export function registerDepotsEspecesTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'list_depots_especes',
    `Liste les dépôts d'espèces (caisse → banque) : date, total (amount_cents + \`total\` formaté), ecriture_id de l'écriture banque liée et \`rapproche\` (true si liée), notes. pending_only=true : seulement les dépôts non rapprochés. ${docListe()}`,
    {
      pending_only: z.boolean().optional().describe('Si true, ne retourne que les dépôts non rapprochés'),
      ...PAGING_SHAPE,
    },
    async ({ limit, offset, ...filters }) => {
      const rows = await listDepotsEspeces({ groupId: ctx.groupId }, { ...filters, limit: FETCH_ALL });
      const items = rows.map((r) => ({
        ...r,
        total: formatAmount(r.total_amount_cents),
        rapproche: r.ecriture_id != null,
      }));
      return listResult(paginate(items, { limit, offset }));
    },
  );

  server.tool(
    'create_depot_especes',
    "Enregistre un dépôt d'espèces de la caisse vers le compte banque (crée le dépôt et le mouvement caisse négatif lié) dans Baloo ; aucun appel Comptaweb. Renvoie { depot, mouvement } (montants formatés).",
    {
      date_depot: z.string().describe('Date du dépôt (YYYY-MM-DD)'),
      montant: z.string().describe('Montant total déposé (ex: "250,00")'),
      description: z.string().optional().describe('Libellé du mouvement caisse (défaut : "Dépôt en banque <date>")'),
      detail_billets: z.string().optional().describe('Détail libre des billets/pièces déposés'),
      notes: z.string().optional(),
      ecriture_id: z
        .string()
        .optional()
        .describe("ID de l'écriture banque (brouillon « Transfert interne — dépôt d'espèces ») : le dépôt naît rapproché d'elle"),
    },
    async (params) => {
      const result = await createDepotEspecesAvecMouvement(
        { groupId: ctx.groupId },
        {
          date_depot: params.date_depot,
          total_amount_cents: parseAmount(params.montant),
          description: params.description ?? null,
          detail_billets: params.detail_billets ?? null,
          notes: params.notes ?? null,
          ecriture_id: params.ecriture_id ?? null,
        },
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                depot: {
                  ...result.depot,
                  total: formatAmount(result.depot.total_amount_cents),
                },
                mouvement: {
                  ...result.mouvement,
                  montant: formatAmount(result.mouvement.amount_cents),
                },
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'rapprocher_depot_especes',
    "Lie un dépôt d'espèces à l'écriture banque correspondante (versement espèces sur compte courant). Marque les mouvements caisse liés comme 'rapproche'. Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie le dépôt mis à jour en JSON (avec `total`).",
    {
      depot_id: z.string().describe('ID du dépôt espèces (DES-XXX)'),
      ecriture_id: z
        .string()
        .describe("ID de l'écriture banque (recette, ou brouillon « Transfert interne — dépôt d'espèces »)"),
    },
    async (params) => {
      const updated = await attachDepotEspecesToEcriture(
        { groupId: ctx.groupId },
        params.depot_id,
        params.ecriture_id,
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              { ...updated, total: formatAmount(updated.total_amount_cents) },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
