import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { PAGING_SHAPE, paginate, listResult, docListe } from '../paging';
import {
  withAutoReLogin,
  listRapprochementBancaire,
  fetchReferentielsCreer,
} from '@/lib/comptaweb';
import { formatAmount } from '@/lib/format';

// NB : seuls les tools de LECTURE sont exposés côté MCP.
// La création/modification d'écritures dans Comptaweb est réservée à l'UI.
//
// Sont portés ici :
//  - cw_list_rapprochement_bancaire (lecture)
//  - cw_referentiels_creer_ecriture (lecture)
export function registerComptawebClientTools(server: McpServer, _ctx: McpContext) {
  void _ctx; // pas utilisé : opérations CW non multi-tenant côté MCP

  server.tool(
    'cw_list_rapprochement_bancaire',
    `Lit la page de rapprochement bancaire de Comptaweb et renvoie les écritures comptables non rapprochées et les écritures bancaires non rapprochées (avec leurs sous-lignes DSP2). Se reconnecte automatiquement à Comptaweb si la session a expiré ; erreur si Comptaweb est injoignable. Lecture seule, n'écrit rien. Items = les écritures bancaires (id, date_operation, intitule, montant, sous_lignes) ; à côté : compte { id, libelle }, ecritures_comptables_non_rapprochees (id, date_ecriture, type, intitule, devise, montant, numero_piece, mode_transaction, tiers), ecritures_comptables_total, ecritures_comptables_has_more — la même fenêtre limit / offset s'applique aux deux listes. ${docListe('comptaweb_live')}`,
    { ...PAGING_SHAPE },
    async ({ limit, offset }) => {
      const data = await withAutoReLogin((cfg) => listRapprochementBancaire(cfg));
      const comptables = data.ecrituresComptables.map((e) => ({
        id: e.id,
        date_ecriture: e.dateEcriture,
        type: e.type,
        intitule: e.intitule,
        devise: e.devise,
        montant: formatAmount(e.montantCentimes),
        montant_centimes: e.montantCentimes,
        numero_piece: e.numeroPiece,
        mode_transaction: e.modeTransaction,
        tiers: e.tiers,
      }));
      const bancaires = data.ecrituresBancaires.map((e) => ({
        id: e.id,
        date_operation: e.dateOperation,
        intitule: e.intitule,
        montant: formatAmount(e.montantCentimes),
        montant_centimes: e.montantCentimes,
        sous_lignes: e.sousLignes.map((sl) => ({
          montant: formatAmount(sl.montantCentimes),
          montant_centimes: sl.montantCentimes,
          commercant: sl.commercant,
        })),
      }));
      // Enveloppe (items, total, limit, offset, has_more) sur les lignes bancaires ;
      // les écritures comptables non rapprochées sont paginées avec la même fenêtre.
      const comptablesPage = paginate(comptables, { limit, offset }, { source: 'comptaweb_live' });
      return listResult(paginate(bancaires, { limit, offset }, { source: 'comptaweb_live' }), {
        compte: { id: data.idCompte, libelle: data.libelleCompte },
        ecritures_comptables_non_rapprochees: comptablesPage.items,
        ecritures_comptables_total: comptablesPage.total,
        ecritures_comptables_has_more: comptablesPage.has_more,
      });
    },
  );

  server.tool(
    'cw_referentiels_creer_ecriture',
    "Renvoie les référentiels nécessaires pour créer une écriture dans Comptaweb (devises, modes de transaction, comptes, tiers, natures, activités, branches). Utile en lecture seule pour debug ou pour connaître les IDs de ventilation. Lu EN DIRECT dans Comptaweb à chaque appel (login + lecture du formulaire de création, lent), non paginé, sans aucune écriture ; erreur si Comptaweb est injoignable. Renvoie un JSON avec une clé par référentiel (depenserecette, devise, modetransaction, comptebancaire, chequier, cartebancaire, carteprocurement, caisse, tierscateg, tiersstructure, nature, activite, brancheprojet).",
    {},
    async () => {
      const refs = await withAutoReLogin((cfg) => fetchReferentielsCreer(cfg));
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              {
                depenserecette: refs.depenserecette,
                devise: refs.devise,
                modetransaction: refs.modetransaction,
                comptebancaire: refs.comptebancaire,
                chequier: refs.chequier,
                cartebancaire: refs.cartebancaire,
                carteprocurement: refs.carteprocurement,
                caisse: refs.caisse,
                tierscateg: refs.tierscateg,
                tiersstructure: refs.tiersstructure,
                nature: refs.nature,
                activite: refs.activite,
                brancheprojet: refs.brancheprojet,
              },
              null,
              2,
            ),
          },
        ],
      };
    },
  );

}
