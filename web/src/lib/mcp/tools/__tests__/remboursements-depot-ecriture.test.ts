import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';
import { registerRemboursementTools } from '../remboursements';

const svc = vi.hoisted(() => ({
  getRemboursement: vi.fn(async () => ({ id: 'R1', status: 'a_traiter' }) as { id: string; status: string } | undefined),
  convert: vi.fn(async () => ({ status: 'converti', targetEcritureId: null, createdDepotId: 'DEP-1', copied: 1 })),
  createAndTerminer: vi.fn(
    async () => ({ ok: true, ecritureId: 'ECR-1' }) as { ok: boolean; ecritureId?: string; error?: string },
  ),
}));

vi.mock('@/lib/services/remboursements', () => ({
  listRemboursements: vi.fn(),
  createRemboursement: vi.fn(),
  updateRemboursement: vi.fn(),
  getRemboursement: svc.getRemboursement,
}));
vi.mock('@/lib/services/remboursement-transition', () => ({ applyRemboursementTransition: vi.fn() }));
vi.mock('@/lib/services/remboursement-convert', () => ({ convertRemboursementToDepot: svc.convert }));
vi.mock('@/lib/services/remboursement-link-flow', () => ({ createEcritureAndTerminer: svc.createAndTerminer }));
vi.mock('@/lib/db', () => ({
  getDb: vi.fn(() => ({
    prepare: vi.fn(() => ({
      get: vi.fn(async () => ({ email: 'tresorier@test.com', nom_affichage: 'Trésorier' })),
    })),
  })),
}));

type Res = { ok: boolean; error?: string; [k: string]: unknown };
const run = async (tools: ReturnType<typeof captureTools>, name: string, input: Record<string, unknown>) =>
  parseToolResult(await tools[name].handler(input)) as Res;

// Échec = résultat MCP `isError: true` + message texte (#131).
const fail = async (tools: ReturnType<typeof captureTools>, name: string, input: Record<string, unknown>) => {
  const r = (await tools[name].handler(input)) as { isError?: boolean; content: Array<{ text: string }> };
  expect(r.isError).toBe(true);
  return r.content[0].text;
};

describe('remboursements : convertir en dépôt / créer l’écriture (#87)', () => {
  beforeEach(() => vi.clearAllMocks());
  const tresorier = captureTools(registerRemboursementTools);

  it('convert_remboursement_to_depot convertit une demande a_traiter (trésorier)', async () => {
    const r = await run(tresorier, 'convert_remboursement_to_depot', { id: 'R1' });
    expect(r).toMatchObject({ ok: true, status: 'converti', createdDepotId: 'DEP-1' });
    expect(svc.convert).toHaveBeenCalledWith({ groupId: 'g-test' }, 'R1');
  });

  it('convert_remboursement_to_depot refuse une demande déjà validée', async () => {
    svc.getRemboursement.mockResolvedValueOnce({ id: 'R1', status: 'valide_tresorier' });
    expect(await fail(tresorier, 'convert_remboursement_to_depot', { id: 'R1' })).toContain('Conversion impossible');
    expect(svc.convert).not.toHaveBeenCalled();
  });

  it('convert_remboursement_to_depot est réservé au trésorier (pas RG)', async () => {
    const rg = captureTools(registerRemboursementTools, { role: 'RG' });
    await fail(rg, 'convert_remboursement_to_depot', { id: 'R1' });
    expect(svc.convert).not.toHaveBeenCalled();
  });

  it('create_ecriture_remboursement crée l’écriture avec le contexte de l’acteur', async () => {
    const r = await run(tresorier, 'create_ecriture_remboursement', { id: 'R1' });
    expect(r).toEqual({ ok: true, ecritureId: 'ECR-1' });
    expect(svc.createAndTerminer).toHaveBeenCalledWith(
      expect.objectContaining({ groupId: 'g-test', role: 'tresorier', email: 'tresorier@test.com' }),
      'R1',
    );
  });

  it('create_ecriture_remboursement remonte le refus du service (virement pas effectué)', async () => {
    svc.createAndTerminer.mockResolvedValueOnce({
      ok: false,
      error: "L'écriture comptable ne se crée qu'une fois le virement effectué.",
    });
    expect(await fail(tresorier, 'create_ecriture_remboursement', { id: 'R1' })).toMatch(/virement effectué/);
  });

  it('create_ecriture_remboursement est refusé hors trésorier / RG', async () => {
    const chef = captureTools(registerRemboursementTools, { role: 'chef' });
    expect(await fail(chef, 'create_ecriture_remboursement', { id: 'R1' })).toContain('Accès refusé');
    expect(svc.createAndTerminer).not.toHaveBeenCalled();
  });
});
