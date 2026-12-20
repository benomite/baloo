import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { getOverview, currentExercice } from '@/lib/services/overview';
import { getSectionIntranet } from '@/lib/services/intranet-chiffres';

const EXERCICE_RE = /^(\d{4})-(\d{4})$/;

export function exerciceValide(s: string): boolean {
  const m = s.match(EXERCICE_RE);
  return !!m && Number(m[2]) === Number(m[1]) + 1;
}

export function registerOverviewTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'vue_ensemble',
    "Vue d'ensemble de la trésorerie d'UN exercice (sept → août) : totaux dépenses / recettes / solde, ventilation par unité et par catégorie, remboursements en attente, alertes, dernier import, et un bloc `cotisations` de la saison (#191) : cotisations encaissées (recettes nature Cotisations), prélevées par le national (dépenses même nature), écart, seuil (`COTISATIONS_ECART_SEUIL_CENTS`, défaut 100 €), `alerte` et `pistes` si l'écart dépasse le seuil (aussi signalé par `que_faire`). Ne détaille pas le solde de chaque compte bancaire. Exercice courant par défaut ; la réponse indique l'exercice couvert (`exercice`). JSON non paginé, calculé à cet appel sur la base Baloo : les écritures miroir sont celles du dernier sync_run (la date du dernier import figure dans la réponse) ; aucun appel Comptaweb ; lecture seule. Avec `avec_intranet: true`, ajoute une section `intranet` : ce tool lit alors l'Intranet SGDF EN DIRECT (lent) pour donner, à côté de ce que Comptaweb a enregistré (catégories correspondantes de la base Baloo) et avec l'écart, le chiffre d'affaires des adhésions, les dons locaux et la prestation activités de la saison, et le bénévolat valorisé (« hors comptabilité », sans écart) ; si l'Intranet est injoignable, le reste de la réponse sort quand même et `intranet.erreur` le dit. Sans l'option, aucun appel Intranet. Erreur si `exercice` n'est pas de la forme YYYY-YYYY avec des années consécutives.",
    {
      exercice: z
        .string()
        .optional()
        .describe("Exercice 'YYYY-YYYY' (ex. '2025-2026'). Défaut : exercice courant."),
      avec_intranet: z
        .boolean()
        .optional()
        .describe("true = ajoute la section `intranet` (lecture en direct de l'Intranet, lente). Défaut : false."),
    },
    async (params) => {
      const exercice = params?.exercice ?? currentExercice();
      if (!exerciceValide(exercice)) {
        return {
          isError: true,
          content: [
            {
              type: 'text' as const,
              text: `Exercice invalide : "${exercice}". Format attendu : 'YYYY-YYYY' avec des années consécutives (ex. '2025-2026').`,
            },
          ],
        };
      }
      const overview = await getOverview({ groupId: ctx.groupId }, { exercice });
      const intranet = params?.avec_intranet
        ? { intranet: await getSectionIntranet(ctx.groupId, exercice) }
        : {};
      return {
        content: [
          { type: 'text' as const, text: JSON.stringify({ exercice, ...overview, ...intranet }, null, 2) },
        ],
      };
    },
  );
}
