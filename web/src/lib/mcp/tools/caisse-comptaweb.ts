// Tools MCP du cycle de vie caisse ↔ Comptaweb (#61).
//
// Exception assumée à « l'agent MCP ne pousse rien dans Comptaweb » (ADR-037) :
// le ticket #61 demande que chaque capacité de la caisse soit un tool MCP,
// envoi à Comptaweb compris. L'envoi reste en deux temps, comme la validation
// d'un brouillon bancaire : preview (dry_run, défaut) puis envoi réel.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, paginate, listResult, lastSuccessfulSyncAt, docListe } from '../paging';
import {
  listMouvementsCaisseBalooOnly,
  pushMouvementCaisseToComptaweb,
  rapprocherMouvementCaisseComptaweb,
} from '@/lib/services/caisse-comptaweb';
import { formatAmount } from '@/lib/format';
import type { MouvementCaisse } from '@/lib/types';

function texte(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

function avecMontant(m: MouvementCaisse) {
  return { ...m, montant: formatAmount(m.amount_cents) };
}

export function registerCaisseComptawebTools(server: McpServer, ctx: McpContext) {
  const caisseCtx = { groupId: ctx.groupId, scopeUniteIds: ctx.scopeUniteIds ?? null };

  server.tool(
    'list_mouvements_caisse_baloo_only',
    `Liste les mouvements de caisse qui n'existent que dans Baloo : ni brouillon (draft / pending_sync), ni miroir d'une ligne de caisse Comptaweb, ni archivés. Chacun se résout par push_mouvement_caisse_comptaweb (l'envoyer à Comptaweb) ou rapprocher_mouvement_caisse_comptaweb (le lier à une ligne de caisse CW existante, cf. list_mouvements_caisse : comptaweb_ecriture_id). Les dépôts/retraits d'espèces se résolvent par leur brouillon bancaire (transfert interne) ou par rapprochement. Chaque item est le mouvement avec \`montant\` ; \`montant_total\` (somme de TOUS les mouvements Baloo-only, pas de la page) est renvoyé à côté. ${docListe('comptaweb_copy')} N'appelle pas Comptaweb : un mouvement Baloo-only peut avoir été publié dans Comptaweb depuis la dernière sync.`,
    { ...PAGING_SHAPE },
    async ({ limit, offset }) => {
      const mouvements = await listMouvementsCaisseBalooOnly(caisseCtx);
      const envelope = paginate(mouvements.map(avecMontant), { limit, offset }, {
        source: 'comptaweb_copy',
        lastSyncAt: await lastSuccessfulSyncAt(ctx.groupId),
      });
      return listResult(envelope, {
        montant_total: formatAmount(mouvements.reduce((s, m) => s + m.amount_cents, 0)),
      });
    },
  );

  server.tool(
    'push_mouvement_caisse_comptaweb',
    "Envoie un mouvement de caisse (brouillon ou Baloo-only) dans la caisse Comptaweb. Validé comme un brouillon bancaire : mode Espèces, nature, unité, activité et leurs correspondances CW pour l'exercice de la date. dry_run=true (défaut) : preview sans rien créer ; dry_run=false : crée l'écriture CW, le mouvement passe en pending_sync, et le sync_run suivant le reconnaît comme la ligne CW (pas de doublon). Les dépôts/retraits d'espèces partent par leur brouillon bancaire, pas d'ici. APPELLE Comptaweb en direct (une fois les champs obligatoires présents, ouvre une session Comptaweb même en dry_run pour valider contre ses référentiels ; ne CRÉE dans Comptaweb qu'avec dry_run=false). Renvoie { ok, dryRun, message, … } (aperçu ou résultat de l'envoi) ; en erreur (isError) { ok: false, message } disant quoi corriger, le mouvement reste inchangé.",
    {
      mouvement_id: z.string().describe('ID du mouvement (CAI-…)'),
      dry_run: z.boolean().default(true).describe('true = preview, false = envoi réel'),
    },
    async (params) => {
      try {
        const r = await pushMouvementCaisseToComptaweb(caisseCtx, params.mouvement_id, {
          dryRun: params.dry_run,
        });
        return texte(r, !r.ok);
      } catch (err) {
        return texte({ ok: false, message: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.tool(
    'rapprocher_mouvement_caisse_comptaweb',
    "Rapproche un mouvement de caisse Baloo-only d'une ligne de caisse Comptaweb existante, choisie par l'utilisateur (son comptaweb_ecriture_id, cf. list_mouvements_caisse). Si la ligne CW est déjà importée dans Baloo, le miroir est gardé (complété de l'unité/activité/notes saisies) et le mouvement Baloo-only est archivé, jamais supprimé ; sinon le mouvement devient le miroir de cette ligne. Signale les écarts de montant ou de date. Écrit dans Baloo uniquement (aucun envoi vers Comptaweb ; la ligne CW est lue depuis la copie locale, pas en direct). Renvoie le résultat du rapprochement avec le mouvement retenu (`mouvement`, `montant` formaté) ; erreur { error } si le rapprochement est refusé.",
    {
      mouvement_id: z.string().describe('ID du mouvement Baloo-only (CAI-…)'),
      comptaweb_ecriture_id: z
        .number()
        .int()
        .positive()
        .describe('Id Comptaweb de la ligne de caisse choisie'),
    },
    async (params) => {
      try {
        const r = await rapprocherMouvementCaisseComptaweb(
          caisseCtx,
          params.mouvement_id,
          params.comptaweb_ecriture_id,
        );
        return texte({ ...r, mouvement: avecMontant(r.mouvement) });
      } catch (err) {
        return texte({ error: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );
}
