import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { notFoundError } from '../errors';
import { getGroupe, updateGroupe } from '@/lib/services/groupes';

export function registerGroupeTools(server: McpServer, ctx: McpContext) {
  server.tool('get_groupe', "Renvoie en JSON la fiche du groupe courant (nom, territoire, adresse, email de contact, IBAN principal, taux_km_millicents, dernier_exercice_clos, notes) telle qu'enregistrée dans Baloo, lue à cet appel ; aucun appel Comptaweb ; lecture seule.", {}, async () => {
    const row = await getGroupe({ groupId: ctx.groupId });
    return { content: [{ type: 'text' as const, text: JSON.stringify(row, null, 2) }] };
  });

  server.tool(
    'update_groupe',
    "Met à jour la fiche du groupe courant dans Baloo (nom, territoire, adresse, email, IBAN principal, taux kilométrique, dernier exercice clos, notes) ; seuls les champs fournis changent. Aucun appel Comptaweb. Attention : dernier_exercice_clos change ce que Baloo lit et écrit pour cet exercice. Renvoie un texte de confirmation.",
    {
      nom: z.string().optional(),
      territoire: z.string().nullable().optional(),
      adresse: z.string().nullable().optional(),
      email_contact: z.string().nullable().optional(),
      iban_principal: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
      taux_km: z
        .number()
        .positive()
        .optional()
        .describe(
          "Taux kilométrique en euros par km (ex: 0.354). Converti en millièmes d'euro en interne (même conversion que /admin/parametres).",
        ),
      dernier_exercice_clos: z
        .string()
        .regex(/^\d{4}-\d{4}$/)
        .nullable()
        .optional()
        .describe(
          "Dernier exercice comptable déclaré clos (ex: '2025-2026'). Baloo cesse alors d'y lire et d'y écrire. null rouvre l'exercice.",
        ),
    },
    async (params) => {
      const { taux_km, ...rest } = params;
      const patch: Parameters<typeof updateGroupe>[1] = { ...rest };
      if (taux_km !== undefined) {
        patch.taux_km_millicents = Math.round(taux_km * 1000);
      }
      const updated = await updateGroupe({ groupId: ctx.groupId }, patch);
      if (!updated) {
        return notFoundError('Groupe', ctx.groupId, 'get_groupe');
      }
      return { content: [{ type: 'text' as const, text: `Groupe ${updated.id} mis à jour.` }] };
    },
  );
}
