import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { notFoundError, parseAmountArg, toolError } from '../errors';
import { PAGING_SHAPE, paginate, listResult, docListe } from '../paging';
import {
  listCamps,
  createCamp,
  updateCampStatut,
  CAMP_STATUTS,
} from '@/lib/services/camps';
import {
  listAvancesForCamp,
  createAvance,
  cloturerAvance,
  rouvrirAvance,
  AVANCE_MODES,
} from '@/lib/services/camp-avances';
import { getCampBilan } from '@/lib/services/camp-bilan';
import { formatAmount, parseAmount } from '@/lib/format';

export function registerCampsTools(server: McpServer, ctx: McpContext) {
  const campCtx = { groupId: ctx.groupId, scopeUniteIds: ctx.scopeUniteIds ?? null };

  server.tool(
    'list_camps',
    `Liste les camps du groupe : id, nom, statut ('preparation', 'en_cours', 'cloture'), dates, unité et activité associées (ids et noms, référentiels issus de Comptaweb), notes. Filtre statut appliqué avant la pagination. ${docListe()}`,
    {
      statut: z.enum(CAMP_STATUTS).optional().describe("Filtre par statut : 'preparation', 'en_cours' ou 'cloture'."),
      ...PAGING_SHAPE,
    },
    async ({ statut, limit, offset }) => {
      const rows = await listCamps(campCtx);
      const filtered = statut ? rows.filter((c) => c.statut === statut) : rows;
      return listResult(paginate(filtered, { limit, offset }));
    },
  );

  server.tool(
    'create_camp',
    "Crée un nouveau camp (séjour) lié à une unité et une activité (référentiels Comptaweb déjà synchronisés ; aucun appel Comptaweb ici). Écrit dans Baloo uniquement. Renvoie le camp créé en JSON (id CAMP-AAAA-NNN, statut initial, dates, unité, activité).",
    {
      name: z.string().min(1).describe('Nom du camp (ex: "Camp été Castors 2026").'),
      unite_id: z.string().describe("ID de l'unité concernée (cf. list_unites)."),
      activite_id: z.string().describe("ID de l'activité Comptaweb (cf. list_activites)."),
      date_debut: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Date de début (YYYY-MM-DD).'),
      date_fin: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Date de fin (YYYY-MM-DD).'),
      notes: z.string().optional(),
    },
    async (params) => {
      const camp = await createCamp(
        { groupId: ctx.groupId },
        {
          name: params.name,
          unite_id: params.unite_id,
          activite_id: params.activite_id,
          date_debut: params.date_debut ?? null,
          date_fin: params.date_fin ?? null,
          notes: params.notes ?? null,
        },
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(camp, null, 2),
          },
        ],
      };
    },
  );

  server.tool(
    'update_camp',
    "Met à jour le statut d'un camp (ordre habituel 'preparation' → 'en_cours' → 'cloture', mais n'importe quel statut valide est accepté, sans contrôle d'ordre ni vérification de bilan). Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie un texte de confirmation ; erreur (isError) si le camp est inconnu (cf. list_camps).",
    {
      id: z.string().describe("ID du camp (ex: 'CAMP-2026-001')."),
      statut: z.enum(CAMP_STATUTS).describe("Nouveau statut du camp."),
    },
    async ({ id, statut }) => {
      const res = await updateCampStatut(campCtx, id, statut);
      if (!res.ok) {
        return toolError(res.error ?? 'Mise à jour impossible.', "Vérifie l'id du camp (list_camps) et que le statut est l'un de preparation, en_cours, cloture.");
      }
      return { content: [{ type: 'text' as const, text: `Camp ${id} mis à jour → statut '${statut}'.` }] };
    },
  );

  server.tool(
    'bilan_camp',
    "Bilan de fin de camp (JSON non paginé) : `camp`, `resultat` (recettes, dépenses, résultat, tickets en attente, résultat projeté), `a_finir` (compteurs avant clôture), `justificatifs` (manquants / couverts par remboursement / non attendus), `depots_lies_a_rien` (tickets déposés rattachés à aucune écriture), `budget_vs_realise` par poste, `totaux_budget` et toutes les `ecritures` du camp (liste complète). Calculé à cet appel sur les écritures de Baloo (miroirs = dernier sync_run), aucun appel Comptaweb ; lecture seule. Erreur si le camp est inconnu (cf. list_camps).",
    {
      camp_id: z.string().describe("ID du camp (ex: 'CAMP-2026-001')."),
    },
    async ({ camp_id }) => {
      const b = await getCampBilan(campCtx, camp_id);
      if (!b) return notFoundError('Camp', camp_id, 'list_camps');
      const ticketsNonRattaches = b.depotsOrphelins.filter((d) => d.statut === 'a_traiter');
      const ligneEcriture = (e: (typeof b.ecritures)[number]) => ({
        id: e.id,
        date: e.date_ecriture,
        description: e.description,
        type: e.type,
        montant: formatAmount(e.amount_cents),
        categorie: e.category_name,
        justificatif: Boolean(e.has_justificatif),
        remboursement_id: e.remboursement_id,
      });

      const result = {
        camp: {
          id: b.camp.id,
          name: b.camp.name,
          statut: b.camp.statut,
          unite: b.camp.unite_name,
          activite: b.camp.activite_name,
          dates: [b.camp.date_debut, b.camp.date_fin].filter(Boolean).join(' → ') || null,
        },
        resultat: {
          recettes: formatAmount(b.resultat.recettesCents),
          depenses: formatAmount(b.resultat.depensesCents),
          resultat: formatAmount(b.resultat.resultatCents),
          tickets_en_attente: formatAmount(b.resultat.depotsEnAttenteCents),
          resultat_projete: formatAmount(b.resultat.resultatProjeteCents),
        },
        a_finir: {
          justifs_manquants: b.justifs.manquants.length,
          tickets_non_rattaches: ticketsNonRattaches.length,
          avances_en_circulation: b.avancesEnCirculation.length,
          ecritures_activite_sans_unite: b.sansUniteCount,
          depots_groupe_sans_imputation: b.depotsSansImputationCount,
        },
        justificatifs: {
          manquants: b.justifs.manquants.map(ligneEcriture),
          couverts_par_remboursement: b.justifs.couvertsParRemboursement.map(ligneEcriture),
          non_attendus: b.justifs.nonAttendus.map(ligneEcriture),
        },
        depots_lies_a_rien: b.depotsOrphelins.map((d) => ({
          id: d.id,
          titre: d.titre,
          statut: d.statut,
          montant: d.amount_cents == null ? null : formatAmount(d.amount_cents),
          date_estimee: d.date_estimee,
          categorie: d.category_name,
          deposant: d.submitter_name,
          motif_rejet: d.motif_rejet,
        })),
        // `depense` est le brut, `rembourse` les recettes imputées au MÊME
        // poste (caution rendue…), `cout_reel` la différence — c'est elle
        // qui se compare au budget.
        budget_vs_realise: b.rows.postes.map((p) => ({
          poste: p.categoryName,
          budget: formatAmount(p.budgetCents),
          depense: formatAmount(p.depenseCents),
          rembourse: formatAmount(p.recettesCents),
          cout_reel: formatAmount(p.netCents),
          ecart: formatAmount(p.budgetCents - p.netCents),
        })),
        totaux_budget: {
          budget_depenses: formatAmount(b.rows.totalBudgetDepensesCents),
          depenses_brutes: formatAmount(b.rows.totalDepenseCents),
          rembourse_sur_postes: formatAmount(b.rows.totalDepenseCents - b.rows.totalNetCents),
          cout_reel_depenses: formatAmount(b.rows.totalNetCents),
          budget_recettes: formatAmount(b.rows.totalBudgetRecettesCents),
          recettes_encaissees: formatAmount(b.rows.recettesEncaisseesCents),
        },
        ecritures: b.ecritures.map(ligneEcriture),
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    'list_avances_camp',
    `Liste les avances de trésorerie versées pour un camp (bénéficiaire, montant, mode, dates, statut, montant rendu), avec à côté de la page un \`summary\` (totalVerse, enCirculation, totalRendu, consomme, enCoursCount) calculé sur TOUTES les avances du camp. ${docListe()} Erreur si le camp est inconnu (cf. list_camps).`,
    {
      camp_id: z.string().describe("ID du camp."),
      ...PAGING_SHAPE,
    },
    async ({ camp_id, limit, offset }) => {
      const data = await listAvancesForCamp(campCtx, camp_id);
      if (!data) return notFoundError('Camp', camp_id, 'list_camps');
      const items = data.avances.map((a) => ({
        ...a,
        montant: formatAmount(a.montant_cents),
        montant_rendu: a.montant_rendu_cents != null ? formatAmount(a.montant_rendu_cents) : null,
      }));
      const result = {
        ...paginate(items, { limit, offset }),
        // Le résumé porte sur toutes les avances du camp, pas sur la page.
        summary: {
          totalVerse: formatAmount(data.summary.totalVerseCents),
          enCirculation: formatAmount(data.summary.enCirculationCents),
          totalRendu: formatAmount(data.summary.totalRenduCents),
          consomme: formatAmount(data.summary.consommeCents),
          enCoursCount: data.summary.enCoursCount,
        },
      };
      return { content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }] };
    },
  );

  server.tool(
    'create_avance_camp',
    "Enregistre une avance de trésorerie versée à un chef pour un camp. L'avance est un transfert (pas une dépense du camp) — les tickets de dépenses sont traités séparément. Écrit dans Baloo uniquement (aucune écriture bancaire créée, aucun appel Comptaweb ; ecriture_id n'est qu'un lien de traçabilité). Renvoie un texte de confirmation (montant, bénéficiaire, camp) ; erreur (isError) si le camp est inconnu.",
    {
      camp_id: z.string().describe("ID du camp concerné."),
      beneficiaire: z.string().min(1).describe('Nom du bénéficiaire (chef ou responsable).'),
      montant: z.string().describe("Montant de l'avance en format français, ex: '150,00' ou '1 200'."),
      mode: z.enum(AVANCE_MODES).describe("Mode de versement : 'virement' ou 'especes'."),
      date_versement: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Date de versement (YYYY-MM-DD).'),
      ecriture_id: z.string().optional().describe("ID de l'écriture du virement (traçabilité, optionnel)."),
      notes: z.string().optional(),
    },
    async (params) => {
      const parsed = parseAmountArg('montant', params.montant, parseAmount);
      if ('error' in parsed) return parsed.error;
      const montant_cents = parsed.cents;
      const res = await createAvance(
        campCtx,
        {
          camp_id: params.camp_id,
          beneficiaire: params.beneficiaire,
          montant_cents,
          mode: params.mode,
          date_versement: params.date_versement ?? null,
          ecriture_id: params.ecriture_id ?? null,
          notes: params.notes ?? null,
        },
      );
      if (!res.ok) {
        return toolError(res.error ?? 'Création impossible.', 'Vérifie camp_id (list_camps) et les autres arguments (montant, mode, ecriture_id).');
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: `Avance de ${formatAmount(montant_cents)} créée pour ${params.beneficiaire} (camp ${params.camp_id}).`,
          },
        ],
      };
    },
  );

  server.tool(
    'cloturer_avance_camp',
    "Clôture une avance de trésorerie en enregistrant le montant rendu par le bénéficiaire. La différence (avance − rendu) représente les dépenses consommées. Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie un texte de confirmation ; erreur (isError) si l'avance est inconnue, déjà clôturée, ou si le montant rendu dépasse l'avance.",
    {
      id: z.string().describe("ID de l'avance à clôturer."),
      montant_rendu: z.string().describe("Montant rendu par le bénéficiaire en format français, ex: '42,50'. Mettre '0' ou '0,00' si rien n'est rendu."),
    },
    async ({ id, montant_rendu }) => {
      const parsed = parseAmountArg('montant_rendu', montant_rendu === '' ? '0' : montant_rendu, parseAmount);
      if ('error' in parsed) return parsed.error;
      const rendu_cents = parsed.cents;
      const res = await cloturerAvance(campCtx, id, rendu_cents);
      if (!res.ok) {
        return toolError(res.error ?? 'Clôture impossible.', "Vérifie l'id de l'avance (list_avances_camp) et que le montant rendu ne dépasse pas l'avance.");
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: `Avance ${id} clôturée. Rendu : ${formatAmount(rendu_cents)}.`,
          },
        ],
      };
    },
  );

  server.tool(
    'rouvrir_avance_camp',
    "Rouvre une avance de trésorerie clôturée par erreur (remet le statut à 'versee', efface le montant rendu). Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie un texte de confirmation ; erreur (isError) si l'avance est inconnue ou pas clôturée.",
    {
      id: z.string().describe("ID de l'avance à rouvrir."),
    },
    async ({ id }) => {
      const res = await rouvrirAvance(campCtx, id);
      if (!res.ok) {
        return toolError(res.error ?? 'Réouverture impossible.', "Vérifie l'id de l'avance avec list_avances_camp : seule une avance clôturée peut être rouverte.");
      }
      return { content: [{ type: 'text' as const, text: `Avance ${id} rouverte (statut 'versee').` }] };
    },
  );
}
