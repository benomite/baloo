import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../db', () => ({
  getDb: vi.fn(() => ({
    prepare: vi.fn(() => ({ get: vi.fn(async () => ({ nom: 'Groupe' })) })),
  })),
}));
vi.mock('./remboursements', () => ({
  getRemboursement: vi.fn(async () => ({ id: 'RBT-1', group_id: 'g', status: 'a_traiter' })),
  listLignes: vi.fn(async () => []),
  computeRemboursementHash: vi.fn(() => 'hash'),
  updateRemboursement: vi.fn(async () => ({})),
}));
vi.mock('./signatures', () => ({
  signDocument: vi.fn(async () => {}),
  listSignatures: vi.fn(async () => []),
  supersedeSignaturesExcept: vi.fn(async () => 2),
  supersedeSignatures: vi.fn(async () => 3),
}));
vi.mock('./justificatifs', () => ({ attachJustificatif: vi.fn(async () => {}) }));
vi.mock('../pdf/feuille-remboursement', () => ({
  renderFeuilleRemboursementPdf: vi.fn(async () => Buffer.from('pdf')),
}));
vi.mock('./demande-notifications', () => ({
  notifierRgAContresigner: vi.fn(async () => {}),
  notifierRemboursementRessoumis: vi.fn(async () => {}),
}));
vi.mock('../email/remboursement', () => ({
  sendRemboursementStatusChangedEmail: vi.fn(async () => {}),
}));
vi.mock('../log', () => ({ logError: vi.fn() }));

import { applyRemboursementTransition } from './remboursement-transition';
import { getRemboursement } from './remboursements';
import { supersedeSignaturesExcept, supersedeSignatures } from './signatures';
import { attachJustificatif } from './justificatifs';
import { renderFeuilleRemboursementPdf } from '../pdf/feuille-remboursement';

const REFUSE = {
  id: 'RBT-1',
  group_id: 'g',
  status: 'refuse',
  motif_refus: 'Justif illisible',
  submitted_by_user_id: 'u-owner',
  nature: 'Transport',
  total_cents: 1000,
  amount_cents: 1000,
  ecriture_id: null,
};
const owner = {
  groupId: 'g',
  role: 'chef',
  userId: 'u-owner',
  email: 'o@x.org',
  name: 'Owner',
  scopeUniteIds: [],
};

describe('resoumission sans modification (#144)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(getRemboursement).mockResolvedValue(REFUSE as never);
  });

  it('périme les validations mais garde la signature du demandeur, et régénère la feuille', async () => {
    const r = await applyRemboursementTransition(owner, 'RBT-1', 'a_traiter');
    expect(r).toEqual({ ok: true });
    expect(supersedeSignaturesExcept).toHaveBeenCalledWith('remboursement', 'RBT-1', ['demandeur']);
    expect(supersedeSignatures).not.toHaveBeenCalled();
    expect(renderFeuilleRemboursementPdf).toHaveBeenCalledTimes(1);
    expect(attachJustificatif).toHaveBeenCalledWith(
      { groupId: 'g' },
      expect.objectContaining({ entity_type: 'remboursement_feuille', entity_id: 'RBT-1' }),
    );
  });

  it("ne régénère pas la feuille s'il n'y avait aucune validation à périmer", async () => {
    vi.mocked(supersedeSignaturesExcept).mockResolvedValueOnce(0);
    await applyRemboursementTransition(owner, 'RBT-1', 'a_traiter');
    expect(renderFeuilleRemboursementPdf).not.toHaveBeenCalled();
  });
});
