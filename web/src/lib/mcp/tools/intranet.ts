import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { z } from 'zod';
import { checkIntranetSession } from '@/lib/intranet/client';
import { TYPES_PAIEMENT, lirePaiementsFamilles, type TypePaiement } from '@/lib/intranet/paiements';
import { resteAEncaisser } from '@/lib/intranet/reste-a-encaisser';

// #112 — Intranet SGDF, lecture seule. Ce tool ne lit aucune donnée métier :
// il ouvre la session et dit si elle fonctionne.
export function registerIntranetTools(server: McpServer, _ctx?: McpContext) {
  server.tool(
    'intranet_connexion',
    "Se connecte à l'Intranet SGDF (même compte que Comptaweb) et dit si la session fonctionne (groupe, utilisateur). Lecture seule : ne lit aucune donnée métier et n'écrit rien, ni dans l'Intranet ni dans la base. La session est réutilisée jusqu'à expiration.",
    {},
    async () => {
      try {
        const id = await checkIntranetSession();
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ connecte: true, ...id }, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ connecte: false, erreur: message }, null, 2) }],
          isError: true,
        };
      }
    },
  );

  server.tool(
    'intranet_reste_a_encaisser',
    "Reste à encaisser par famille pour une saison, lu sur la page « Synthèse des journaux de famille » (Intranet SGDF, Comptabilité) avec « masquer les familles au solde nul » coché. La saison correspond à l'option de la liste déroulante de saison de la page (ex. « 2025-2026 »). Renvoie, par famille, le solde en centimes (statut « du », ou « credit » si la famille est créditrice) et le total dû en centimes (crédits non déduits). Lecture seule : n'écrit rien dans l'Intranet et ne stocke rien dans Baloo.",
    { saison: z.string().min(1).describe('Saison telle qu’affichée par l’Intranet, ex. "2025-2026"') },
    async ({ saison }) => {
      try {
        const res = await resteAEncaisser(saison);
        return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }, null, 2) }], isError: true };
      }
    },
  );

  server.tool(
    'intranet_paiements_familles',
    "Lit dans l'Intranet SGDF (Comptabilité > Extraction des paiements, export détaillé) les paiements des familles sur une période, avec les totaux par type. Chaque ligne : date, famille, montant en centimes, type, référence. Types : cheque, ancv, especes, cb_terminal, paiement_en_ligne, ajustement, virement. Lecture seule : n'écrit rien dans l'Intranet, ne stocke rien dans Baloo ; aucune donnée sur les enfants (nom, naissance, adresse, e-mail).",
    {
      start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Début de période (AAAA-MM-JJ)'),
      end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fin de période (AAAA-MM-JJ)'),
      type: z.enum(TYPES_PAIEMENT as [TypePaiement, ...TypePaiement[]]).optional().describe('Filtre sur un type de paiement'),
    },
    async ({ start, end, type }) => {
      try {
        const res = await lirePaiementsFamilles(start, end, type);
        return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }, null, 2) }], isError: true };
      }
    },
  );
}
