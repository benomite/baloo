// Tools MCP du cycle brouillon bancaire ↔ Comptaweb (#70, ADR-037 levé pour
// les écritures bancaires, sur le modèle de la caisse #61).
//
// - create_brouillon_ecriture : crée un brouillon local, annoncé avant sa
//   ligne bancaire ; le scan l'y rattachera au lieu d'en créer un second.
// - push_brouillon_comptaweb : aperçu (dry_run, défaut) puis envoi réel sur
//   confirmation explicite (jeton de l'aperçu) ; après l'envoi, pending_sync,
//   reconnu par le sync_run suivant.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { createBrouillonAnnonce } from '@/lib/services/ecritures-annoncees';
import { pushBrouillonBancaireComptaweb } from '@/lib/services/ecritures-push-comptaweb';
import { formatAmount, parseAmount } from '@/lib/format';

function texte(data: unknown, isError = false) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
    ...(isError ? { isError: true } : {}),
  };
}

export function registerEcrituresComptawebTools(server: McpServer, ctx: McpContext) {
  const ecritureCtx = { groupId: ctx.groupId, scopeUniteIds: ctx.scopeUniteIds ?? [] };

  server.tool(
    'create_brouillon_ecriture',
    [
      "Crée un brouillon d'écriture (draft) LOCAL, sans rien envoyer à Comptaweb : typiquement une entrée annoncée avant",
      "que sa ligne bancaire n'arrive (chèque déposé, virement promis, dépense déjà connue). Quand la ligne bancaire arrive,",
      'le sync_run la rattache à ce brouillon (même sens, même montant, date proche) au lieu de créer un second brouillon.',
      "L'imputation peut être complétée ensuite avec update_ecriture, puis le brouillon s'envoie avec push_brouillon_comptaweb.",
      "Avant de créer, vérifie avec list_ecritures(pending_only=true) qu'un brouillon de même montant n'existe pas déjà.",
      "Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie { ok: true, ecriture } (l'écriture créée, avec `montant`) ;",
      'en erreur (isError) { ok: false, message }.',
    ].join(' '),
    {
      date_ecriture: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Date (YYYY-MM-DD)'),
      description: z.string().min(1).describe('Titre parlant (ce qui a été payé / encaissé, la famille, l’objet)'),
      montant: z.string().describe('Montant positif au format français, ex: "42,50"'),
      type: z.enum(['depense', 'recette']),
      category_id: z.string().optional().describe('Nature (cf. list_categories)'),
      unite_id: z.string().optional().describe('Unité (cf. list_unites)'),
      activite_id: z.string().optional().describe('Activité (cf. list_activites)'),
      mode_paiement_id: z.string().optional().describe('Mode de paiement (cf. list_modes_paiement)'),
      carte_id: z.string().optional(),
      numero_piece: z.string().optional(),
      notes: z.string().optional(),
      justif_attendu: z.boolean().optional().describe('Par défaut : oui pour une dépense, non pour une recette'),
      tiers_categ: z
        .string()
        .optional()
        .describe(
          'Catégorie tiers Comptaweb, libellé exact de l’option (ex: "Boutique (scoutik)", "Mon territoire", "Echelon National" ; liste : cw_referentiels_creer_ecriture). Sans choix : « Autre : pas structure SGDF ».',
        ),
      tiers_structure: z
        .string()
        .optional()
        .describe('Structure tiers Comptaweb (libellé), pour les catégories qui en demandent une (Groupe de mon territoire, Autre territoire…).'),
    },
    async (params) => {
      try {
        const { montant, ...rest } = params;
        const created = await createBrouillonAnnonce(ecritureCtx, {
          ...rest,
          amount_cents: parseAmount(montant),
        });
        return texte({ ok: true, ecriture: { ...created, montant: formatAmount(created.amount_cents) } });
      } catch (err) {
        return texte({ ok: false, message: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );

  server.tool(
    'push_brouillon_comptaweb',
    [
      "Valide un brouillon bancaire (draft) et le crée dans Comptaweb, en deux temps.",
      "1) dry_run=true (défaut) : aperçu, RIEN n'est créé. Valide le brouillon comme le bouton « Valider » de l'app",
      "(nature, unité, activité, mode et leurs correspondances Comptaweb pour l'exercice de la date) et rend `apercu` :",
      'nature, unité, activité, mode, montant, date, titre, n° de pièce, justificatifs et `tiers` (catégorie tiers Comptaweb :',
      'choisie sur le brouillon, proposée d\'après le libellé bancaire avec sa raison, ou « Autre : pas structure SGDF » par défaut ;',
      'à changer avec update_ecriture(tiers_categ)) — exactement ce qui sera créé —',
      'plus un jeton `confirmation`. Montre cet aperçu à l\'utilisateur et attends son accord explicite.',
      "2) dry_run=false + confirmation=<jeton de l'aperçu> : envoi réel. Refusé sans jeton, ou si le brouillon a changé",
      "depuis l'aperçu. Après l'envoi l'écriture est en pending_sync ; le sync_run suivant la reconnaît comme la ligne",
      "Comptaweb (pas de doublon). Un refus de Comptaweb laisse le brouillon tel quel et dit quoi corriger.",
      "Un transfert interne (dépôt / retrait d'espèces) s'envoie aussi d'ici ; il passe directement en mirror.",
      "APPELLE Comptaweb en direct (même l'aperçu ouvre une session Comptaweb pour valider) ; seul l'envoi réel (dry_run=false)",
      "ÉCRIT dans Comptaweb. Renvoie { ok, dryRun, message, … } (aperçu : `apercu` + `confirmation` ; envoi : résultat) ;",
      'en erreur (isError) { ok: false, message } disant quoi corriger.',
    ].join(' '),
    {
      ecriture_id: z.string().describe('ID du brouillon (ex: ECR-2026-123)'),
      dry_run: z.boolean().default(true).describe('true = aperçu sans rien créer, false = envoi réel'),
      confirmation: z
        .string()
        .optional()
        .describe("Jeton rendu par l'aperçu ; obligatoire avec dry_run=false"),
    },
    async (params) => {
      try {
        const r = await pushBrouillonBancaireComptaweb(ecritureCtx, params.ecriture_id, {
          dryRun: params.dry_run,
          confirmation: params.confirmation,
        });
        return texte(r, !r.ok);
      } catch (err) {
        return texte({ ok: false, message: err instanceof Error ? err.message : String(err) }, true);
      }
    },
  );
}
