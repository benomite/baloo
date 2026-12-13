import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { invalidCombinationError, serviceError } from '../errors';
import {
  listInboxItems,
  findSuggestionsForEcriture,
  findSuggestionsForDepot,
  INBOX_PERIODS,
} from '@/lib/queries/inbox';
import { attachDepotToEcriture, detachDepotFromEcriture } from '@/lib/services/depots';
import { applyAutoLinks } from '@/lib/services/inbox-auto';

const PERIOD_ENUM = z.enum(INBOX_PERIODS);

export function registerInboxTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'inbox_list_orphan_ecritures',
    "Liste les écritures dépenses (et optionnellement recettes) sans justificatif attaché, sur une fenêtre de date_ecriture (period, défaut 90j). Renvoie { period, include_recettes, count, truncated, ecritures } : au plus 100 écritures, `truncated: true` si d'autres existent (restreindre `period`) ; PAS de limit / offset. Lu dans Baloo à cet appel (miroirs = dernier sync_run), aucun appel Comptaweb ; lecture seule.",
    {
      period: PERIOD_ENUM.optional().describe('Fenêtre de date_ecriture (défaut: 90j)'),
      recettes: z.boolean().optional().describe('Inclure aussi les recettes orphelines (défaut: false)'),
    },
    async (params) => {
      const data = await listInboxItems({
        period: params.period ?? '90j',
        includeRecettes: !!params.recettes,
        groupId: ctx.groupId,
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                period: params.period ?? '90j',
                include_recettes: !!params.recettes,
                count: data.ecrituresOrphelines.length,
                truncated: data.ecrituresTruncated > 0,
                ecritures: data.ecrituresOrphelines,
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
    'inbox_list_orphan_justifs',
    'Liste les dépôts de justificatifs en attente (statut a_traiter), sans limite de période. Renvoie { count, depots } (id, titre, montant, date estimée, fichiers…) ; PAS de limit / offset. Lu dans Baloo à cet appel, aucun appel Comptaweb ; lecture seule.',
    {},
    async () => {
      const data = await listInboxItems({
        period: 'tout',
        includeRecettes: true,
        groupId: ctx.groupId,
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              { count: data.justifsOrphelins.length, depots: data.justifsOrphelins },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

  server.tool(
    'inbox_suggest_matches',
    "Suggestions lenient (montant ±2%, date ±3j) pour une écriture ou un dépôt orphelin. Fournir EXACTEMENT un des deux paramètres. Renvoie { ecriture_id, matches } (dépôts candidats) ou { depot_id, matches } (écritures candidates). Lecture seule dans Baloo, aucun appel Comptaweb ; ne lie rien (cf. inbox_link).",
    {
      ecriture_id: z.string().optional(),
      depot_id: z.string().optional(),
    },
    async (params) => {
      if (!!params.ecriture_id === !!params.depot_id) {
        return invalidCombinationError(
          ['ecriture_id', 'depot_id'],
          'fournir exactement un des deux (ecriture_id pour chercher un dépôt, depot_id pour chercher une écriture)',
        );
      }
      if (params.ecriture_id) {
        const matches = await findSuggestionsForEcriture({ groupId: ctx.groupId }, params.ecriture_id);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ ecriture_id: params.ecriture_id, matches }, null, 2),
            },
          ],
        };
      }
      const matches = await findSuggestionsForDepot({ groupId: ctx.groupId }, params.depot_id!);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify({ depot_id: params.depot_id, matches }, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'inbox_link',
    "Lie une écriture et un dépôt orphelin (équivalent du bouton Lier dans /inbox) : le dépôt passe « rattaché » et ses fichiers deviennent les justificatifs de l'écriture. Écrit dans Baloo et envoie un email au déposeur pour le prévenir du rattachement, sauf s'il est lui-même l'auteur de l'action (best-effort : un échec d'envoi est loggé) ; aucun appel Comptaweb. Renvoie { ok: true, depot } ; erreur (isError) si le rattachement est refusé.",
    {
      ecriture_id: z.string(),
      depot_id: z.string(),
    },
    async (params) => {
      try {
        const depot = await attachDepotToEcriture(
          { groupId: ctx.groupId, userId: ctx.userId },
          params.depot_id,
          params.ecriture_id,
        );
        return {
          content: [
            { type: 'text' as const, text: JSON.stringify({ ok: true, depot }, null, 2) },
          ],
        };
      } catch (err) {
        return serviceError(
          err,
          'Vérifie ecriture_id (inbox_list_orphan_ecritures) et depot_id (inbox_list_orphan_justifs).',
        );
      }
    },
  );

  server.tool(
    'inbox_unlink',
    "Défait le rattachement d'un dépôt de justif : il retourne « à traiter » et son écriture est libérée (ses fichiers repartent avec lui). À utiliser quand un dépôt a été rattaché à la mauvaise écriture, ou quand une écriture supprimée dans Comptaweb refuse d'être nettoyée parce qu'un dépôt y pend encore. Les copies partagées vers d'autres écritures ne sont pas touchées. Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie { ok: true, depot, previous_ecriture_id } ; erreur (isError) si le dépôt n'est pas rattaché.",
    {
      depot_id: z.string(),
    },
    async (params) => {
      try {
        const { depot, previous_ecriture_id } = await detachDepotFromEcriture(
          { groupId: ctx.groupId },
          params.depot_id,
        );
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify({ ok: true, depot, previous_ecriture_id }, null, 2),
            },
          ],
        };
      } catch (err) {
        return serviceError(
          err,
          "Vérifie depot_id : seul un dépôt déjà rattaché à une écriture peut être détaché (list_depots).",
        );
      }
    },
  );

  server.tool(
    'inbox_auto_match',
    'Déclenche le matching auto strict (montant exact, date ±1j, unicité symétrique). Idempotent. rejected_ambiguous liste les dépôts et écritures non liés car plusieurs candidats matchent, avec leurs candidats. Écrit dans Baloo (crée les liens écriture ↔ dépôt trouvés) et envoie un email au déposeur pour chaque lien créé (best-effort : un échec d’envoi est loggé) ; aucun appel Comptaweb. Renvoie { linked: paires créées, rejected_ambiguous: [{ depot_id | ecriture_id, candidate_*_ids }] }.',
    {},
    async () => {
      const result = await applyAutoLinks(ctx.groupId);
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                linked: result.pairs,
                rejected_ambiguous: result.ambiguous.map((a) => ({
                  [a.kind === 'depot' ? 'depot_id' : 'ecriture_id']: a.id,
                  [a.kind === 'depot' ? 'candidate_ecriture_ids' : 'candidate_depot_ids']: a.candidates,
                })),
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
