// #180 — Créer une activité Comptaweb (libellé + catégorie) depuis le MCP :
// aperçu (dry_run) puis création sur confirmation explicite, sans doublon, puis
// resync des référentiels pour qu'elle serve tout de suite.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { creerActiviteComptaweb } from '@/lib/services/activites-comptaweb';

function texte(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function registerActivitesComptawebTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'creer_activite_comptaweb',
    [
      'Crée une activité dans Comptaweb (Administration > Activités > Ajouter) : libellé + catégorie, ex. « Calèche du Père Noël »',
      '/ « Extra-job ». À utiliser quand une écriture concerne une activité absente de list_activites. En deux temps.',
      "1) dry_run=true (défaut) : aperçu, RIEN n'est créé. Refuse si une activité du même libellé (accents et casse ignorés)",
      "existe déjà dans Comptaweb pour l'exercice ; refuse une catégorie inconnue en listant `categories_disponibles`. Rend",
      "`apercu` (libellé, catégorie, exercice) et un jeton `confirmation`. Montre l'aperçu à l'utilisateur et attends son accord.",
      "2) dry_run=false + confirmation=<jeton de l'aperçu> : création réelle, refusée sans jeton ou si l'aperçu a changé.",
      "Baloo vérifie ensuite que Comptaweb liste l'activité, puis resynchronise les référentiels : la réponse donne",
      "`activite` (id Baloo) utilisable aussitôt dans update_ecriture / create_brouillon_ecriture.",
      "Exercice : le plus récent des exercices actifs, sauf `exercice` (ex. '2025-2026') pendant la clôture.",
      'APPELLE Comptaweb en direct (même l’aperçu ouvre une session) ; seule la création réelle (dry_run=false) ÉCRIT dans',
      'Comptaweb. Renvoie { ok, dryRun, message, … } ; en erreur (isError) { ok: false, message } disant quoi faire.',
    ].join(' '),
    {
      libelle: z.string().min(1).describe('Libellé de l’activité, ex. « Calèche du Père Noël »'),
      categorie: z.string().min(1).describe('Catégorie Comptaweb de l’activité, ex. « Extra-job »'),
      exercice: z.string().regex(/^\d{4}-\d{4}$/).optional().describe("Code d'exercice ; défaut : le plus récent des actifs"),
      dry_run: z.boolean().default(true).describe('true = aperçu sans rien créer, false = création réelle'),
      confirmation: z.string().optional().describe("Jeton rendu par l'aperçu ; obligatoire avec dry_run=false"),
    },
    async (params) => {
      try {
        const r = await creerActiviteComptaweb(
          ctx.groupId,
          { libelle: params.libelle, categorie: params.categorie, exercice: params.exercice },
          { dryRun: params.dry_run, confirmation: params.confirmation },
        );
        return texte(r, !r.ok);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return texte(
          { ok: false, message: `Création d'activité impossible : ${msg} Rien n'a été créé si Comptaweb n'a pas reçu l'envoi ; vérifie la liste des activités avant de relancer.` },
          true,
        );
      }
    },
  );
}
