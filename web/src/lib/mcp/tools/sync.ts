// Tools MCP pour piloter la sync incrémentale Comptaweb (Phase 2 Task 5).
//
// Deux tools exposés :
//   - sync_run({force?})  → lance un cycle de sync (bloquant côté MCP)
//   - sync_status()       → renvoie l'état courant (last_run, stale, etc.)
//
// Helper `withSyncFresh` exporté pour wrapper d'autres tools comptables
// sensibles (list_ecritures, vue_ensemble, cw_list_rapprochement_bancaire)
// : ils s'assurent qu'on a une sync fraîche avant de répondre.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { getDb } from '@/lib/db';
import {
  runSyncCycle,
  getSyncStatus,
  ensureSyncFresh,
  type SyncTrigger,
} from '@/lib/services/sync-cycle';

export function registerSyncTools(server: McpServer, ctx: McpContext) {
  server.registerTool(
    'sync_run',
    {
      description: "Lance un cycle de réconciliation avec Comptaweb (source de vérité) pour le groupe courant : aligne les écritures mirror sur CW (CW écrase les champs comptables), promeut les drafts/pending_sync matchés, passe en 'supprimee_cw' les écritures disparues de CW (dans la plage couverte), importe les écritures CW absentes, et crée des suggestions de lien pour les matches ambigus. Respecte le throttle 15 min sauf force=true ; le verrou de concurrence (60s) n'est jamais bypassé. Un cycle est BORNÉ dans le temps : si la réponse contient remaining > 0, du travail reste à traiter (drainage incomplet) — rappeler sync_run (avec force=true pour bypasser le throttle) jusqu'à obtenir remaining === 0. APPELLE Comptaweb en direct (login + lecture des écritures et des pages détail, plusieurs secondes) et ÉCRIT dans Baloo (écritures, suggestions de lien, caisse) ; n'écrit rien dans Comptaweb. Renvoie le compte rendu JSON du cycle : sync_run_id, status, compteurs (promoted_to_mirror, new_drafts, updated_drafts, divergent_detected, updated_mirror, supprimee_cw_detected, imported_from_cw, link_suggestions_created, detail_fetches), remaining, exercices, caisse, duration_ms ; si le cycle est sauté, skipped_reason dit pourquoi (throttle, verrou) ; erreur (isError) si status = 'failed' (error_message).",
      // looseObject : les clés inconnues (ancien `scope`) arrivent au handler
      // au lieu d'être retirées en silence par la validation du SDK.
      inputSchema: z.looseObject({
        force: z
          .boolean()
          .optional()
          .describe('Override du throttle 15 min (un sync ok récent). Le verrou running < 60s reste appliqué.'),
      }),
    },
    async (args) => {
      const { force } = args;
      // `scope` n'existe plus (ADR-039) : un ancien client qui le passe encore
      // n'est pas rejeté, il est ignoré avec une note.
      const scopeIgnored = args.scope !== undefined;
      const result = await runSyncCycle(getDb(), ctx.groupId, {
        trigger: 'mcp' as SyncTrigger,
        force: Boolean(force),
      });
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              scopeIgnored
                ? {
                    ...result,
                    note: "Le paramètre scope n'existe plus et a été ignoré : un cycle couvre toujours l'exercice complet de chaque exercice actif.",
                  }
                : result,
              null,
              2,
            ),
          },
        ],
        isError: result.status === 'failed',
      };
    },
  );

  server.tool(
    'sync_status',
    "Retourne l'état de la sync Comptaweb pour le groupe courant : dernier run (id, status, started_at, finished_at, counts, dont remaining : nombre d'écritures encore à enrichir depuis ce run), si un run est en cours, si les données sont stales (>15 min) et jusqu'à quand le throttle bloque les nouveaux sync. Si last_run.remaining > 0, relancer sync_run (force=true) pour continuer le drainage. Lit seulement l'historique des sync dans Baloo (donnée locale, à jour à l'appel) : n'appelle pas Comptaweb et ne lance aucune sync.",
    {},
    async () => {
      const status = await getSyncStatus(getDb(), ctx.groupId);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(status, null, 2) }],
      };
    },
  );
}

/**
 * Wrap un handler de tool MCP comptable pour garantir une sync fraîche
 * avant de répondre. Si la sync est stale (>15 min) et qu'aucun run
 * n'est en cours pour ce groupe, lance un cycle bloquant. Sinon no-op.
 *
 * Usage type :
 *   server.tool('list_ecritures', '...', schema, async (input) => {
 *     return withSyncFresh(ctx.groupId, async () => {
 *       // logique du tool, avec données fraîches garanties
 *     });
 *   });
 *
 * Pas d'usage dans les server actions / pages : c'est le composant
 * `<SyncStatusButton>` qui pilote côté front.
 */
export async function withSyncFresh<T>(
  groupId: string,
  fn: () => Promise<T>,
): Promise<T> {
  await ensureSyncFresh(getDb(), groupId, 'mcp');
  return fn();
}
