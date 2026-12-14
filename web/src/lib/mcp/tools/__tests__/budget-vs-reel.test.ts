import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';
import { registerBudgetVsReelTools } from '../budget-vs-reel';
import { getBudgetVsReel } from '@/lib/services/budget-vs-reel';

vi.mock('@/lib/services/overview', () => ({ currentExercice: vi.fn(() => '2026-2027') }));
vi.mock('@/lib/services/budget-vs-reel', () => ({
  getBudgetVsReel: vi.fn(async (_c: unknown, { exercice }: { exercice: string }) => ({
    exercice,
    budget: null,
  })),
}));
vi.mock('../../paging', () => ({ lastSuccessfulSyncAt: vi.fn(async () => '2026-12-01T10:00:00Z') }));

describe('budget_vs_reel', () => {
  const tools = captureTools(registerBudgetVsReelTools);
  beforeEach(() => vi.clearAllMocks());

  it('la description dit ce qu\'elle renvoie, la base lue et l\'absence d\'appel Comptaweb', () => {
    const d = tools.budget_vs_reel.description;
    expect(d).toMatch(/prévu/);
    expect(d).toMatch(/groupe_non_affecte/);
    expect(d).toMatch(/dernier sync_run/);
    expect(d).toMatch(/n'appelle PAS Comptaweb/);
    expect(d).toMatch(/lecture seule/);
  });

  it('exercice courant par défaut, budget absent = réponse normale', async () => {
    const res = await tools.budget_vs_reel.handler({});
    expect((res as { isError?: boolean }).isError).toBeUndefined();
    const r = parseToolResult(res) as { exercice: string; budget: null; last_sync_at: string; source: string };
    expect(getBudgetVsReel).toHaveBeenCalledWith({ groupId: 'g-test' }, { exercice: '2026-2027' });
    expect(r).toMatchObject({ exercice: '2026-2027', budget: null, source: 'comptaweb_copy' });
    expect(r.last_sync_at).toBe('2026-12-01T10:00:00Z');
  });

  it('exercice explicite', async () => {
    await tools.budget_vs_reel.handler({ exercice: '2024-2025' });
    expect(getBudgetVsReel).toHaveBeenCalledWith({ groupId: 'g-test' }, { exercice: '2024-2025' });
  });

  it.each(['2025', '2025-2027', 'abc'])('exercice mal formé %s → isError', async (ex) => {
    const r = (await tools.budget_vs_reel.handler({ exercice: ex })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('YYYY-YYYY');
    expect(getBudgetVsReel).not.toHaveBeenCalled();
  });
});
