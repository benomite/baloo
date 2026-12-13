import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { notFoundError } from '../errors';
import { PAGING_SHAPE, paginate, listResult, docListe } from '../paging';
import {
  listTodos,
  createTodo,
  completeTodo,
  updateTodo,
  TODO_STATUSES,
} from '@/lib/services/todos';

const STATUS_ENUM = z.enum(TODO_STATUSES);

export function registerTodoTools(server: McpServer, ctx: McpContext) {
  const todoCtx = { groupId: ctx.groupId, userId: ctx.userId };

  server.tool(
    'list_todos',
    `Liste les tâches du groupe : id, title, description, status, due_date, completed_at, triées par échéance (sans échéance en dernier). Par défaut : en_cours + bientot + recurrent (ni 'fait' ni 'annule') ; filtre status pour un statut précis, ou include_fait=true pour inclure aussi les tâches faites. ${docListe()}`,
    {
      status: STATUS_ENUM.optional().describe("Filtre par statut. Si omis, renvoie tout sauf 'fait' et 'annule'."),
      include_fait: z.boolean().optional().describe('Inclure les tâches faites (par défaut non).'),
      ...PAGING_SHAPE,
    },
    async (params) => {
      const rows = await listTodos(todoCtx, {
        status: params.status,
        include_fait: params.include_fait,
      });
      return listResult(paginate(rows, params));
    },
  );

  server.tool(
    'create_todo',
    "Crée une nouvelle tâche dans Baloo (aucun appel Comptaweb). Utilise status='recurrent' pour les tâches à vérifier régulièrement. Renvoie un texte de confirmation avec l'id (TODO-AAAA-NNN).",
    {
      title: z.string().min(1).describe('Titre court de la tâche'),
      description: z.string().optional().describe('Détails / contexte'),
      status: STATUS_ENUM.optional().describe('Statut initial (défaut : en_cours)'),
      due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Date d'échéance ISO (YYYY-MM-DD)"),
    },
    async (params) => {
      const created = await createTodo(todoCtx, params);
      return { content: [{ type: 'text' as const, text: `Tâche ${created.id} créée : "${params.title}".` }] };
    },
  );

  server.tool(
    'complete_todo',
    "Marque une tâche comme faite (statut 'fait' + date de complétion) dans Baloo. Renvoie un texte de confirmation ; erreur si l'id est inconnu (cf. list_todos).",
    { id: z.string().describe('ID de la tâche (ex: TODO-2026-001)') },
    async ({ id }) => {
      const updated = await completeTodo(todoCtx, id);
      if (!updated) {
        return notFoundError('Tâche', id, 'list_todos');
      }
      return { content: [{ type: 'text' as const, text: `Tâche ${id} cochée.` }] };
    },
  );

  server.tool(
    'update_todo',
    "Met à jour une tâche existante (titre, description, statut, échéance) dans Baloo ; seuls les champs fournis changent. Renvoie un texte de confirmation ; erreur si l'id est inconnu (cf. list_todos).",
    {
      id: z.string().describe('ID de la tâche'),
      title: z.string().optional(),
      description: z.string().optional(),
      status: STATUS_ENUM.optional(),
      due_date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .nullable()
        .optional()
        .describe("Nouvelle date d'échéance, ou null pour retirer"),
    },
    async (params) => {
      const { id, ...patch } = params;
      const updated = await updateTodo(todoCtx, id, patch);
      if (!updated) {
        return notFoundError('Tâche', id, 'list_todos');
      }
      return { content: [{ type: 'text' as const, text: `Tâche ${id} mise à jour.` }] };
    },
  );
}
