import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { getDb } from '../../db';
import { resolveProductionAppUrl, sendRelanceJustificatif } from '@/lib/services/relances';

export function registerRelanceTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'send_relance_justificatif',
    "Envoie par email une relance « justificatif manquant » pour une écriture (trésorier / RG uniquement). Le lien du mail pointe vers l'URL de production de l'app.",
    {
      ecriture_id: z.string().min(1).describe("ID de l'écriture sans justificatif"),
      destinataire: z.string().describe('Email du destinataire de la relance'),
      message: z.string().optional().describe('Message personnalisé ajouté au mail'),
    },
    async ({ ecriture_id, destinataire, message }) => {
      try {
        const user = await getDb()
          .prepare('SELECT nom_affichage FROM users WHERE id = ?')
          .get<{ nom_affichage: string | null }>(ctx.userId);
        const res = await sendRelanceJustificatif(
          { groupId: ctx.groupId, role: ctx.role, inviterName: user?.nom_affichage ?? null },
          {
            ecritureId: ecriture_id,
            destinataire,
            message: message ?? null,
            appUrl: resolveProductionAppUrl(),
          },
        );
        return { content: [{ type: 'text' as const, text: `Relance envoyée à ${res.destinataire}.` }] };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
        };
      }
    },
  );
}
