// Tools MCP du cycle de vie d'une écriture (ticket #86, parité ADR-038) :
// supprimer un brouillon local, restaurer en brouillon, purger les écritures
// supprimées dans Comptaweb, resynchroniser une écriture depuis Comptaweb.
//
// Aucune logique ici : chaque tool appelle le MÊME service que l'action
// serveur de l'app (`lib/actions/ecritures.ts`, `ecritures-arbitrage.ts`),
// avec le même contexte (groupe, et scope unité pour la suppression d'un
// brouillon). Les garde-fous (« jamais de DELETE » hors brouillon / supprimée
// CW sans pièce) vivent dans les services.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { getDb } from '@/lib/db';
import { COMPTA_ROLES } from '@/lib/auth/access';
import { deleteDraftEcriture } from '@/lib/services/ecritures';
import {
  restoreSupprimeeToDraft,
  deleteArbitratedEcriture,
  deleteAllArbitrated,
  type ArbitrageResult,
} from '@/lib/services/ecritures-arbitrage';
import { resyncEcritureDetail } from '@/lib/services/sync-cycle';

// Mêmes messages que l'app.
const ARBITRAGE_MESSAGES: Record<NonNullable<ArbitrageResult['reason']>, string> = {
  not_found: 'Introuvable.',
  wrong_status: "Cette écriture n'est pas dans l'état attendu.",
  has_attachments: 'Suppression refusée : une pièce (justif, dépôt ou remboursement) est attachée.',
  not_pending: 'Cette suggestion a déjà été traitée.',
};

function ok(payload: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(payload, null, 2) }] };
}
function refus(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true };
}

export function registerEcrituresCycleVieTools(server: McpServer, ctx: McpContext) {
  // Même accès que /ecritures (requireComptaAccess) : trésorier, RG, chef.
  const interdit = !(COMPTA_ROLES as readonly string[]).includes(ctx.role);
  const REFUS_ROLE = 'Accès refusé : réservé aux rôles compta (trésorier, RG, chef).';
  server.tool(
    'supprimer_brouillon',
    "Supprime DÉFINITIVEMENT un brouillon local (status 'draft', jamais envoyé à Comptaweb). Seule exception à la règle « jamais de DELETE » : refusé pour toute écriture qui n'est pas un brouillon (pending_cw, pending_sync, mirror, divergent…) et pour un brouillon qui porte un justificatif, un dépôt ou un remboursement. Même garde-fous que le bouton de l'app. Réservé aux rôles compta (trésorier, RG, chef). Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie { ok: true, supprime: <id> } ; erreur (isError) avec le motif du refus.",
    { ecriture_id: z.string().describe('ID du brouillon (ex: ECR-2026-123).') },
    async ({ ecriture_id }) => {
      if (interdit) return refus(REFUS_ROLE);
      const res = await deleteDraftEcriture(
        { groupId: ctx.groupId, scopeUniteIds: ctx.scopeUniteIds },
        ecriture_id,
      );
      if (!res.ok) {
        const messages: Record<typeof res.reason, string> = {
          not_found: `Brouillon ${ecriture_id} introuvable.`,
          not_draft: 'Seul un brouillon local (jamais envoyé à Comptaweb) peut être supprimé.',
          has_attachments:
            'Suppression refusée : ce brouillon a un justificatif, un dépôt ou un remboursement attaché.',
        };
        return refus(messages[res.reason]);
      }
      return ok({ ok: true, supprime: ecriture_id });
    },
  );

  server.tool(
    'restaurer_ecriture_en_brouillon',
    "Restaure en brouillon local une écriture supprimée dans Comptaweb (status 'supprimee_cw') ou à tort remplacée par ses ventilations ('agrege_remplace') : elle redevient 'draft' et perd son lien Comptaweb. Refusé pour tout autre statut. Réservé aux rôles compta. Écrit dans Baloo uniquement (aucun appel Comptaweb) ; l'écriture n'est PAS recréée dans Comptaweb, il faut ensuite push_brouillon_comptaweb. Renvoie { ok: true, id, status: 'draft' } ; erreur (isError) avec le motif du refus.",
    { ecriture_id: z.string() },
    async ({ ecriture_id }) => {
      if (interdit) return refus(REFUS_ROLE);
      const res = await restoreSupprimeeToDraft(ctx.groupId, ecriture_id);
      if (!res.ok) return refus(res.reason ? ARBITRAGE_MESSAGES[res.reason] : 'Action impossible.');
      return ok({ ok: true, id: ecriture_id, status: 'draft' });
    },
  );

  server.tool(
    'purger_ecritures_supprimees_cw',
    "Purge les écritures supprimées dans Comptaweb (status 'supprimee_cw'). Sans ecriture_id : toutes celles du groupe ; celles qui portent une pièce (justificatif, dépôt, remboursement, avance) sont IGNORÉES, jamais supprimées (réponse : deleted / skipped). Avec ecriture_id : une seule, refusée si elle n'est pas supprimée CW ou si une pièce est attachée. SUPPRESSION DÉFINITIVE dans la base Baloo (irréversible) ; ne touche pas Comptaweb et n'appelle pas Comptaweb. Réservé aux rôles compta. Renvoie { ok: true, deleted, skipped } ; erreur (isError) pour une écriture précise refusée.",
    {
      ecriture_id: z.string().optional().describe('Une écriture précise ; omis = toutes les supprimées CW du groupe.'),
    },
    async ({ ecriture_id }) => {
      if (interdit) return refus(REFUS_ROLE);
      if (ecriture_id) {
        const res = await deleteArbitratedEcriture(ctx.groupId, ecriture_id);
        if (!res.ok) return refus(res.reason ? ARBITRAGE_MESSAGES[res.reason] : 'Action impossible.');
        return ok({ ok: true, deleted: 1, skipped: 0 });
      }
      const res = await deleteAllArbitrated(ctx.groupId, 'supprimee_cw');
      return ok({ ok: true, deleted: res.deleted, skipped: res.skipped });
    },
  );

  server.tool(
    'resync_ecriture',
    "Re-synchronise UNE écriture depuis Comptaweb (comme le bouton « Resynchroniser » de l'app) : relit sa page détail CW et réaligne activité, unité, catégorie et ventilations du miroir local, sans lancer un cycle complet. Refusé si l'écriture n'est pas reliée à Comptaweb. APPELLE Comptaweb en direct (login + lecture de la page de l'écriture) et écrit dans Baloo ; n'écrit rien dans Comptaweb. Réservé aux rôles compta. Renvoie le résultat de la resynchronisation (JSON) ; erreur (isError) si l'écriture est introuvable ou non reliée.",
    { ecriture_id: z.string() },
    async ({ ecriture_id }) => {
      if (interdit) return refus(REFUS_ROLE);
      const res = await resyncEcritureDetail(getDb(), ctx.groupId, ecriture_id);
      if (!res.ok) {
        return refus(
          res.reason === 'not_linked'
            ? "Cette écriture n'est pas reliée à Comptaweb (pas d'id CW)."
            : 'Écriture introuvable.',
        );
      }
      return ok(res);
    },
  );
}
