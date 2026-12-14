import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { z } from 'zod';
import { checkIntranetSession } from '@/lib/intranet/client';
import { TYPES_PAIEMENT, lirePaiementsFamilles, type TypePaiement } from '@/lib/intranet/paiements';
import { resteAEncaisser } from '@/lib/intranet/reste-a-encaisser';
import { lireValorisation } from '@/lib/intranet/valorisation';
import { pilotageRecettes } from '@/lib/intranet/pilotage-recettes';
import { rapprocherPaiementsFamilles } from '@/lib/intranet/rapprochement-paiements';
import { chargerDonneesBaloo } from '@/lib/services/paiements-familles-baloo';

// #112 — Intranet SGDF, lecture seule. Ce tool ne lit aucune donnée métier :
// il ouvre la session et dit si elle fonctionne.
export function registerIntranetTools(server: McpServer, ctx?: McpContext) {
  server.tool(
    'intranet_connexion',
    "Se connecte à l'Intranet SGDF (même compte que Comptaweb) et dit si la session fonctionne (groupe, utilisateur). Lecture seule : ne lit aucune donnée métier et n'écrit rien, ni dans l'Intranet ni dans la base. La session est réutilisée jusqu'à expiration. Appel en direct à chaque fois. Renvoie { connecte: true, … } ou, en erreur (isError), { connecte: false, erreur }.",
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
    'intranet_pilotage_valorisation',
    "Lit dans l'Intranet SGDF (pages de pilotage « Calcul du bénévolat valorisé » et « Calcul de la prestation activités », subvention CAF) les deux montants d'une saison, en centimes, avec les éléments du calcul affichés par chaque page (libellé, quantité, montant). Pour la vue annuelle et l'AG. Lecture seule : n'écrit rien dans l'Intranet, ne stocke rien dans Baloo ; aucune donnée sur les enfants. Lu EN DIRECT dans l'Intranet à chaque appel (lent, pas de cache) ; non paginé ; aucun appel Comptaweb. En erreur (isError) : { erreur }.",
    { saison: z.string().min(1).describe('Saison telle qu’affichée par l’Intranet, ex. "2025-2026"') },
    async ({ saison }) => {
      try {
        const res = await lireValorisation(saison);
        return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }, null, 2) }], isError: true };
      }
    },
  );

  server.tool(
    'intranet_reste_a_encaisser',
    "Reste à encaisser par famille pour une saison, lu sur la page « Synthèse des journaux de famille » (Intranet SGDF, Comptabilité) avec « masquer les familles au solde nul » coché. La saison correspond à l'option de la liste déroulante de saison de la page (ex. « 2025-2026 »). Renvoie, par famille, le solde en centimes (statut « du », ou « credit » si la famille est créditrice) et le total dû en centimes (crédits non déduits). Lecture seule : n'écrit rien dans l'Intranet et ne stocke rien dans Baloo. Lu EN DIRECT dans l'Intranet à chaque appel (lent, pas de cache) ; non paginé ; aucun appel Comptaweb. En erreur (isError) : { erreur }.",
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
    'intranet_pilotage_recettes',
    "Chiffre d'affaires des adhésions et dons locaux d'une saison, lus sur les pages de pilotage « Chiffre d'affaire des adhésions » et « Dons locaux » (Intranet SGDF). Renvoie, pour chacun, le total en centimes et le détail par ligne (libellé, montant en centimes). Aucune donnée personnelle (ni enfants, ni donateurs). Lecture seule : n'écrit rien dans l'Intranet et ne stocke rien dans Baloo. Lu EN DIRECT dans l'Intranet à chaque appel (lent, pas de cache) ; non paginé ; aucun appel Comptaweb. En erreur (isError) : { erreur }.",
    { saison: z.string().min(1).describe('Saison telle qu’affichée par l’Intranet, ex. "2025-2026"') },
    async ({ saison }) => {
      try {
        const res = await pilotageRecettes(saison);
        return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }, null, 2) }], isError: true };
      }
    },
  );

  server.tool(
    'intranet_paiements_familles',
    "Lit dans l'Intranet SGDF (Comptabilité > Extraction des paiements, export détaillé) les paiements des familles sur une période, avec les totaux par type. Chaque ligne : date, famille, montant en centimes, type, référence. Types : cheque, ancv, especes, cb_terminal, paiement_en_ligne, ajustement, virement. Lecture seule : n'écrit rien dans l'Intranet, ne stocke rien dans Baloo ; aucune donnée sur les enfants (nom, naissance, adresse, e-mail). Lu EN DIRECT dans l'Intranet à chaque appel (lent, pas de cache) ; non paginé (toutes les lignes de la période) ; aucun appel Comptaweb. En erreur (isError) : { erreur }.",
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

  server.tool(
    'rapprocher_paiements_familles',
    "Rapproche les paiements des familles lus dans l'Intranet (comme `intranet_paiements_familles`) avec ce que Baloo connaît : dépôts de chèques et de chèques-vacances ANCV (somme des paiements d'une remise = montant du dépôt, par numéro de remise si l'export en donne un, sinon par date et montant), dépôts d'espèces, virements reçus (un par un, ligne bancaire de même montant, à ±7 jours). Cartes et paiements en ligne : totaux, comparés aux crédits bancaires dont le libellé est reconnu, sinon « non rapprochable ici ». Par type : éléments rapprochés, paiements déclarés à l'Intranet sans argent trouvé dans Baloo, et argent reçu dans Baloo non déclaré à l'Intranet, avec totaux. Sortie : famille, montant en centimes, date, type. Lecture seule : n'écrit rien dans l'Intranet ni dans Comptaweb, ne stocke rien de l'Intranet. Les paiements sont lus EN DIRECT dans l'Intranet à chaque appel (lent) ; côté Baloo, dépôts et lignes bancaires sont lus dans la base locale (lignes bancaires = copie Comptaweb du dernier sync_run) — aucun appel Comptaweb. Non paginé. En erreur (isError) : { erreur }.",
    {
      start: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Début de période (AAAA-MM-JJ)'),
      end: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fin de période (AAAA-MM-JJ)'),
      type: z.enum(TYPES_PAIEMENT as [TypePaiement, ...TypePaiement[]]).optional().describe('Limiter à un type de paiement'),
    },
    async ({ start, end, type }) => {
      try {
        const intranet = await lirePaiementsFamilles(start, end, type);
        const baloo = await chargerDonneesBaloo(ctx?.groupId ?? '', start, end);
        const res = rapprocherPaiementsFamilles(intranet.paiements, baloo, start, end, type);
        return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }, null, 2) }], isError: true };
      }
    },
  );
}
