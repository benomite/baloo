import { describe, it, expect, vi } from 'vitest';
import { z } from 'zod';

const getMock = vi.fn();
vi.mock('@/lib/db', () => ({
  getDb: () => ({ prepare: () => ({ get: getMock }) }),
}));

import {
  DEFAULT_LIMIT,
  MAX_LIMIT,
  PAGING_SHAPE,
  paginate,
  envelopeOfPage,
  normalizePaging,
  lastSuccessfulSyncAt,
} from '../paging';

describe('PAGING_SHAPE (#132)', () => {
  const schema = z.object(PAGING_SHAPE);

  it('défaut 50 / 0, max 500', () => {
    expect(DEFAULT_LIMIT).toBe(50);
    expect(MAX_LIMIT).toBe(500);
    expect(schema.parse({})).toEqual({ limit: 50, offset: 0 });
    expect(schema.safeParse({ limit: 501 }).success).toBe(false);
    expect(schema.safeParse({ limit: 0 }).success).toBe(false);
    expect(schema.safeParse({ offset: -1 }).success).toBe(false);
  });
});

describe('normalizePaging', () => {
  it('applique les défauts et borne les valeurs', () => {
    expect(normalizePaging()).toEqual({ limit: 50, offset: 0 });
    expect(normalizePaging({ limit: 9999, offset: -4 })).toEqual({ limit: 500, offset: 0 });
  });
});

describe('paginate', () => {
  const all = Array.from({ length: 120 }, (_, i) => i);

  it('première page : items, total, limit, offset, has_more', () => {
    const e = paginate(all, {});
    expect(e.items).toHaveLength(50);
    expect(e).toMatchObject({ total: 120, limit: 50, offset: 0, has_more: true, source: 'baloo' });
    expect(e).not.toHaveProperty('last_sync_at');
  });

  it('dernière page : has_more false', () => {
    const e = paginate(all, { limit: 50, offset: 100 });
    expect(e.items).toEqual(all.slice(100));
    expect(e.has_more).toBe(false);
  });

  it('offset au-delà du total : page vide, has_more false', () => {
    const e = paginate(all, { offset: 500 });
    expect(e.items).toEqual([]);
    expect(e).toMatchObject({ total: 120, has_more: false });
  });

  it('page pile sur la fin : has_more false', () => {
    expect(paginate(all, { limit: 60, offset: 60 }).has_more).toBe(false);
    expect(paginate(all, { limit: 60, offset: 59 }).has_more).toBe(true);
  });

  it('copie Comptaweb : porte la date de dernière sync (ou null)', () => {
    const at = '2026-12-13T10:00:00.000Z';
    expect(paginate([1], {}, { source: 'comptaweb_copy', lastSyncAt: at })).toMatchObject({
      source: 'comptaweb_copy',
      last_sync_at: at,
    });
    expect(paginate([1], {}, { source: 'comptaweb_copy' }).last_sync_at).toBeNull();
  });

  it('lecture en direct : le dit, sans date de sync', () => {
    const e = paginate([1], {}, { source: 'comptaweb_live' });
    expect(e.source).toBe('comptaweb_live');
    expect(e).not.toHaveProperty('last_sync_at');
  });
});

describe('envelopeOfPage (page déjà découpée côté SQL)', () => {
  it('has_more se déduit du total', () => {
    expect(envelopeOfPage([1, 2], 5, { limit: 2, offset: 2 }).has_more).toBe(true);
    expect(envelopeOfPage([5], 5, { limit: 2, offset: 4 }).has_more).toBe(false);
  });
});

describe('lastSuccessfulSyncAt', () => {
  it('renvoie la fin du dernier sync ok', async () => {
    getMock.mockResolvedValueOnce({ at: '2026-12-13T09:00:00.000Z' });
    expect(await lastSuccessfulSyncAt('g-1')).toBe('2026-12-13T09:00:00.000Z');
  });

  it('null si aucun sync réussi, ou si la base répond mal', async () => {
    getMock.mockResolvedValueOnce({ at: null });
    expect(await lastSuccessfulSyncAt('g-1')).toBeNull();
    getMock.mockRejectedValueOnce(new Error('no such table'));
    expect(await lastSuccessfulSyncAt('g-1')).toBeNull();
  });
});
