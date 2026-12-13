// Tools MCP list_suggestions_lien / resolve_suggestion_lien (ticket #85).
// L'effet BDD de confirmLink / rejectLink est testé dans
// services/__tests__/ecritures-arbitrage.test.ts ; ici : surface, rôles, routage.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';

const listMock = vi.fn();
const confirmMock = vi.fn();
const rejectMock = vi.fn();
vi.mock('@/lib/queries/sync-arbitrage', () => ({ listLinkSuggestions: (...a: unknown[]) => listMock(...a) }));
vi.mock('@/lib/services/ecritures-arbitrage', () => ({
  confirmLink: (...a: unknown[]) => confirmMock(...a),
  rejectLink: (...a: unknown[]) => rejectMock(...a),
}));

import { registerSuggestionsLienTools } from '../suggestions-lien';

describe('suggestions de lien MCP', () => {
  const tresorier = captureTools(registerSuggestionsLienTools, { groupId: 'g-1', role: 'tresorier' });
  const chef = captureTools(registerSuggestionsLienTools, { groupId: 'g-1', role: 'chef' });
  const membre = captureTools(registerSuggestionsLienTools, { groupId: 'g-1', role: 'membre' });
  beforeEach(() => vi.clearAllMocks());

  it('liste les suggestions à confirmer du groupe', async () => {
    listMock.mockResolvedValue([{ id: 'CWLINK-1' }]);
    const r = parseToolResult(await tresorier.list_suggestions_lien.handler({}));
    expect(listMock).toHaveBeenCalledWith('g-1');
    expect(r).toMatchObject({ total: 1, items: [{ id: 'CWLINK-1' }], has_more: false, source: 'comptaweb_copy' });
  });

  it('confirme via le service partagé', async () => {
    confirmMock.mockResolvedValue({ ok: true });
    const r = (await tresorier.resolve_suggestion_lien.handler({ suggestion_id: 'CWLINK-1', action: 'confirm' })) as { isError?: boolean };
    expect(confirmMock).toHaveBeenCalledWith('g-1', 'CWLINK-1');
    expect(rejectMock).not.toHaveBeenCalled();
    expect(r.isError).toBeUndefined();
  });

  it('rejette via le service partagé sans confirmer', async () => {
    rejectMock.mockResolvedValue({ ok: true });
    await tresorier.resolve_suggestion_lien.handler({ suggestion_id: 'CWLINK-1', action: 'reject' });
    expect(rejectMock).toHaveBeenCalledWith('g-1', 'CWLINK-1');
    expect(confirmMock).not.toHaveBeenCalled();
  });

  it('refuse un rôle non autorisé (chef, membre) sans toucher au service', async () => {
    for (const t of [chef, membre]) {
      for (const action of ['confirm', 'reject']) {
        const r = (await t.resolve_suggestion_lien.handler({ suggestion_id: 'CWLINK-1', action })) as { isError?: boolean };
        expect(r.isError).toBe(true);
      }
    }
    expect(confirmMock).not.toHaveBeenCalled();
    expect(rejectMock).not.toHaveBeenCalled();
    const l = (await membre.list_suggestions_lien.handler({})) as { isError?: boolean };
    expect(l.isError).toBe(true);
    expect(listMock).not.toHaveBeenCalled();
  });

  it('remonte un refus du service (déjà traitée)', async () => {
    confirmMock.mockResolvedValue({ ok: false, reason: 'not_pending' });
    const r = (await tresorier.resolve_suggestion_lien.handler({ suggestion_id: 'CWLINK-1', action: 'confirm' })) as { isError?: boolean };
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r)).toContain('déjà été traitée');
  });
});
