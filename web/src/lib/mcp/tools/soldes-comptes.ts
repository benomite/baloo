import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { soldesComptes } from '@/lib/services/soldes-comptes';

export function registerSoldesComptesTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'soldes_comptes',
    "Solde de chaque compte actif (bancaire, livret, caisse) : le solde calculé par Baloo à une date (défaut : aujourd'hui), le solde lu dans Comptaweb, l'écart (Baloo − Comptaweb) et la date de lecture de chaque côté. APPELLE Comptaweb en direct, en lecture seule (page de rapprochement bancaire pour les comptes, page de gestion pour la caisse) ; n'écrit rien, ni dans Baloo ni dans Comptaweb. Baloo calcule : solde d'ouverture du compte + somme de ses mouvements depuis cette date (le détail de la méthode est dans `methode_calcul_baloo`). Un compte sans solde d'ouverture (ou dont les écritures ne lui sont pas rattachées) n'a pas de solde Baloo : `baloo.erreur` le dit au lieu d'un chiffre ; sans `comptaweb_id`, ou si Comptaweb est injoignable ou n'affiche pas ce compte, `comptaweb.erreur` le dit pour ce compte et les soldes Baloo sont quand même renvoyés. ATTENTION : la lecture du solde des comptes bancaires repose sur des libellés (« Solde comptable », « Solde du relevé bancaire ») supposés sur la page de rapprochement, pas encore confirmés sur une page Comptaweb réelle ; si la page diffère, `comptaweb.erreur` le dit au lieu d'un chiffre. Comptaweb ne donne que le solde d'aujourd'hui : pour une autre date, l'écart n'est pas calculé (`ecart_note`). Renvoie { date, methode_calcul_baloo, comptes: [{ compte_id, code, nom, type_compte, comptaweb_id, baloo: { solde, solde_centimes, a_la_date, calcule_le, erreur }, comptaweb: { solde, solde_centimes, lu_le, nature, date_solde, erreur }, ecart, ecart_centimes, ecart_note }] }. Le solde d'ouverture se règle par create_compte_bancaire / update_compte_bancaire.",
    {
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional()
        .describe("Date du solde Baloo (AAAA-MM-JJ, incluse) ; défaut : aujourd'hui"),
    },
    async (params) => {
      const maintenant = new Date().toISOString();
      const aujourdhui = maintenant.slice(0, 10);
      const result = await soldesComptes(
        { groupId: ctx.groupId },
        { date: params.date ?? aujourdhui, aujourdhui, maintenant },
      );
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    },
  );
}
