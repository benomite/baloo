// Pagination et enveloppe communes à tous les tools MCP `list_*` / `cw_list_*` (#132).
//
// Chaque liste accepte `limit` (défaut 50, max 500) et `offset` (défaut 0) et
// renvoie la même enveloppe :
//   { items, total, limit, offset, has_more, source, last_sync_at? }
// `source` dit d'où viennent les données :
//   - 'baloo'          : données propres à Baloo (rien à rafraîchir) ;
//   - 'comptaweb_copy' : copie locale de données Comptaweb ; `last_sync_at` donne
//                        l'heure de la dernière sync réussie (null = jamais) ;
//   - 'comptaweb_live' : lues en direct dans Comptaweb à cet appel.

import { z } from 'zod';
import { getDb } from '@/lib/db';

export const DEFAULT_LIMIT = 50;
export const MAX_LIMIT = 500;

/** Schéma zod à étaler dans l'entrée de chaque tool de liste. */
export const PAGING_SHAPE = {
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .default(DEFAULT_LIMIT)
    .describe(`Nombre max d'éléments renvoyés (défaut ${DEFAULT_LIMIT}, max ${MAX_LIMIT}).`),
  offset: z.number().int().min(0).default(0).describe('Nombre d\'éléments à sauter (pagination).'),
};

export interface PagingInput {
  limit?: number;
  offset?: number;
}

/** Applique les défauts et borne les valeurs (les handlers testés sans zod). */
export function normalizePaging(input: PagingInput = {}): { limit: number; offset: number } {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.trunc(input.limit ?? DEFAULT_LIMIT)));
  const offset = Math.max(0, Math.trunc(input.offset ?? 0));
  return { limit, offset };
}

export type ListSource = 'baloo' | 'comptaweb_copy' | 'comptaweb_live';

export interface ListEnvelope<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
  has_more: boolean;
  source: ListSource;
  /** Seulement pour `comptaweb_copy` : dernière sync réussie (ISO), null si aucune. */
  last_sync_at?: string | null;
}

interface EnvelopeOptions {
  source?: ListSource;
  lastSyncAt?: string | null;
}

function build<T>(
  items: T[],
  total: number,
  paging: { limit: number; offset: number },
  opts: EnvelopeOptions,
): ListEnvelope<T> {
  const source = opts.source ?? 'baloo';
  return {
    items,
    total,
    limit: paging.limit,
    offset: paging.offset,
    has_more: paging.offset + items.length < total,
    source,
    ...(source === 'comptaweb_copy' ? { last_sync_at: opts.lastSyncAt ?? null } : {}),
  };
}

/** Pagine en mémoire une liste complète. */
export function paginate<T>(all: T[], input: PagingInput = {}, opts: EnvelopeOptions = {}): ListEnvelope<T> {
  const paging = normalizePaging(input);
  return build(all.slice(paging.offset, paging.offset + paging.limit), all.length, paging, opts);
}

/** Enveloppe d'une page déjà découpée côté SQL (`total` = total hors pagination). */
export function envelopeOfPage<T>(
  page: T[],
  total: number,
  input: PagingInput = {},
  opts: EnvelopeOptions = {},
): ListEnvelope<T> {
  return build(page, total, normalizePaging(input), opts);
}

/**
 * Phrase à ajouter à la description de chaque tool de liste (#134) : forme de la
 * réponse, pagination et fraîcheur des données, d'après la `source` de l'enveloppe.
 * Un test vérifie que tout tool qui prend `limit` / `offset` la porte.
 */
export function docListe(source: ListSource = 'baloo', opts: { appelleComptaweb?: boolean } = {}): string {
  const forme =
    `Réponse paginée { items, total, limit, offset, has_more, source: '${source}'` +
    `${source === 'comptaweb_copy' ? ', last_sync_at' : ''} } : limit (défaut ${DEFAULT_LIMIT}, max ${MAX_LIMIT}), ` +
    `offset pour la page suivante tant que has_more = true.`;
  if (source === 'comptaweb_live') {
    return `${forme} Données lues EN DIRECT dans Comptaweb à chaque appel (connexion + lecture, lent ; erreur si Comptaweb est injoignable) ; n'écrit rien.`;
  }
  if (source === 'comptaweb_copy' && opts.appelleComptaweb) {
    return `${forme} Les items sont la copie locale (à jour de la dernière sync_run réussie, last_sync_at) ; ce tool relit en plus Comptaweb à cet appel, voir plus haut.`;
  }
  if (source === 'comptaweb_copy') {
    return `${forme} Copie locale de données Comptaweb : à jour de la dernière sync_run réussie (last_sync_at, null = jamais synchronisé), aucun appel Comptaweb ; lecture seule.`;
  }
  return `${forme} Données Baloo lues à cet appel (toujours à jour), aucun appel Comptaweb ; lecture seule.`;
}

/** Heure de la dernière sync Comptaweb réussie du groupe (null si aucune). */
export async function lastSuccessfulSyncAt(groupId: string): Promise<string | null> {
  try {
    const row = await getDb()
      .prepare(`SELECT MAX(finished_at) AS at FROM sync_runs WHERE group_id = ? AND status = 'ok'`)
      .get<{ at: string | null }>(groupId);
    return row?.at ?? null;
  } catch {
    // Table absente / base injoignable : on ne bloque pas la liste, on dit « inconnu ».
    return null;
  }
}

/** Réponse MCP texte. `extra` ajoute des clés à côté de l'enveloppe (soldes, résumés…). */
export function listResult<T>(envelope: ListEnvelope<T>, extra: Record<string, unknown> = {}) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify({ ...extra, ...envelope }, null, 2) }],
  };
}

/** Valeur à passer à un service qui plafonne par défaut : « tout », paginé ensuite ici. */
export const FETCH_ALL = 100000;
