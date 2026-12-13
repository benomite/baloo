import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';
import { registerInboxTools } from '../inbox';

vi.mock('@/lib/queries/inbox', () => ({
  INBOX_PERIODS: ['30j', '90j', '6mois', 'tout'] as const,
  listInboxItems: vi.fn(async () => ({
    suggestions: [],
    ecrituresOrphelines: [{ id: 'DEP-001', amount_cents: 1000 }],
    justifsOrphelins: [{ id: 'JUS-001', titre: 'Facture A' }],
    totalCount: 0,
    ecrituresTruncated: 0,
  })),
  findSuggestionsForEcriture: vi.fn(async () => [{ ecriture: { id: 'DEP-001' }, justif: { id: 'JUS-001' } }]),
  findSuggestionsForDepot: vi.fn(async () => [{ ecriture: { id: 'DEP-001' }, justif: { id: 'JUS-001' } }]),
}));

vi.mock('@/lib/services/depots', () => ({
  attachDepotToEcriture: vi.fn(async () => ({
    id: 'JUS-001',
    statut: 'rattache',
    ecriture_id: 'DEP-001',
  })),
  detachDepotFromEcriture: vi.fn(async (_ctx: unknown, depotId: string) => {
    if (depotId === 'JUS-ABSENT') throw new Error(`Dépôt ${depotId} introuvable.`);
    return {
      depot: { id: depotId, statut: 'a_traiter', ecriture_id: null },
      previous_ecriture_id: 'DEP-001',
    };
  }),
}));

vi.mock('@/lib/services/inbox-auto', () => ({
  applyAutoLinks: vi.fn(async () => ({ pairs: [['DEP-001', 'JUS-001']], ambiguous: [] })),
}));

describe('inbox tools (Vague 5)', () => {
  const tools = captureTools(registerInboxTools);
  beforeEach(() => vi.clearAllMocks());

  it('expose les 6 tools attendus', () => {
    expect(Object.keys(tools).sort()).toEqual([
      'inbox_auto_match',
      'inbox_link',
      'inbox_list_orphan_ecritures',
      'inbox_list_orphan_justifs',
      'inbox_suggest_matches',
      'inbox_unlink',
    ]);
  });

  it('inbox_list_orphan_ecritures retourne ecritures + period', async () => {
    const r = await tools.inbox_list_orphan_ecritures.handler({ period: '30j' });
    const parsed = parseToolResult(r) as { period: string; count: number };
    expect(parsed.period).toBe('30j');
    expect(parsed.count).toBe(1);
  });

  it('inbox_list_orphan_justifs retourne depots', async () => {
    const r = await tools.inbox_list_orphan_justifs.handler({});
    const parsed = parseToolResult(r) as { count: number; depots: Array<{ id: string }> };
    expect(parsed.count).toBe(1);
    expect(parsed.depots[0].id).toBe('JUS-001');
  });

  it('inbox_suggest_matches refuse l\'absence des deux IDs', async () => {
    const r = await tools.inbox_suggest_matches.handler({});
    expect(parseToolResult(r) as string).toContain('exactement un');
  });

  it('inbox_suggest_matches refuse les deux IDs ensemble', async () => {
    const r = await tools.inbox_suggest_matches.handler({ ecriture_id: 'DEP-001', depot_id: 'JUS-001' });
    expect(parseToolResult(r) as string).toContain('exactement un');
  });

  it('inbox_suggest_matches retourne les matches pour une ecriture', async () => {
    const r = await tools.inbox_suggest_matches.handler({ ecriture_id: 'DEP-001' });
    const parsed = parseToolResult(r) as { ecriture_id: string; matches: unknown[] };
    expect(parsed.ecriture_id).toBe('DEP-001');
    expect(parsed.matches).toHaveLength(1);
  });

  it('inbox_link relie ecriture + depot', async () => {
    const r = await tools.inbox_link.handler({ ecriture_id: 'DEP-001', depot_id: 'JUS-001' });
    const parsed = parseToolResult(r) as { ok: boolean; depot: { id: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.depot.id).toBe('JUS-001');
  });

  it('inbox_unlink détache le dépôt et rend son ancienne écriture', async () => {
    const r = await tools.inbox_unlink.handler({ depot_id: 'JUS-001' });
    const parsed = parseToolResult(r) as {
      ok: boolean;
      depot: { statut: string; ecriture_id: string | null };
      previous_ecriture_id: string;
    };
    expect(parsed.ok).toBe(true);
    expect(parsed.depot.statut).toBe('a_traiter');
    expect(parsed.depot.ecriture_id).toBeNull();
    expect(parsed.previous_ecriture_id).toBe('DEP-001');
  });

  it('inbox_unlink remonte l’erreur sans planter', async () => {
    const r = await tools.inbox_unlink.handler({ depot_id: 'JUS-ABSENT' });
    expect((r as { isError?: boolean }).isError).toBe(true);
    const txt = parseToolResult(r) as string;
    expect(txt).toContain('Dépôt JUS-ABSENT introuvable.');
    // Dit quoi faire, pas seulement ce qui a échoué.
    expect(txt).toContain('depot_id');
  });

  it('inbox_link : un refus du service est une erreur (isError) qui dit quoi vérifier', async () => {
    const { attachDepotToEcriture } = await import('@/lib/services/depots');
    vi.mocked(attachDepotToEcriture).mockRejectedValueOnce(new Error('Dépôt JUS-9 déjà rattaché.'));
    const r = await tools.inbox_link.handler({ ecriture_id: 'DEP-001', depot_id: 'JUS-9' });
    expect((r as { isError?: boolean }).isError).toBe(true);
    const txt = parseToolResult(r) as string;
    expect(txt).toContain('Dépôt JUS-9 déjà rattaché.');
    expect(txt).toContain('inbox_list_orphan_justifs');
  });

  it('inbox_suggest_matches : la combinaison invalide est une erreur qui nomme les arguments', async () => {
    const r = await tools.inbox_suggest_matches.handler({});
    expect((r as { isError?: boolean }).isError).toBe(true);
    const txt = parseToolResult(r) as string;
    expect(txt).toContain('ecriture_id');
    expect(txt).toContain('depot_id');
  });

  it('inbox_auto_match renvoie les paires liées', async () => {
    const r = await tools.inbox_auto_match.handler({});
    const parsed = parseToolResult(r) as { linked: unknown[] };
    expect(parsed.linked).toHaveLength(1);
  });

  it('inbox_auto_match remonte les cas ambigus avec leurs candidats', async () => {
    const mod = await import('@/lib/services/inbox-auto');
    vi.mocked(mod.applyAutoLinks).mockResolvedValueOnce({
      applied: 0,
      pairs: [],
      ambiguous: [
        { kind: 'ecriture', id: 'DEP-002', candidates: ['JUS-002', 'JUS-003'] },
        { kind: 'depot', id: 'JUS-002', candidates: ['DEP-002', 'DEP-004'] },
      ],
    } as never);
    const r = await tools.inbox_auto_match.handler({});
    const parsed = parseToolResult(r) as { linked: unknown[]; rejected_ambiguous: unknown[] };
    expect(parsed.linked).toEqual([]);
    expect(parsed.rejected_ambiguous).toEqual([
      { ecriture_id: 'DEP-002', candidate_depot_ids: ['JUS-002', 'JUS-003'] },
      { depot_id: 'JUS-002', candidate_ecriture_ids: ['DEP-002', 'DEP-004'] },
    ]);
  });
});
