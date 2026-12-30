import { describe, it, expect } from 'vitest';
import { reconcile, type CwSnapshotRow, type BalooRow } from '../ecritures-sync-reconcile';

function snap(cwId: number): CwSnapshotRow {
  return {
    cwId, numeroPiece: '', date: '2026-06-10', type: 'depense', montantCents: -1000,
    intitule: 'x', modeTransaction: '', categorieTiers: '', signature: 's',
  };
}
function baloo(id: string, cwId: number, horsJournal: boolean): BalooRow {
  return {
    id, status: 'mirror', comptawebEcritureId: cwId, amountCents: -1000, type: 'depense',
    dateEcriture: '2026-06-10', cwSignature: 's', hasImputation: true, horsJournal,
  };
}

describe('reconcile — une écriture hors journal ne passe pas en supprimee_cw', () => {
  it('ne marque PAS supprimée une écriture hors journal absente du journal', () => {
    const plan = reconcile([snap(1000), snap(2000)], [baloo('ECR-HJ', 1500, true)], { dateToleranceDays: 3 });
    expect(plan.deletions).not.toContain('ECR-HJ');
  });

  it('marque bien supprimée une écriture du journal absente (plage couverte)', () => {
    const plan = reconcile([snap(1000), snap(2000)], [baloo('ECR-OK', 1500, false)], { dateToleranceDays: 3 });
    expect(plan.deletions).toContain('ECR-OK');
  });
});
