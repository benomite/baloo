import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { notFoundError } from '../errors';
import { PAGING_SHAPE, paginate, listResult, docListe } from '../paging';
import { listCartes, createCarte, updateCarte } from '@/lib/services/cartes';

export function registerCarteTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'list_cartes',
    `Liste les cartes (CB classique + procurement) du groupe : id, type, porteur, comptaweb_id, code_externe, statut. Utilisé pour les formulaires Baloo et pour l'inférence depuis l'intitulé bancaire. Sans filtre statut, seules les cartes 'active' sont listées ('ancienne' pour les autres). ${docListe()}`,
    { statut: z.enum(['active', 'ancienne']).optional(), ...PAGING_SHAPE },
    async ({ statut, limit, offset }) => {
      const rows = await listCartes({ groupId: ctx.groupId }, { statut });
      return listResult(paginate(rows, { limit, offset }));
    },
  );

  server.tool(
    'create_carte',
    "Ajoute une carte (CB ou procurement) ; écriture dans Baloo uniquement (comptaweb_id est seulement mémorisé, aucun appel Comptaweb). Le code_externe est facultatif et sert à l'inférence auto depuis l'intitulé bancaire (ex: 'P168XLW4O' pour une carte procurement). Renvoie un texte de confirmation (id, type, porteur).",
    {
      type: z.enum(['cb', 'procurement']),
      porteur: z.string().min(1),
      comptaweb_id: z.number().optional().describe('ID Comptaweb de la carte (visible via cw_referentiels_creer_ecriture)'),
      code_externe: z.string().optional().describe("Code figurant dans l'intitulé bancaire (procurement seulement en général)"),
    },
    async (args) => {
      const created = await createCarte(
        { groupId: ctx.groupId },
        {
          type: args.type,
          porteur: args.porteur,
          comptaweb_id: args.comptaweb_id ?? null,
          code_externe: args.code_externe ?? null,
        },
      );
      return { content: [{ type: 'text' as const, text: `Carte ${created.id} créée (${created.type}, ${created.porteur}).` }] };
    },
  );

  server.tool(
    'update_carte',
    "Met à jour une carte (statut, code_externe, comptaweb_id, porteur) ; écriture dans Baloo uniquement, aucun appel Comptaweb. Seuls les champs fournis changent (null = effacer). Renvoie un texte de confirmation ; erreur si l'id est inconnu (cf. list_cartes).",
    {
      id: z.string(),
      porteur: z.string().optional(),
      comptaweb_id: z.number().nullable().optional(),
      code_externe: z.string().nullable().optional(),
      statut: z.enum(['active', 'ancienne']).optional(),
    },
    async ({ id, ...patch }) => {
      const updated = await updateCarte({ groupId: ctx.groupId }, id, patch);
      if (!updated) {
        return notFoundError('Carte', id, 'list_cartes');
      }
      return { content: [{ type: 'text' as const, text: `Carte ${updated.id} mise à jour.` }] };
    },
  );
}
