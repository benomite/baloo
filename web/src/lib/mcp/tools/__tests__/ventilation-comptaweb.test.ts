import { describe, it, expect, vi, beforeEach } from 'vitest';
import { registerVentilationComptawebTools } from '../ventilation-comptaweb';
import { captureTools, parseToolResult } from './test-helpers';

const appels = vi.hoisted(() => [] as unknown[]);
vi.mock('@/lib/services/ventilation-comptaweb', () => ({
  completerVentilationComptaweb: async (...args: unknown[]) => {
    appels.push(args);
    return { ok: true, dryRun: true, message: 'aperçu' };
  },
}));

beforeEach(() => {
  appels.length = 0;
});

describe('completer_ventilation_comptaweb (#205)', () => {
  it("rôle compta : transmet l'écriture, les lignes, dry_run et le jeton au service", async () => {
    const tools = captureTools(registerVentilationComptawebTools);
    const lignes = [{ activite_id: 'act-1', unite_id: 'u-1' }];
    const r = parseToolResult(
      await tools.completer_ventilation_comptaweb.handler({ ecriture_cw_id: 777, lignes, dry_run: false, confirmation: 'abc' }),
    );
    expect(r).toMatchObject({ ok: true });
    expect(appels).toEqual([['g-test', { ecritureCwId: 777, lignes }, { dryRun: false, confirmation: 'abc' }]]);
  });

  it('hors rôle compta : refus, Comptaweb jamais appelé', async () => {
    const tools = captureTools(registerVentilationComptawebTools, { role: 'parent' });
    const r = parseToolResult(await tools.completer_ventilation_comptaweb.handler({ ecriture_cw_id: 777 })) as {
      ok: boolean;
      message: string;
    };
    expect(r.ok).toBe(false);
    expect(r.message).toMatch(/rôles compta/);
    expect(appels).toEqual([]);
  });

  it("la description dit qu'il écrit dans Comptaweb, sans écraser, avec aperçu et confirmation", () => {
    const d = captureTools(registerVentilationComptawebTools).completer_ventilation_comptaweb.description;
    expect(d).toMatch(/Comptaweb/);
    expect(d).toMatch(/dry_run/);
    expect(d).toMatch(/confirmation/);
    expect(d).toMatch(/déjà saisie/);
  });
});
