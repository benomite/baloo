import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, FETCH_ALL, paginate, listResult, docListe } from '../paging';
import {
  createRetraitEspecesAvecMouvement,
  attachRetraitEspecesToEcriture,
  listRetraitsEspecesEnAttente,
} from '@/lib/services/caisse';
import { formatAmount, parseAmount } from '@/lib/format';

// Retraits d'espèces (banque → caisse, #51) : le pendant des dépôts
// (depots-especes.ts). Un retrait est un mouvement de caisse positif de type
// 'retrait', lié au brouillon bancaire « Transfert interne — retrait
// d'espèces » par le n° de pièce qu'ils partagent.
export function registerRetraitsEspecesTools(server: McpServer, ctx: McpContext) {
  const caisseCtx = { groupId: ctx.groupId };
  const json = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }] });

  server.tool(
    'list_retraits_especes',
    `Liste les retraits d'espèces (banque → caisse) pas encore rapprochés d'une écriture banque (seulement ceux-là, pas de filtre) : chaque item est le mouvement de caisse de type retrait (id CAI-…, date, description, amount_cents + \`montant\`). ${docListe()}`,
    { ...PAGING_SHAPE },
    async ({ limit, offset }) => {
      const rows = await listRetraitsEspecesEnAttente(caisseCtx, { limit: FETCH_ALL });
      return listResult(paginate(rows.map((m) => ({ ...m, montant: formatAmount(m.amount_cents) })), { limit, offset }));
    },
  );

  server.tool(
    'create_retrait_especes',
    "Enregistre un retrait d'espèces du compte banque vers la caisse (mouvement caisse positif). Avec `ecriture_id`, le retrait est créé déjà lié au brouillon bancaire « Transfert interne — retrait d'espèces ». Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie le mouvement de caisse créé en JSON (avec `montant`).",
    {
      date_retrait: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Date du retrait (YYYY-MM-DD)'),
      montant: z.string().describe('Montant retiré (ex: "80,00")'),
      description: z.string().optional().describe('Libellé du mouvement caisse (défaut : "Retrait en banque <date>")'),
      notes: z.string().optional(),
      ecriture_id: z.string().optional().describe("ID de l'écriture banque (brouillon transfert interne) à lier"),
    },
    async (params) => {
      const { mouvement } = await createRetraitEspecesAvecMouvement(caisseCtx, {
        date_retrait: params.date_retrait,
        total_amount_cents: parseAmount(params.montant),
        description: params.description ?? null,
        notes: params.notes ?? null,
        ecriture_id: params.ecriture_id ?? null,
      });
      return json({ ...mouvement, montant: formatAmount(mouvement.amount_cents) });
    },
  );

  server.tool(
    'rapprocher_retrait_especes',
    "Lie un retrait d'espèces (mouvement caisse) à l'écriture banque correspondante : même n° de pièce des deux côtés, mouvement marqué 'rapproche'. Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie le mouvement mis à jour en JSON (avec `montant`).",
    {
      mouvement_id: z.string().describe('ID du mouvement caisse de type retrait (CAI-XXX)'),
      ecriture_id: z.string().describe("ID de l'écriture banque (brouillon transfert interne)"),
    },
    async (params) => {
      const mouvement = await attachRetraitEspecesToEcriture(caisseCtx, params.mouvement_id, params.ecriture_id);
      return json({ ...mouvement, montant: formatAmount(mouvement.amount_cents) });
    },
  );
}
