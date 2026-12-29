import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { COMPTA_ROLES } from '@/lib/auth/access';
import { completerVentilationComptaweb } from '@/lib/services/ventilation-comptaweb';

function texte(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function registerVentilationComptawebTools(server: McpServer, ctx: McpContext) {
  const roleCompta = (COMPTA_ROLES as readonly string[]).includes(ctx.role);
  server.tool(
    'completer_ventilation_comptaweb',
    [
      "Complète dans Comptaweb la ventilation (nature, activité, branche) d'une écriture créée sans ventilation par Comptaweb",
      '(relevé TPE, commission de télécollecte…), signalée par que_faire en ventilation_incomplete. En deux temps.',
      "Ne s'applique qu'à une ventilation vide ou incomplète : refuse une écriture déjà ventilée, et refuse de changer une",
      'nature, activité ou branche déjà saisie (omets le champ pour la garder, ex. la nature « Frais Bancaires » d’une commission).',
      "1) dry_run=true (défaut) : RIEN n'est modifié. Sans `lignes` : rend la ventilation actuelle (`avant`) et, s'il y en a une,",
      "une `proposition` (commission : activité / branche du relevé TPE de même n° de pièce ; relevé : celles du brouillon Baloo",
      "de même montant et même date). Avec `lignes` : rend `apercu` (avant / après : nature, activité, branche, montant) et un",
      "jeton `confirmation`. Montre l'aperçu à l'utilisateur et attends son accord.",
      "2) dry_run=false + mêmes lignes + confirmation=<jeton> : envoi réel par le formulaire de modification ouvert depuis la",
      "page Afficher de l'écriture ; refusé sans jeton ou si l'aperçu a changé. Baloo relit ensuite l'écriture dans Comptaweb",
      'pour vérifier la ventilation, puis réaligne le miroir (resync_ecriture).',
      "`lignes` : une par ventilation existante, dans l'ordre ; ids Baloo (list_categories / list_activites / list_unites) ;",
      'montant facultatif pour une ligne unique (défaut : le montant de l’écriture), la somme doit égaler ce montant.',
      'APPELLE Comptaweb en direct (même l’aperçu ouvre une session) ; seul l’envoi réel (dry_run=false) ÉCRIT dans Comptaweb.',
      'Réservé aux rôles compta. Renvoie { ok, dryRun, message, … } ; en erreur (isError) { ok: false, message } disant quoi faire.',
    ].join(' '),
    {
      ecriture_cw_id: z.number().int().positive().describe("Id Comptaweb de l'écriture (le n° de son lien /recettedepense/<id>/afficher)"),
      lignes: z
        .array(
          z.object({
            montant: z.string().optional().describe('Montant au format français, ex: "42,50"'),
            category_id: z.string().optional().describe('Nature (cf. list_categories) ; omise = garder celle de Comptaweb'),
            activite_id: z.string().optional().describe('Activité (cf. list_activites)'),
            unite_id: z.string().optional().describe('Branche / unité (cf. list_unites)'),
          }),
        )
        .optional()
        .describe('Ventilation à envoyer, une ligne par ventilation existante ; omise = lire l’existant et la proposition'),
      dry_run: z.boolean().default(true).describe('true = aperçu sans rien modifier, false = envoi réel'),
      confirmation: z.string().optional().describe("Jeton rendu par l'aperçu ; obligatoire avec dry_run=false"),
    },
    async (params) => {
      if (!roleCompta) {
        return texte({ ok: false, message: 'Accès refusé : réservé aux rôles compta (trésorier, RG, chef).' }, true);
      }
      try {
        const r = await completerVentilationComptaweb(
          ctx.groupId,
          { ecritureCwId: params.ecriture_cw_id, lignes: params.lignes },
          { dryRun: params.dry_run, confirmation: params.confirmation },
        );
        return texte(r, !r.ok);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return texte(
          {
            ok: false,
            message: `Ventilation non complétée : ${msg} Vérifie l'écriture dans Comptaweb avant de relancer l'aperçu.`,
          },
          true,
        );
      }
    },
  );
}
