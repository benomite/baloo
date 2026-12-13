import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import {
  rejectDepot,
  updateDepot,
  getDepot,
  canEditDepot,
  attachDepotToRemboursement,
  shareDepotToEcriture,
} from '@/lib/services/depots';
import { parseAmount } from '@/lib/format';

// Parité MCP ↔ app (ADR-038) pour les dépôts de justificatifs : mêmes
// services et mêmes rôles que `lib/actions/depots.ts`. Le rejet n'envoie
// aucun email dans l'app (motif stocké dans `motif_rejet`) : idem ici.
const ADMIN_ROLES = ['tresorier', 'RG'];
const SUBMIT_ROLES = ['tresorier', 'RG', 'chef', 'membre', 'equipier', 'parent'];

const json = (data: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
});
const refus = (error: string) => json({ ok: false, error });
const messageOf = (err: unknown) => (err instanceof Error ? err.message : String(err));

export function registerDepotsTools(server: McpServer, ctx: McpContext) {
  const isAdmin = ADMIN_ROLES.includes(ctx.role);
  const adminOnly = 'Action réservée aux trésoriers / RG.';

  server.tool(
    'reject_depot',
    'Rejette un dépôt de justificatif « à traiter ». Motif obligatoire (stocké dans motif_rejet, comme dans l’app). Trésorier / RG uniquement.',
    {
      depot_id: z.string(),
      motif: z.string().describe('Motif du rejet (obligatoire)'),
    },
    async (params) => {
      if (!isAdmin) return refus(adminOnly);
      const motif = params.motif?.trim() ?? '';
      if (!params.depot_id || !motif) return refus('Motif obligatoire.');
      try {
        const depot = await rejectDepot({ groupId: ctx.groupId }, params.depot_id, motif);
        return json({ ok: true, depot });
      } catch (err) {
        return refus(messageOf(err));
      }
    },
  );

  server.tool(
    'update_depot',
    'Modifie un dépôt « à traiter » (titre, description, imputation, montant…). Trésorier / RG : tout dépôt ; autres rôles : leurs propres dépôts. Ne touche ni au statut ni aux liens.',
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
      if (!isAdmin && !SUBMIT_ROLES.includes(ctx.role)) return refus('Rôle non autorisé.');
      const titre = params.titre?.trim() ?? '';
      if (!params.depot_id || !titre) return refus('Titre obligatoire.');
      if (!isAdmin) {
        const existing = await getDepot({ groupId: ctx.groupId }, params.depot_id);
        if (!existing || !canEditDepot(existing, { userId: ctx.userId, isAdmin })) {
          return refus('Dépôt introuvable ou non modifiable.');
        }
      }
      let amount_cents: number | null = null;
      const amountRaw = params.montant?.trim();
      if (amountRaw) {
        try {
          amount_cents = parseAmount(amountRaw);
        } catch {
          return refus(`Montant invalide : "${amountRaw}". Utilise le format 12,50.`);
        }
      }
      try {
        const depot = await updateDepot({ groupId: ctx.groupId }, params.depot_id, {
          titre,
          description: params.description?.trim() || null,
          category_id: params.category_id || null,
          unite_id: params.unite_id || null,
          amount_cents,
          date_estimee: params.date_estimee || null,
          carte_id: params.carte_id || null,
          activite_id: params.activite_id || null,
        });
        return json({ ok: true, depot });
      } catch (err) {
        return refus(messageOf(err));
      }
    },
  );

  server.tool(
    'attach_depot_to_remboursement',
    'Rattache un dépôt « à traiter » à une demande de remboursement (ses fichiers deviennent des justifs de la demande). Refusé si la demande est terminée ou refusée. Trésorier / RG uniquement.',
    {
      depot_id: z.string(),
      remboursement_id: z.string(),
    },
    async (params) => {
      if (!isAdmin) return refus(adminOnly);
      try {
        const depot = await attachDepotToRemboursement(
          { groupId: ctx.groupId },
          params.depot_id,
          params.remboursement_id,
        );
        return json({ ok: true, depot });
      } catch (err) {
        return refus(messageOf(err));
      }
    },
  );

  server.tool(
    'share_depot_to_ecriture',
    'Partage le justif d’un dépôt DÉJÀ rattaché vers une autre écriture (paiement scindé). Additif : n’altère ni le dépôt ni son écriture principale. Trésorier / RG uniquement.',
    {
      depot_id: z.string(),
      ecriture_id: z.string().describe('Écriture qui reçoit une copie du justif'),
    },
    async (params) => {
      if (!isAdmin) return refus(adminOnly);
      try {
        const { copied } = await shareDepotToEcriture(
          { groupId: ctx.groupId },
          params.depot_id,
          params.ecriture_id,
        );
        return json({ ok: true, copied });
      } catch (err) {
        return refus(messageOf(err));
      }
    },
  );
}
