import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { notFoundError } from '../errors';
import { PAGING_SHAPE, paginate, listResult, docListe } from '../paging';
import {
  listComptesBancaires,
  createCompteBancaire,
  updateCompteBancaire,
  COMPTE_TYPES,
  COMPTE_STATUTS,
} from '@/lib/services/comptes';

import { parseAmount } from '@/lib/format';

const SOLDE_OUVERTURE = z
  .string()
  .describe("Solde d'ouverture du compte, au format \"1234,56\" (base du solde calculé par soldes_comptes)");
const DATE_OUVERTURE = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .describe("Date du solde d'ouverture (AAAA-MM-JJ) : les mouvements de ce jour et suivants s'y ajoutent");

const TYPE_ENUM = z.enum(COMPTE_TYPES);
const STATUT_ENUM = z.enum(COMPTE_STATUTS);

export function registerCompteTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'list_comptes_bancaires',
    `Liste les comptes bancaires du groupe (comptes courants, livrets, caisses) : id, code, nom, banque, iban, bic, type_compte, comptaweb_id, statut, dates d'ouverture / fermeture, notes. Sans filtre statut, seuls les comptes 'actif' sont listés. Ne donne pas les soldes. ${docListe()}`,
    { statut: STATUT_ENUM.optional(), ...PAGING_SHAPE },
    async (params) => {
      const rows = await listComptesBancaires({ groupId: ctx.groupId }, { statut: params.statut });
      return listResult(paginate(rows, params));
    },
  );

  server.tool(
    'create_compte_bancaire',
    "Ajoute un compte bancaire, livret ou caisse au groupe (écriture dans Baloo uniquement ; comptaweb_id est seulement mémorisé, aucun appel Comptaweb). Renvoie un texte de confirmation avec l'id créé.",
    {
      code: z.string().min(1).describe("Identifiant court (ex: 'bnp-principal', 'livret-a')"),
      nom: z.string().min(1),
      banque: z.string().optional(),
      iban: z.string().optional(),
      bic: z.string().optional(),
      type_compte: TYPE_ENUM.optional(),
      comptaweb_id: z.number().optional().describe('ID du compte dans Comptaweb (pour rapprochement)'),
      ouvert_le: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      solde_ouverture: SOLDE_OUVERTURE.optional(),
      solde_ouverture_date: DATE_OUVERTURE.optional(),
      notes: z.string().optional(),
    },
    async (params) => {
      const created = await createCompteBancaire(
        { groupId: ctx.groupId },
        {
          code: params.code,
          nom: params.nom,
          banque: params.banque ?? null,
          iban: params.iban ?? null,
          bic: params.bic ?? null,
          type_compte: params.type_compte ?? null,
          comptaweb_id: params.comptaweb_id ?? null,
          ouvert_le: params.ouvert_le ?? null,
          solde_ouverture_cents:
            params.solde_ouverture != null ? parseAmount(params.solde_ouverture) : null,
          solde_ouverture_date: params.solde_ouverture_date ?? null,
          notes: params.notes ?? null,
        },
      );
      return { content: [{ type: 'text' as const, text: `Compte ${created.id} créé : ${params.nom}.` }] };
    },
  );

  server.tool(
    'update_compte_bancaire',
    "Met à jour un compte (statut, notes, IBAN, etc.) ; écriture dans Baloo uniquement, aucun appel Comptaweb. Seuls les champs fournis changent (null = effacer). Renvoie un texte de confirmation ; erreur si l'id est inconnu (cf. list_comptes_bancaires).",
    {
      id: z.string(),
      nom: z.string().optional(),
      banque: z.string().nullable().optional(),
      iban: z.string().nullable().optional(),
      bic: z.string().nullable().optional(),
      type_compte: TYPE_ENUM.optional(),
      comptaweb_id: z.number().nullable().optional(),
      statut: STATUT_ENUM.optional(),
      ouvert_le: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      ferme_le: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      solde_ouverture: SOLDE_OUVERTURE.nullable().optional(),
      solde_ouverture_date: DATE_OUVERTURE.nullable().optional(),
      notes: z.string().nullable().optional(),
    },
    async (params) => {
      const { id, solde_ouverture, ...rest } = params;
      const patch = {
        ...rest,
        ...(solde_ouverture === undefined
          ? {}
          : { solde_ouverture_cents: solde_ouverture === null ? null : parseAmount(solde_ouverture) }),
      };
      const updated = await updateCompteBancaire({ groupId: ctx.groupId }, id, patch);
      if (!updated) {
        return notFoundError('Compte', id, 'list_comptes_bancaires');
      }
      return { content: [{ type: 'text' as const, text: `Compte ${id} mis à jour.` }] };
    },
  );
}
