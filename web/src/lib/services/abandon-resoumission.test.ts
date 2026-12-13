import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({ getDb: vi.fn(() => ({ prepare: vi.fn(() => ({ get: vi.fn(async () => null) })) })) }));
vi.mock('./abandons', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./abandons')>()),
  getAbandon: vi.fn(),
  editAbandon: vi.fn(),
  updateAbandon: vi.fn(),
  recordAbandonEvent: vi.fn(async () => {}),
}));
vi.mock('./signatures', () => ({
  supersedeSignatures: vi.fn(async () => {}),
  signDocument: vi.fn(async () => {}),
  listSignatures: vi.fn(async () => []),
}));
vi.mock('./justificatifs', () => ({ attachJustificatif: vi.fn(async () => {}) }));
vi.mock('../pdf/feuille-abandon', () => ({ renderFeuilleAbandonPdf: vi.fn(async () => Buffer.from('')) }));
vi.mock('./demande-notifications', () => ({
  notifierAbandonResoumis: vi.fn(async () => {}),
  notifierAbandonSuite: vi.fn(async () => {}),
}));
vi.mock('../log', () => ({ logError: vi.fn() }));

import { reviseAbandon, AbandonForbiddenError, AbandonAttestationError } from './abandon-signing';
import { applyAbandonTransition } from './abandon-transition';
import { editAbandon, getAbandon, recordAbandonEvent, updateAbandon } from './abandons';
import { supersedeSignatures, signDocument } from './signatures';
import { notifierAbandonResoumis } from './demande-notifications';

const REFUSE = {
  id: 'ABF-2026-001',
  group_id: 'g',
  donateur: 'Jean Dupont',
  prenom: 'Jean',
  nom: 'Dupont',
  email: 'jean@ex.org',
  amount_cents: 1000,
  date_depense: '2026-05-10',
  nature: 'Carburant',
  unite_id: null,
  annee_fiscale: '2026',
  status: 'refuse',
  motif_refus: 'Justificatif illisible',
  submitted_by_user_id: 'u-owner',
  notes: null,
};
const FIELDS = {
  donateur: 'Jean Dupont', prenom: 'Jean', nom: 'Dupont', email: 'jean@ex.org',
  amount_cents: 1200, date_depense: '2026-05-10', nature: 'Carburant', unite_id: null,
  annee_fiscale: '2026', notes: null,
};
const owner = { groupId: 'g', userId: 'u-owner', email: 'jean@ex.org', name: 'Jean', role: 'chef' };
const OPTS = { attestation: true };

describe('reviseAbandon — abandon refusé corrigé et renvoyé (#145)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getAbandon).mockResolvedValue(REFUSE as never);
    vi.mocked(editAbandon).mockResolvedValue({ ...REFUSE, status: 'a_traiter', motif_refus: null } as never);
  });

  it('le demandeur renvoie : à traiter, signatures périmées, refus gardé dans l’historique, trésoriers prévenus', async () => {
    const r = await reviseAbandon(owner, REFUSE.id, FIELDS, OPTS);
    expect(r?.status).toBe('a_traiter');
    expect(supersedeSignatures).toHaveBeenCalledWith('abandon', REFUSE.id);
    expect(signDocument).toHaveBeenCalledTimes(1); // le donateur re-signe
    expect(recordAbandonEvent).toHaveBeenCalledWith(REFUSE.id, 'resoumis', {
      motif: 'Justificatif illisible',
      acteurUserId: 'u-owner',
    });
    expect(notifierAbandonResoumis).toHaveBeenCalledWith(
      { groupId: 'g', email: 'jean@ex.org' },
      expect.objectContaining({ id: REFUSE.id, motif_refus: 'Justificatif illisible' }),
      undefined,
    );
  });

  it('un trésorier peut renvoyer à la place du demandeur', async () => {
    const r = await reviseAbandon({ ...owner, userId: 'u-treso', role: 'tresorier' }, REFUSE.id, FIELDS, OPTS);
    expect(r).not.toBeNull();
    expect(notifierAbandonResoumis).toHaveBeenCalled();
  });

  it('un tiers ne peut pas renvoyer : rien n’est écrit', async () => {
    await expect(
      reviseAbandon({ ...owner, userId: 'u-autre' }, REFUSE.id, FIELDS, OPTS),
    ).rejects.toBeInstanceOf(AbandonForbiddenError);
    expect(editAbandon).not.toHaveBeenCalled();
    expect(notifierAbandonResoumis).not.toHaveBeenCalled();
  });

  it('sans attestation : refusé, rien n’est écrit', async () => {
    await expect(
      reviseAbandon(owner, REFUSE.id, FIELDS, { attestation: false }),
    ).rejects.toBeInstanceOf(AbandonAttestationError);
    expect(editAbandon).not.toHaveBeenCalled();
  });

  it('un abandon validé n’est pas modifiable', async () => {
    vi.mocked(getAbandon).mockResolvedValue({ ...REFUSE, status: 'valide' } as never);
    expect(await reviseAbandon(owner, REFUSE.id, FIELDS, OPTS)).toBeNull();
    expect(editAbandon).not.toHaveBeenCalled();
  });

  it('un abandon simplement à traiter modifié ne prévient pas les trésoriers', async () => {
    vi.mocked(getAbandon).mockResolvedValue({ ...REFUSE, status: 'a_traiter', motif_refus: null } as never);
    await reviseAbandon(owner, REFUSE.id, FIELDS, OPTS);
    expect(recordAbandonEvent).not.toHaveBeenCalled();
    expect(notifierAbandonResoumis).not.toHaveBeenCalled();
  });
});

describe('applyAbandonTransition — refus et réouverture dans l’historique (#145)', () => {
  const treso = { groupId: 'g', role: 'tresorier', userId: 'u-treso', email: 't@ex.org', name: 'T' };
  beforeEach(() => vi.clearAllMocks());

  it('refuser enregistre le refus et son motif dans l’historique', async () => {
    vi.mocked(getAbandon).mockResolvedValue({ ...REFUSE, status: 'a_traiter', motif_refus: null } as never);
    vi.mocked(updateAbandon).mockResolvedValue({ ...REFUSE } as never);
    const r = await applyAbandonTransition(treso, REFUSE.id, 'refuse', { motif: 'Doublon' });
    expect(r.ok).toBe(true);
    expect(recordAbandonEvent).toHaveBeenCalledWith(REFUSE.id, 'refuse', {
      motif: 'Doublon',
      acteurUserId: 'u-treso',
    });
  });

  it('le trésorier rouvre un refus : à traiter, motif vidé de la fiche mais gardé dans l’historique', async () => {
    vi.mocked(getAbandon).mockResolvedValue(REFUSE as never);
    vi.mocked(updateAbandon).mockResolvedValue({ ...REFUSE, status: 'a_traiter' } as never);
    const r = await applyAbandonTransition(treso, REFUSE.id, 'a_traiter');
    expect(r.ok).toBe(true);
    expect(updateAbandon).toHaveBeenCalledWith({ groupId: 'g' }, REFUSE.id, {
      status: 'a_traiter',
      motif_refus: null,
    });
    expect(recordAbandonEvent).toHaveBeenCalledWith(REFUSE.id, 'reouvert', {
      motif: 'Justificatif illisible',
      acteurUserId: 'u-treso',
    });
  });

  it('un membre ne peut pas rouvrir', async () => {
    const r = await applyAbandonTransition({ ...treso, role: 'chef' }, REFUSE.id, 'a_traiter');
    expect(r).toMatchObject({ ok: false, reason: 'wrong_role' });
    expect(updateAbandon).not.toHaveBeenCalled();
  });
});
