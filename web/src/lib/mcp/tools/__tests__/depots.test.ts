import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';
import { registerDepotsTools } from '../depots';

const svc = vi.hoisted(() => ({
  rejectDepot: vi.fn(async (_c: unknown, id: string, motif: string) => ({ id, statut: 'rejete', motif_rejet: motif })),
  updateDepot: vi.fn(async (_c: unknown, id: string, input: { titre: string }) => ({ id, ...input })),
  getDepot: vi.fn(async (_c: unknown, id: string) => ({
    id,
    statut: 'a_traiter',
    submitted_by_user_id: 'u-owner',
    titre: 'Ancien',
    description: 'Desc',
    amount_cents: 4250,
    date_estimee: '2026-05-01',
    category_id: 'cat1',
    unite_id: 'u1',
    carte_id: 'c1',
    activite_id: 'a1',
  })),
  resoumettreDepot: vi.fn(async (_c: unknown, id: string, input: { titre: string }) => ({ id, statut: 'a_traiter', ...input })),
  attachDepotToRemboursement: vi.fn(async (_c: unknown, id: string) => ({ id, statut: 'rattache' })),
  shareDepotToEcriture: vi.fn(async () => ({ copied: 2 })),
}));

vi.mock('@/lib/services/depots', () => ({
  ...svc,
  canEditDepot: (d: { statut: string; submitted_by_user_id: string }, a: { userId: string; isAdmin: boolean }) =>
    d.statut === 'a_traiter' && (a.isAdmin || d.submitted_by_user_id === a.userId),
  canResubmitDepot: (d: { statut: string; submitted_by_user_id: string }, a: { userId: string; isAdmin: boolean }) =>
    d.statut === 'rejete' && (a.isAdmin || d.submitted_by_user_id === a.userId),
  resoumettreDepot: svc.resoumettreDepot,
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

describe('depots tools (#87)', () => {
  beforeEach(() => vi.clearAllMocks());
  const admin = captureTools(registerDepotsTools);

  it('expose les 5 tools attendus', () => {
    expect(Object.keys(admin).sort()).toEqual([
      'attach_depot_to_remboursement',
      'reject_depot',
      'reopen_depot',
      'share_depot_to_ecriture',
      'update_depot',
    ]);
  });

  it('reopen_depot refuse un dépôt qui n’est pas rejeté (ici « à traiter ») sans appeler le service', async () => {
    const msg = await fail(admin, 'reopen_depot', { depot_id: 'D1', titre: 'x' });
    expect(msg).toMatch(/non rouvrable/);
    expect(svc.resoumettreDepot).not.toHaveBeenCalled();
  });

  it('reject_depot stocke le motif (trimé) via le service', async () => {
    const r = await run(admin, 'reject_depot', { depot_id: 'D1', motif: '  illisible ' });
    expect(r.ok).toBe(true);
    // userId = auteur : le déposeur n'est pas prévenu de sa propre action (#73).
    expect(svc.rejectDepot).toHaveBeenCalledWith({ groupId: 'g-test', userId: 'u-test' }, 'D1', 'illisible');
  });

  it('reject_depot refuse un motif vide sans appeler le service', async () => {
    const txt = await fail(admin, 'reject_depot', { depot_id: 'D1', motif: '   ' });
    expect(txt).toContain('« motif »');
    expect(txt).toContain('attendu');
    expect(svc.rejectDepot).not.toHaveBeenCalled();
  });

  it('reject_depot : transition refusée (dépôt déjà rattaché) remonte l’erreur du service', async () => {
    svc.rejectDepot.mockRejectedValueOnce(new Error('Dépôt déjà rattache, impossible de rejeter.'));
    const txt = await fail(admin, 'reject_depot', { depot_id: 'D1', motif: 'x' });
    expect(txt).toContain('Dépôt déjà rattache, impossible de rejeter.');
  });

  it('reject_depot est refusé hors trésorier / RG', async () => {
    const chef = captureTools(registerDepotsTools, { role: 'chef' });
    expect(await fail(chef, 'reject_depot', { depot_id: 'D1', motif: 'x' })).toContain('Accès refusé');
    expect(svc.rejectDepot).not.toHaveBeenCalled();
  });

  it('update_depot convertit le montant et passe les champs au service', async () => {
    const r = await run(admin, 'update_depot', { depot_id: 'D1', titre: ' Facture ', montant: '12,50' });
    expect(r.ok).toBe(true);
    expect(svc.updateDepot).toHaveBeenCalledWith(
      { groupId: 'g-test' },
      'D1',
      expect.objectContaining({ titre: 'Facture', amount_cents: 1250 }),
    );
  });

  it('update_depot refuse un titre vide', async () => {
    expect(await fail(admin, 'update_depot', { depot_id: 'D1', titre: ' ' })).toContain('« titre »');
    expect(svc.updateDepot).not.toHaveBeenCalled();
  });

  it('update_depot : un non-admin ne modifie que ses propres dépôts', async () => {
    const other = captureTools(registerDepotsTools, { role: 'chef', userId: 'u-autre' });
    expect(await fail(other, 'update_depot', { depot_id: 'D1', titre: 'T' })).toContain(
      'Dépôt introuvable ou non modifiable.',
    );
    expect(svc.updateDepot).not.toHaveBeenCalled();

    const owner = captureTools(registerDepotsTools, { role: 'chef', userId: 'u-owner' });
    expect((await run(owner, 'update_depot', { depot_id: 'D1', titre: 'T' })).ok).toBe(true);
  });

  it('update_depot : seul le titre fourni → description, montant, imputation conservés', async () => {
    await run(admin, 'update_depot', { depot_id: 'D1', titre: 'Nouveau' });
    expect(svc.updateDepot).toHaveBeenCalledWith({ groupId: 'g-test' }, 'D1', {
      titre: 'Nouveau',
      description: 'Desc',
      amount_cents: 4250,
      date_estimee: '2026-05-01',
      category_id: 'cat1',
      unite_id: 'u1',
      carte_id: 'c1',
      activite_id: 'a1',
    });
  });

  it('update_depot : null explicite efface le champ', async () => {
    await run(admin, 'update_depot', { depot_id: 'D1', titre: 'T', montant: null, unite_id: null });
    expect(svc.updateDepot).toHaveBeenCalledWith(
      { groupId: 'g-test' },
      'D1',
      expect.objectContaining({ amount_cents: null, unite_id: null, category_id: 'cat1' }),
    );
  });

  it('update_depot : un non-admin ne peut pas changer l’imputation', async () => {
    const owner = captureTools(registerDepotsTools, { role: 'chef', userId: 'u-owner' });
    await run(owner, 'update_depot', {
      depot_id: 'D1',
      titre: 'T',
      category_id: 'autre',
      unite_id: null,
      carte_id: 'autre',
      activite_id: null,
    });
    expect(svc.updateDepot).toHaveBeenCalledWith(
      { groupId: 'g-test' },
      'D1',
      expect.objectContaining({ category_id: 'cat1', unite_id: 'u1', carte_id: 'c1', activite_id: 'a1' }),
    );
  });

  it('attach_depot_to_remboursement : succès, refus de rôle et refus du service', async () => {
    expect((await run(admin, 'attach_depot_to_remboursement', { depot_id: 'D1', remboursement_id: 'R1' })).ok).toBe(true);
    expect(svc.attachDepotToRemboursement).toHaveBeenCalledWith(
      { groupId: 'g-test', userId: 'u-test' },
      'D1',
      'R1',
    );

    svc.attachDepotToRemboursement.mockRejectedValueOnce(new Error('Demande R1 clôturée (termine), impossible de rattacher.'));
    const txt = await fail(admin, 'attach_depot_to_remboursement', { depot_id: 'D1', remboursement_id: 'R1' });
    expect(txt).toMatch(/clôturée/);

    const chef = captureTools(registerDepotsTools, { role: 'chef' });
    await fail(chef, 'attach_depot_to_remboursement', { depot_id: 'D1', remboursement_id: 'R1' });
  });

  it('share_depot_to_ecriture renvoie le nombre de justifs copiés ; refusé hors admin', async () => {
    const r = await run(admin, 'share_depot_to_ecriture', { depot_id: 'D1', ecriture_id: 'E2' });
    expect(r).toEqual({ ok: true, copied: 2 });
    expect(svc.shareDepotToEcriture).toHaveBeenCalledWith({ groupId: 'g-test' }, 'D1', 'E2');

    const chef = captureTools(registerDepotsTools, { role: 'chef' });
    await fail(chef, 'share_depot_to_ecriture', { depot_id: 'D1', ecriture_id: 'E2' });
  });
});
