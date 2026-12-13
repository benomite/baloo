import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { forbiddenError, invalidArgError, serviceError, toolError } from '../errors';
import {
  rejectDepot,
  updateDepot,
  getDepot,
  canEditDepot,
  canResubmitDepot,
  resoumettreDepot,
  attachDepotToRemboursement,
  shareDepotToEcriture,
} from '@/lib/services/depots';
import { parseAmount } from '@/lib/format';

// Parité MCP ↔ app (ADR-038) pour les dépôts de justificatifs : mêmes
// services et mêmes rôles que `lib/actions/depots.ts`. Le rejet et le
// rattachement préviennent le déposeur par email (services/demande-notifications) : idem ici.
const ADMIN_ROLES = ['tresorier', 'RG'];
const SUBMIT_ROLES = ['tresorier', 'RG', 'chef', 'membre', 'equipier', 'parent'];

const json = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
});
const refus = (error: string, hint?: string) => toolError(error, hint);

export function registerDepotsTools(server: McpServer, ctx: McpContext) {
  const isAdmin = ADMIN_ROLES.includes(ctx.role);
  const adminOnly = (action: string) => forbiddenError(action, 'aux trésoriers / RG');

  server.tool(
    'reject_depot',
    'Rejette un dépôt de justificatif « à traiter ». Motif obligatoire (stocké dans motif_rejet, comme dans l’app). Trésorier / RG uniquement. Écrit dans Baloo (statut « rejeté ») et envoie un email au déposeur avec le motif, sauf s’il a lui-même rejeté son dépôt (envoi best-effort : un échec d’envoi est loggé, le rejet reste enregistré) ; aucun appel Comptaweb. Renvoie { ok: true, depot } ; erreur (isError) si le dépôt n’est pas « à traiter ».',
    {
      depot_id: z.string(),
      motif: z.string().describe('Motif du rejet (obligatoire)'),
    },
    async (params) => {
      if (!isAdmin) return adminOnly('rejeter un dépôt');
      const motif = params.motif?.trim() ?? '';
      if (!motif) return invalidArgError('motif', 'un texte non vide (motif du rejet, obligatoire)');
      if (!params.depot_id) return invalidArgError('depot_id', "l'identifiant d'un dépôt (inbox_list_orphan_justifs)");
      try {
        const depot = await rejectDepot({ groupId: ctx.groupId, userId: ctx.userId }, params.depot_id, motif);
        return json({ ok: true, depot });
      } catch (err) {
        return serviceError(err, 'Vérifie depot_id : seul un dépôt « à traiter » peut être rejeté (inbox_list_orphan_justifs).');
      }
    },
  );

  server.tool(
    'update_depot',
    'Modifie un dépôt « à traiter » (titre, description, imputation, montant…). Trésorier / RG : tout dépôt ; autres rôles : leurs propres dépôts, sans l’imputation (réservée trésorier / RG). `titre` est toujours obligatoire ; pour les autres champs, seuls ceux fournis changent (null = effacer). Ne touche ni au statut ni aux liens. Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie { ok: true, depot } ; erreur (isError) si le dépôt est introuvable ou non modifiable.',
    {
      depot_id: z.string(),
      titre: z.string().describe('Titre (obligatoire)'),
      description: z.string().nullable().optional(),
      category_id: z.string().nullable().optional(),
      unite_id: z.string().nullable().optional(),
      montant: z.string().nullable().optional().describe('Montant (ex: "42,50")'),
      date_estimee: z.string().nullable().optional().describe('YYYY-MM-DD'),
      carte_id: z.string().nullable().optional(),
      activite_id: z.string().nullable().optional(),
    },
    async (params) => {
      if (!isAdmin && !SUBMIT_ROLES.includes(ctx.role)) {
        return forbiddenError('modifier un dépôt', 'aux rôles qui déposent des justificatifs');
      }
      const titre = params.titre?.trim() ?? '';
      if (!titre) return invalidArgError('titre', 'un texte non vide (titre du dépôt, obligatoire)');
      if (!params.depot_id) return invalidArgError('depot_id', "l'identifiant d'un dépôt (inbox_list_orphan_justifs)");
      const existing = await getDepot({ groupId: ctx.groupId }, params.depot_id);
      if (!existing || (!isAdmin && !canEditDepot(existing, { userId: ctx.userId, isAdmin }))) {
        return refus(
          'Dépôt introuvable ou non modifiable.',
          'Vérifie depot_id (inbox_list_orphan_justifs) : seul un dépôt « à traiter », à toi (ou à tout le monde pour un trésorier / RG), est modifiable.',
        );
      }
      // Mise à jour partielle : un paramètre omis garde la valeur en base ;
      // `null` (ou chaîne vide) efface le champ.
      let amount_cents: number | null = existing.amount_cents;
      if (params.montant !== undefined) {
        amount_cents = null;
        const amountRaw = params.montant?.trim();
        if (amountRaw) {
          try {
            amount_cents = parseAmount(amountRaw);
          } catch {
            return invalidArgError('montant', 'un montant au format français, ex. "12,50"', amountRaw);
          }
        }
      }
      const pick = <T,>(given: T | undefined, current: T): T => (given === undefined ? current : given);
      // Imputation : admin uniquement (#80), comme l'action de l'app ; un
      // non-admin garde toujours les valeurs en base.
      const imputation = isAdmin
        ? {
            category_id: pick(params.category_id, existing.category_id) || null,
            unite_id: pick(params.unite_id, existing.unite_id) || null,
            carte_id: pick(params.carte_id, existing.carte_id) || null,
            activite_id: pick(params.activite_id, existing.activite_id) || null,
          }
        : {
            category_id: existing.category_id,
            unite_id: existing.unite_id,
            carte_id: existing.carte_id,
            activite_id: existing.activite_id,
          };
      try {
        const depot = await updateDepot({ groupId: ctx.groupId }, params.depot_id, {
          titre,
          description:
            params.description === undefined ? existing.description : params.description?.trim() || null,
          ...imputation,
          amount_cents,
          date_estimee: pick(params.date_estimee, existing.date_estimee) || null,
        });
        return json({ ok: true, depot });
      } catch (err) {
        return serviceError(err, 'Vérifie les identifiants (category_id, unite_id… via list_categories / list_unites).');
      }
    },
  );

  server.tool(
    'reopen_depot',
    'Rouvre un dépôt « rejeté » : le corrige et le remet « à traiter » (même effet que la resoumission par le déposeur dans l’app). Trésorier / RG : tout dépôt ; autres rôles : leurs propres dépôts, sans l’imputation. `titre` obligatoire ; pour les autres champs, seuls ceux fournis changent (null = effacer). Le rejet précédent et son motif sont archivés dans l’historique du dépôt. Écrit dans Baloo et envoie un email aux trésoriers actifs (sauf l’auteur) pour dire que le dépôt revient après un rejet (best-effort : un échec d’envoi est loggé) ; aucun appel Comptaweb. Renvoie { ok: true, depot } ; erreur (isError) si le dépôt n’est pas « rejeté », est rattaché, ou n’est pas à toi.',
    {
      depot_id: z.string(),
      titre: z.string().describe('Titre (obligatoire)'),
      description: z.string().nullable().optional(),
      category_id: z.string().nullable().optional(),
      unite_id: z.string().nullable().optional(),
      montant: z.string().nullable().optional().describe('Montant (ex: "42,50")'),
      date_estimee: z.string().nullable().optional().describe('YYYY-MM-DD'),
      carte_id: z.string().nullable().optional(),
      activite_id: z.string().nullable().optional(),
    },
    async (params) => {
      if (!isAdmin && !SUBMIT_ROLES.includes(ctx.role)) {
        return forbiddenError('rouvrir un dépôt', 'aux rôles qui déposent des justificatifs');
      }
      const titre = params.titre?.trim() ?? '';
      if (!titre) return invalidArgError('titre', 'un texte non vide (titre du dépôt, obligatoire)');
      if (!params.depot_id) return invalidArgError('depot_id', "l'identifiant d'un dépôt rejeté");
      const existing = await getDepot({ groupId: ctx.groupId }, params.depot_id);
      if (!existing || !canResubmitDepot(existing, { userId: ctx.userId, isAdmin })) {
        return refus(
          'Dépôt introuvable ou non rouvrable.',
          'Seul un dépôt « rejeté » et non rattaché, à toi (ou à tout le monde pour un trésorier / RG), peut être rouvert.',
        );
      }
      let amount_cents: number | null = existing.amount_cents;
      if (params.montant !== undefined) {
        amount_cents = null;
        const amountRaw = params.montant?.trim();
        if (amountRaw) {
          try {
            amount_cents = parseAmount(amountRaw);
          } catch {
            return invalidArgError('montant', 'un montant au format français, ex. "12,50"', amountRaw);
          }
        }
      }
      const pick = <T,>(given: T | undefined, current: T): T => (given === undefined ? current : given);
      const imputation = isAdmin
        ? {
            category_id: pick(params.category_id, existing.category_id) || null,
            unite_id: pick(params.unite_id, existing.unite_id) || null,
            carte_id: pick(params.carte_id, existing.carte_id) || null,
            activite_id: pick(params.activite_id, existing.activite_id) || null,
          }
        : {
            category_id: existing.category_id,
            unite_id: existing.unite_id,
            carte_id: existing.carte_id,
            activite_id: existing.activite_id,
          };
      try {
        const depot = await resoumettreDepot(
          { groupId: ctx.groupId, userId: ctx.userId, isAdmin },
          params.depot_id,
          {
            titre,
            description:
              params.description === undefined ? existing.description : params.description?.trim() || null,
            ...imputation,
            amount_cents,
            date_estimee: pick(params.date_estimee, existing.date_estimee) || null,
          },
        );
        return json({ ok: true, depot });
      } catch (err) {
        return serviceError(err, 'Vérifie depot_id : seul un dépôt « rejeté » non rattaché peut être rouvert.');
      }
    },
  );

  server.tool(
    'attach_depot_to_remboursement',
    'Rattache un dépôt « à traiter » à une demande de remboursement (ses fichiers deviennent des justifs de la demande). Refusé si la demande est terminée ou refusée. Trésorier / RG uniquement. Écrit dans Baloo et envoie un email au déposeur pour le prévenir du rattachement, sauf s’il est lui-même l’auteur de l’action (best-effort : un échec d’envoi est loggé) ; aucun appel Comptaweb. Renvoie { ok: true, depot } ; erreur (isError) si le rattachement est refusé.',
    {
      depot_id: z.string(),
      remboursement_id: z.string(),
    },
    async (params) => {
      if (!isAdmin) return adminOnly('rattacher un dépôt à un remboursement');
      try {
        const depot = await attachDepotToRemboursement(
          { groupId: ctx.groupId, userId: ctx.userId },
          params.depot_id,
          params.remboursement_id,
        );
        return json({ ok: true, depot });
      } catch (err) {
        return serviceError(
          err,
          'Vérifie depot_id (inbox_list_orphan_justifs) et remboursement_id (list_remboursements) : la demande ne doit pas être terminée ni refusée.',
        );
      }
    },
  );

  server.tool(
    'share_depot_to_ecriture',
    'Partage le justif d’un dépôt DÉJÀ rattaché vers une autre écriture (paiement scindé). Additif : n’altère ni le dépôt ni son écriture principale. Trésorier / RG uniquement. Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie { ok: true, copied } (nombre de justifs copiés) ; erreur (isError) si le dépôt n’est pas rattaché.',
    {
      depot_id: z.string(),
      ecriture_id: z.string().describe('Écriture qui reçoit une copie du justif'),
    },
    async (params) => {
      if (!isAdmin) return adminOnly('partager un dépôt vers une écriture');
      try {
        const { copied } = await shareDepotToEcriture(
          { groupId: ctx.groupId },
          params.depot_id,
          params.ecriture_id,
        );
        return json({ ok: true, copied });
      } catch (err) {
        return serviceError(
          err,
          'Vérifie depot_id : il doit être déjà rattaché à une écriture (inbox_link), et ecriture_id (list_ecritures).',
        );
      }
    },
  );
}
