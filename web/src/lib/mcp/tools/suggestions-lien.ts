// Tools MCP pour arbitrer les suggestions de lien créées par `sync_run`
// (ticket #85, parité ADR-038). Même service que l'app (confirmLink /
// rejectLink) et mêmes rôles : lecture pour la compta, arbitrage réservé
// au trésorier / RG (comme `canLink` sur /ecritures).

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, paginate, listResult, lastSuccessfulSyncAt, docListe } from '../paging';
import { ADMIN_ROLES, COMPTA_ROLES } from '@/lib/auth/access';
import { listLinkSuggestions } from '@/lib/queries/sync-arbitrage';
import { confirmLink, rejectLink, type ArbitrageResult } from '@/lib/services/ecritures-arbitrage';

const REASON_MESSAGES: Record<NonNullable<ArbitrageResult['reason']>, string> = {
  not_found: 'Suggestion introuvable.',
  wrong_status: "Cette écriture n'est pas dans l'état attendu.",
  has_attachments: 'Une pièce est attachée.',
  not_pending: 'Cette suggestion a déjà été traitée.',
};

export function registerSuggestionsLienTools(server: McpServer, ctx: McpContext) {
  const text = (t: string, isError = false) => ({
    content: [{ type: 'text' as const, text: t }],
    ...(isError ? { isError: true } : {}),
  });

  server.tool(
    'list_suggestions_lien',
    `Liste les suggestions de lien « à confirmer » créées par sync_run : un brouillon Baloo qui correspond de façon AMBIGUË à une ligne Comptaweb (id de suggestion, brouillon, ligne CW). À arbitrer avec resolve_suggestion_lien. Réservé aux rôles compta (trésorier, RG, chef). ${docListe('comptaweb_copy')}`,
    { ...PAGING_SHAPE },
    async ({ limit, offset }) => {
      if (!(COMPTA_ROLES as readonly string[]).includes(ctx.role)) {
        return text('Accès refusé : réservé aux rôles compta (trésorier, RG, chef).', true);
      }
      const suggestions = await listLinkSuggestions(ctx.groupId);
      return listResult(
        paginate(suggestions, { limit, offset }, {
          source: 'comptaweb_copy',
          lastSyncAt: await lastSuccessfulSyncAt(ctx.groupId),
        }),
      );
    },
  );

  server.tool(
    'resolve_suggestion_lien',
    "Arbitre une suggestion de lien (cf. list_suggestions_lien). action='confirm' : le brouillon est relié à la ligne Comptaweb (passe en miroir, la suggestion est fermée, les autres suggestions du même brouillon sont rejetées). action='reject' : la suggestion est fermée, les deux écritures restent intactes (la ligne CW sera importée à part). Réservé au trésorier / RG. Écrit dans Baloo uniquement (la ligne CW utilisée est la copie locale, aucun appel Comptaweb). Renvoie { ok: true, suggestion_id, action } ; erreur (isError) avec le motif (suggestion déjà traitée, introuvable…).",
    {
      suggestion_id: z.string().describe('ID de la suggestion (ex: CWLINK-2026-001).'),
      action: z.enum(['confirm', 'reject']),
    },
    async ({ suggestion_id, action }) => {
      if (!(ADMIN_ROLES as readonly string[]).includes(ctx.role)) {
        return text('Accès refusé : seuls le trésorier et le RG arbitrent les suggestions de lien.', true);
      }
      const res =
        action === 'confirm'
          ? await confirmLink(ctx.groupId, suggestion_id)
          : await rejectLink(ctx.groupId, suggestion_id);
      if (!res.ok) {
        return text(res.reason ? REASON_MESSAGES[res.reason] : 'Action impossible.', true);
      }
      return text(JSON.stringify({ ok: true, suggestion_id, action }, null, 2));
    },
  );
}
