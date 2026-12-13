import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { notFoundError } from '../errors';
import { PAGING_SHAPE, paginate, listResult, docListe } from '../paging';
import {
  listPersonnes,
  createPersonne,
  updatePersonne,
  PERSONNE_ROLES,
} from '@/lib/services/personnes';

const ROLES_ENUM = z.enum(PERSONNE_ROLES);
const STATUT_ENUM = z.enum(['actif', 'ancien', 'inactif']);

export function registerPersonneTools(server: McpServer, ctx: McpContext) {
  server.tool(
    'list_personnes',
    `Liste l'annuaire du groupe (trésoriers, secrétaires, chefs, parents, bénévoles...) : chaque item est une fiche personne (id, prénom, nom, email, téléphone, rôle, unité, statut, dates de mandat, notes). Filtres optionnels : statut (par défaut seules les personnes 'actif' sont listées ; passer 'ancien' ou 'inactif' pour les autres), role, unite_id. ${docListe()}`,
    {
      statut: STATUT_ENUM.optional(),
      role: z.string().optional().describe("Filtre par role_groupe (ex: 'co-rg', 'chef_unite')"),
      unite_id: z.string().optional(),
      ...PAGING_SHAPE,
    },
    async (params) => {
      const rows = await listPersonnes(
        { groupId: ctx.groupId },
        {
          statut: params.statut,
          role: params.role,
          unite_id: params.unite_id,
        },
      );
      return listResult(paginate(rows, params));
    },
  );

  server.tool(
    'create_personne',
    "Ajoute une personne à l'annuaire du groupe (écriture dans Baloo uniquement, aucun appel Comptaweb). Renvoie un texte de confirmation avec l'id créé.",
    {
      prenom: z.string().min(1),
      nom: z.string().optional(),
      email: z.string().email().optional(),
      telephone: z.string().optional(),
      role_groupe: ROLES_ENUM.optional(),
      unite_id: z.string().optional(),
      depuis: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      notes: z.string().optional(),
    },
    async (params) => {
      const created = await createPersonne(
        { groupId: ctx.groupId },
        {
          prenom: params.prenom,
          nom: params.nom ?? null,
          email: params.email ?? null,
          telephone: params.telephone ?? null,
          role_groupe: params.role_groupe ?? null,
          unite_id: params.unite_id ?? null,
          depuis: params.depuis ?? null,
          notes: params.notes ?? null,
        },
      );
      return {
        content: [
          {
            type: 'text' as const,
            text: `Personne ${created.id} créée : ${params.prenom}${params.nom ? ' ' + params.nom : ''}.`,
          },
        ],
      };
    },
  );

  server.tool(
    'update_personne',
    "Met à jour une personne existante (écriture dans Baloo uniquement, aucun appel Comptaweb) ; seuls les champs fournis changent (null = effacer). Pour clore un mandat, renseigner jusqu_a et/ou passer statut à 'ancien'. Renvoie un texte de confirmation ; erreur si l'id est inconnu (cf. list_personnes).",
    {
      id: z.string(),
      prenom: z.string().optional(),
      nom: z.string().nullable().optional(),
      email: z.string().email().nullable().optional(),
      telephone: z.string().nullable().optional(),
      role_groupe: ROLES_ENUM.nullable().optional(),
      unite_id: z.string().nullable().optional(),
      statut: STATUT_ENUM.optional(),
      depuis: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      jusqu_a: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
      notes: z.string().nullable().optional(),
    },
    async (params) => {
      const { id, ...patch } = params;
      const updated = await updatePersonne({ groupId: ctx.groupId }, id, patch);
      if (!updated) {
        return notFoundError('Personne', id, 'list_personnes');
      }
      return { content: [{ type: 'text' as const, text: `Personne ${id} mise à jour.` }] };
    },
  );
}
