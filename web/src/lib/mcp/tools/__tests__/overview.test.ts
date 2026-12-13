import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';
import { registerOverviewTools } from '../overview';
import { getOverview } from '@/lib/services/overview';

vi.mock('@/lib/services/overview', () => ({
  currentExercice: vi.fn(() => '2026-2027'),
  getOverview: vi.fn(async (_ctx: unknown, f: { exercice?: string }) => ({
    totalDepenses: 0,
    exerciceFiltre: f.exercice ?? null,
  })),
}));

describe('vue_ensemble', () => {
  const tools = captureTools(registerOverviewTools);
  beforeEach(() => vi.clearAllMocks());

  it("n'annonce pas de soldes par compte", () => {
    expect(tools.vue_ensemble.description).not.toMatch(/soldes par compte/i);
  });

  it("utilise l'exercice courant par défaut et le dit", async () => {
    const r = parseToolResult(await tools.vue_ensemble.handler({})) as { exercice: string };
    expect(getOverview).toHaveBeenCalledWith({ groupId: 'g-test' }, { exercice: '2026-2027' });
    expect(r.exercice).toBe('2026-2027');
  });

  it('utilise un exercice explicite', async () => {
    const r = parseToolResult(
      await tools.vue_ensemble.handler({ exercice: '2024-2025' }),
    ) as { exercice: string };
    expect(getOverview).toHaveBeenCalledWith({ groupId: 'g-test' }, { exercice: '2024-2025' });
    expect(r.exercice).toBe('2024-2025');
  });

  it.each(['2025', '2025-2027', 'abc'])('exercice invalide %s → isError avec le format', async (ex) => {
    const r = (await tools.vue_ensemble.handler({ exercice: ex })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toContain('YYYY-YYYY');
    expect(getOverview).not.toHaveBeenCalled();
  });
});
