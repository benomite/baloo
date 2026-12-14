import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { lastSuccessfulSyncAt } from '../paging';
import { getRapportAg } from '@/lib/services/rapport-ag';
import { exerciceValide } from './overview';
import { getSectionIntranet } from '@/lib/services/intranet-chiffres';

export function registerRapportAgTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'rapport_ag',
    "Chiffres du rapport financier de l'assemblée générale pour UN exercice (sept → août, `YYYY-YYYY`) : `compte_de_resultat` (charges et produits par catégorie, totaux, résultat = produits − charges, hors catégories de transfert comme dépôt d'espèces et flux entre structures, hors brouillons fusionnés), `resultat_par_unite` (somme = résultat ; une ligne « non affecté » pour les écritures sans unité), `tresorerie` (solde Baloo de chaque compte actif au dernier jour avant l'exercice et au dernier jour de l'exercice ; `erreur` si le compte n'a pas de solde d'ouverture ou n'est pas calculable), `budget` (prévu / réel / écart du groupe et de chaque unité, comme `budget_vs_reel`), `exercice_precedent` (compte de résultat et écarts ; `null` s'il n'y a aucune écriture l'exercice d'avant), `provenance` (base Baloo, copie Comptaweb du dernier sync_run, `last_sync_at` — null = jamais synchronisé —, date de calcul) et `reste_ouvert` (nombre d'écritures de l'exercice pas encore validées dans Comptaweb ; la checklist de fin d'exercice n'étant pas encore branchée, ce nombre tient lieu de `totalBlocked`). `tableaux` reprend le tout en tableaux (titre, colonnes nommées, lignes en euros) prêts à recopier dans le rapport. Avec `avec_intranet: true`, ajoute une section `intranet` : le tool lit alors l'Intranet SGDF EN DIRECT (lent) pour donner, à côté du montant que Comptaweb a enregistré (catégories correspondantes de la base Baloo) et avec l'écart, le chiffre d'affaires des adhésions, les dons locaux et la prestation activités de la saison, et le bénévolat valorisé (« hors comptabilité », sans écart) ; si l'Intranet est injoignable, le reste du rapport sort quand même et `intranet.erreur` le dit. Sans l'option, aucun appel Intranet. Lit uniquement la base Baloo (hors option) : n'appelle PAS Comptaweb (les soldes sont ceux calculés par Baloo, pas ceux lus en direct par `soldes_comptes`, qui est le seul à appeler Comptaweb) ; lecture seule, rien n'est écrit. Montants en centimes (`*_cents`) dans les données, en euros dans les tableaux. Erreur si `exercice` n'est pas de la forme YYYY-YYYY avec des années consécutives.",
    {
      exercice: z.string().describe("Exercice 'YYYY-YYYY' (ex. '2025-2026')."),
      avec_intranet: z
        .boolean()
        .optional()
        .describe("true = ajoute la section `intranet` (lecture en direct de l'Intranet, lente). Défaut : false."),
    },
    async (params) => {
      const exercice = params?.exercice;
      if (!exercice || !exerciceValide(exercice)) {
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
      const lastSyncAt = await lastSuccessfulSyncAt(ctx.groupId);
      const res = await getRapportAg(
        { groupId: ctx.groupId },
        { exercice, lastSyncAt, maintenant: new Date().toISOString() },
      );
      const intranet = params?.avec_intranet
        ? { intranet: await getSectionIntranet(ctx.groupId, exercice) }
        : {};
      return {
        content: [{ type: 'text' as const, text: JSON.stringify({ ...res, ...intranet }, null, 2) }],
      };
    },
  );
}
