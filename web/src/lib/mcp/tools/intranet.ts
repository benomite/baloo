import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { z } from 'zod';
import { connecterIntranet } from '@/lib/intranet/client';
import { IntranetLoginError } from '@/lib/intranet/auth';
import { TYPES_PAIEMENT, lirePaiementsFamilles, type TypePaiement } from '@/lib/intranet/paiements';
import { resteAEncaisser } from '@/lib/intranet/reste-a-encaisser';
import { lireValorisation } from '@/lib/intranet/valorisation';
import { pilotageRecettes } from '@/lib/intranet/pilotage-recettes';
import { rapprocherPaiementsFamilles } from '@/lib/intranet/rapprochement-paiements';
import { chargerDonneesBaloo } from '@/lib/services/paiements-familles-baloo';
import type { LigneFamille } from '@/lib/intranet/reste-a-encaisser';
import {
  MODES_DECLARATION,
  chargerCorrections,
  construireDeclarations,
  corrigerDeclaration,
  declarerPaiement,
  ecarterDeclaration,
  periodeSaison,
} from '@/lib/services/declarations-intranet';

// #112 — Intranet SGDF, lecture seule. Ce tool ne lit aucune donnée métier :
// il ouvre la session et dit si elle fonctionne.
export function registerIntranetTools(server: McpServer, ctx?: McpContext) {
  server.tool(
    'intranet_connexion',
    "Se connecte à l'Intranet SGDF (même compte que Comptaweb) et dit si la session fonctionne (groupe, utilisateur). Lecture seule : ne lit aucune donnée métier et n'écrit rien, ni dans l'Intranet ni dans la base ; seule la session (cookie) est gardée sur le serveur et réutilisée jusqu'à expiration. Appel en direct à chaque fois. Si auth.sgdf.fr demande un code de double authentification (raison `code_demande`), demande le code à l'utilisateur et relance avec `code` dans les 10 minutes. `cookie` : réutilise une session ouverte dans un navigateur (en-tête Cookie d'une page intranet.sgdf.fr), vérifiée avant d'être gardée. Renvoie { connecte: true, groupe, utilisateur, identite_note, pages } (groupe / utilisateur à null quand l'en-tête de l'accueil ne les montre pas aux sélecteurs connus : `identite_note` le dit, la session est quand même ouverte) ou, en erreur (isError), { connecte: false, raison, etape, erreur } ; raison : identifiants_refuses, code_demande, action_demandee (à faire dans un navigateur), page_changee (le client doit être adapté), session_invalide (cookie refusé), injoignable. `pages` : relevé des chemins de pages lus par Baloo, comparés au menu de l'accueil (page, chemin, statut ok / a_corriger / absente_du_menu, chemins_menu) — une page `a_corriger` fera échouer ses outils avec « page introuvable » tant que son chemin n'est pas corrigé dans le code.",
    {
      code: z.string().min(1).optional().describe('Code de double authentification demandé par auth.sgdf.fr'),
      cookie: z.string().min(1).optional().describe("En-tête Cookie d'une session Intranet ouverte dans un navigateur"),
    },
    async (input) => {
      try {
        const id = await connecterIntranet({ code: input?.code, cookie: input?.cookie });
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ connecte: true, ...id }, null, 2) }],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const detail =
          err instanceof IntranetLoginError ? { raison: err.raison, etape: err.etape } : {};
        return {
          content: [{ type: 'text' as const, text: JSON.stringify({ connecte: false, ...detail, erreur: message }, null, 2) }],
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
    "Reste à encaisser par famille pour une saison, lu sur la page « Synthèse des journaux de famille » (Intranet SGDF, Comptabilité) avec « masquer les familles au solde nul » coché. La saison est cherchée dans la liste déroulante de la page par ses années (« 2025-2026 », « 2025/2026 », « Saison 2025 - 2026 », « 2025-26 » désignent la même) ; sans liste de saison, la période 1/09 → 31/08 va dans les champs de dates ; sans liste de saison ni champs de dates, la page montre la saison courante et se lit telle quelle (une autre saison est refusée) ; si une liste de saison existe sans la saison demandée, l'erreur cite les options lues. Renvoie, par famille, le solde en centimes (statut « du », ou « credit » si la famille est créditrice) et le total dû en centimes (crédits non déduits). Lecture seule : n'écrit rien dans l'Intranet et ne stocke rien dans Baloo. Lu EN DIRECT dans l'Intranet à chaque appel (lent, pas de cache) ; non paginé ; aucun appel Comptaweb. En erreur (isError) : { erreur }.",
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
    "Lit dans l'Intranet SGDF (Comptabilité > Extraction des paiements, export détaillé) les paiements des familles sur une période, avec les totaux par type. Chaque ligne : date, famille, montant en centimes, type, référence. Types : cheque, ancv, especes, cb_terminal, paiement_en_ligne, ajustement, virement. Lecture seule : n'écrit rien dans l'Intranet, ne stocke rien dans Baloo ; aucune donnée sur les enfants (nom, naissance, adresse, e-mail). Lu EN DIRECT dans l'Intranet à chaque appel (lent, pas de cache) ; non paginé (toutes les lignes de la période) ; aucun appel Comptaweb. L'export est obtenu comme dans un navigateur (dates, « Rechercher », puis clic d'export) ; si l'Intranet renvoie une page au lieu du fichier, l'erreur dit laquelle (connexion, erreur, page réaffichée, messages). En erreur (isError) : { erreur }.",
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

  const ok = (res: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] });
  const ko = (err: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify({ erreur: err instanceof Error ? err.message : String(err) }, null, 2) }],
    isError: true,
  });
  const SOURCES = ['depot_cheques', 'depot_ancv', 'depot_especes', 'ligne_bancaire'] as const;

  server.tool(
    'intranet_proposer_declarations',
    "Propose les paiements de familles à déclarer dans l'Intranet SGDF pour une saison : l'argent reçu côté Baloo (dépôts de chèques, de chèques-vacances ANCV, d'espèces ; crédits bancaires de type virement, une recette ventilée comptant pour son total : écritures d'un même groupe de ventilation, d'une même écriture Comptaweb ou d'une même ligne bancaire ; les crédits HelloAsso / Lemonway sont des paiements en ligne, déjà dans l'Intranet) pour lequel l'Intranet n'a aucun paiement correspondant (même rapprochement que `rapprocher_paiements_familles`, les éléments déjà rapprochés ne sont pas proposés). Chaque proposition : famille (null si inconnue : une remise peut couvrir plusieurs familles), montant en centimes, mode (online / cheque / ancv / especes / virement), date, élément Baloo d'origine (source + source_id ; pour une recette ventilée, la première écriture du groupe), statut (`proposed`) et `raison` (montant, nom de famille reconnu dans le libellé, reste dû par la famille). Les corrections faites par `intranet_corriger_declaration` sont appliquées ; les propositions écartées par `intranet_ecarter_declaration` ne reviennent pas (comptées dans `ecartees`). N'envoie RIEN à l'Intranet. Lit EN DIRECT dans l'Intranet les paiements et le reste à encaisser (lent ; si le reste à encaisser est illisible, les propositions sortent sans lui, `avertissement` le dit) ; dépôts et lignes bancaires viennent de la base Baloo, aucun appel Comptaweb. Seuls famille, montant, date et type de l'Intranet servent au calcul, rien n'en est stocké. Non paginé. En erreur (isError) : { erreur }.",
    { saison: z.string().min(1).describe('Saison, ex. "2025-2026" (septembre 2025 à août 2026)') },
    async ({ saison }) => {
      try {
        const { du, au } = periodeSaison(saison);
        const groupId = ctx?.groupId ?? '';
        const intranet = await lirePaiementsFamilles(du, au);
        const baloo = await chargerDonneesBaloo(groupId, du, au);
        let restes: LigneFamille[] = [];
        let avertissement: string | undefined;
        try {
          restes = (await resteAEncaisser(saison)).familles;
        } catch (e) {
          avertissement = `Reste à encaisser illisible (${e instanceof Error ? e.message : String(e)}) : propositions sans ce critère.`;
        }
        const corrections = await chargerCorrections(groupId);
        const { declarations, ecartees } = construireDeclarations(intranet.paiements, baloo, du, au, restes, corrections);
        return ok({ saison, du, au, declarations, total: declarations.length, ecartees, ...(avertissement ? { avertissement } : {}) });
      } catch (err) {
        return ko(err);
      }
    },
  );

  server.tool(
    'intranet_corriger_declaration',
    "Corrige une proposition de `intranet_proposer_declarations` (famille, montant en centimes, mode, date) ; seuls les champs donnés changent. La correction est gardée dans Baloo et réappliquée aux appels suivants ; corriger une proposition écartée la remet en jeu. Identifie la proposition par `source` + `source_id` (tels que rendus par la proposition). N'écrit rien dans l'Intranet ni dans Comptaweb. Refusé si la proposition est déjà `declared`. En erreur (isError) : { erreur }.",
    {
      source: z.enum(SOURCES).describe('Élément Baloo d’origine'),
      source_id: z.string().min(1),
      part: z.number().int().min(0).optional().describe('Rang de la déclaration dans la remise (0 = la première, défaut). Une remise peut couvrir plusieurs familles : une partie supplémentaire (1, 2…) demande famille et montant.'),
      famille: z.string().min(1).optional(),
      montant_centimes: z.number().int().positive().optional(),
      mode: z.enum(MODES_DECLARATION).optional(),
      date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('AAAA-MM-JJ'),
    },
    async ({ source, source_id, part, famille, montant_centimes, mode, date }) => {
      try {
        await corrigerDeclaration(ctx?.groupId ?? '', source, source_id, { famille, montant_centimes, mode, date }, part ?? 0);
        return ok({ ok: true, source, source_id, part: part ?? 0, statut: 'proposed' });
      } catch (err) {
        return ko(err);
      }
    },
  );

  server.tool(
    'intranet_ecarter_declaration',
    "Écarte une proposition de `intranet_proposer_declarations` : elle ne revient pas aux appels suivants (statut `discarded`, gardé dans Baloo, les corrections déjà faites sont conservées). `intranet_corriger_declaration` la remet en jeu. N'écrit rien dans l'Intranet ni dans Comptaweb. Refusé si la proposition est déjà `declared`. En erreur (isError) : { erreur }.",
    { source: z.enum(SOURCES), source_id: z.string().min(1), part: z.number().int().min(0).optional() },
    async ({ source, source_id, part }) => {
      try {
        await ecarterDeclaration(ctx?.groupId ?? '', source, source_id, part ?? 0);
        return ok({ ok: true, source, source_id, part: part ?? 0, statut: 'discarded' });
      } catch (err) {
        return ko(err);
      }
    },
  );

  server.tool(
    'intranet_declarer_paiement',
    "Déclare dans l'Intranet SGDF (« Enregistrer un règlement de famille ») une proposition de `intranet_proposer_declarations`, identifiée par `source` + `source_id` + `saison`. SANS `confirmer: true` : renvoie seulement le dry run (exactement ce qui sera saisi) et un `jeton` (empreinte de ce dry run), et n'envoie RIEN. Avec `confirmer: true` ET ce `jeton` : envoie (sans jeton, ou si la proposition a changé depuis le dry run, refus et rien n'est envoyé) la déclaration ; si l'Intranet l'accepte, la proposition passe à `declared` dans Baloo (la redéclarer est refusé) ; sinon erreur claire et rien n'est enregistré dans Baloo. Une seule proposition par appel, jamais en lot. Écriture dans l'Intranet : seul le bouton d'enregistrement du règlement est admis, uniquement sur confirmation. Refusé si la famille est inconnue (la corriger d'abord). En erreur (isError) : { erreur }.",
    {
      source: z.enum(SOURCES),
      source_id: z.string().min(1),
      part: z.number().int().min(0).optional().describe('Rang de la déclaration dans la remise (défaut 0)'),
      saison: z.string().min(1).describe('Saison de la proposition, ex. "2025-2026"'),
      confirmer: z.boolean().optional().describe('true = envoyer réellement ; absent/false = dry run'),
      jeton: z.string().optional().describe('Jeton rendu par le dry run, obligatoire avec confirmer: true'),
    },
    async ({ source, source_id, part, saison, confirmer, jeton }) => {
      try {
        const groupId = ctx?.groupId ?? '';
        const res = await declarerPaiement(
          { groupId, source, sourceId: source_id, part: part ?? 0, confirmer: confirmer === true, jeton },
          {
            trouverProposition: async () => {
              const { du, au } = periodeSaison(saison);
              const intranet = await lirePaiementsFamilles(du, au);
              const baloo = await chargerDonneesBaloo(groupId, du, au);
              let restes: LigneFamille[] = [];
              try {
                restes = (await resteAEncaisser(saison)).familles;
              } catch {
                // sans reste à encaisser, la proposition reste valable
              }
              const { declarations } = construireDeclarations(
                intranet.paiements,
                baloo,
                du,
                au,
                restes,
                await chargerCorrections(groupId),
              );
              return declarations.find((d) => d.source === source && d.source_id === source_id && d.part === (part ?? 0)) ?? null;
            },
          },
        );
        return ok(res);
      } catch (err) {
        return ko(err);
      }
    },
  );
}
