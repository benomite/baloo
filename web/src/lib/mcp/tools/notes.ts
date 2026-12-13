import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { notFoundError } from '../errors';
import { PAGING_SHAPE, paginate, listResult, docListe } from '../paging';
import { listNotes, createNote, updateNote, deleteNote } from '@/lib/services/notes';

export function registerNoteTools(server: McpServer, ctx: McpContext) {
  const noteCtx = { groupId: ctx.groupId, userId: ctx.userId };

  server.tool(
    'list_notes',
    `Liste les notes libres du groupe (mémoire LLM structurée : asso, finances, comptes, outils, incidents...) : id, user_id, topic, title, content_md, dates. Toutes les notes du groupe, triées par thème ; filtres topic et user_only (seulement les tiennes). ${docListe()}`,
    {
      topic: z.string().optional().describe("Filtre par thème (ex: 'comptes', 'asso', 'finances')"),
      user_only: z.boolean().optional().describe('Si vrai, ne renvoie que les notes appartenant au user courant'),
      ...PAGING_SHAPE,
    },
    async (params) => {
      const rows = await listNotes(noteCtx, {
        topic: params.topic,
        user_only: params.user_only,
      });
      return listResult(paginate(rows, params));
    },
  );

  server.tool(
    'create_note',
    'Crée une note libre (markdown) dans Baloo (aucun appel Comptaweb). Utile pour consigner du contexte, des décisions, des incidents. Renvoie un texte de confirmation avec l\'id de la note.',
    {
      topic: z.string().describe("Thème (ex: 'asso', 'finances', 'comptes', 'outils', 'incidents')"),
      title: z.string().optional(),
      content_md: z.string().min(1),
      shared: z.boolean().optional().describe('Si vrai, note partagée au groupe ; sinon, note personnelle du user courant'),
    },
    async (params) => {
      const created = await createNote(noteCtx, {
        topic: params.topic,
        title: params.title ?? null,
        content_md: params.content_md,
        shared: params.shared,
      });
      return { content: [{ type: 'text' as const, text: `Note ${created.id} créée (topic=${params.topic}).` }] };
    },
  );

  server.tool(
    'update_note',
    "Met à jour une note existante (titre, contenu, topic) dans Baloo ; seuls les champs fournis changent. Renvoie un texte de confirmation ; erreur si l'id est inconnu (cf. list_notes).",
    {
      id: z.string(),
      topic: z.string().optional(),
      title: z.string().nullable().optional(),
      content_md: z.string().optional(),
    },
    async (params) => {
      const { id, ...patch } = params;
      const updated = await updateNote(noteCtx, id, patch);
      if (!updated) {
        return notFoundError('Note', id, 'list_notes');
      }
      return { content: [{ type: 'text' as const, text: `Note ${id} mise à jour.` }] };
    },
  );

  // SEULE opération destructive exposée par MCP. Conservée car la doctrine
  // "JAMAIS DELETE" vise les écritures, justifs, rembs — les notes
  // tolèrent la suppression. Description explicite : "utiliser avec
  // parcimonie".
  server.tool(
    'delete_note',
    "Supprime DÉFINITIVEMENT une note de la base Baloo (irréversible ; aucun appel Comptaweb). Utiliser avec parcimonie — préférer update_note pour marquer une info obsolète. Renvoie un texte de confirmation ; erreur si l'id est inconnu (cf. list_notes).",
    { id: z.string() },
    async ({ id }) => {
      const deleted = await deleteNote(noteCtx, id);
      if (!deleted) {
        return notFoundError('Note', id, 'list_notes');
      }
      return { content: [{ type: 'text' as const, text: `Note ${id} supprimée.` }] };
    },
  );
}
