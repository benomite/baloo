import { beforeEach, describe, expect, it, vi } from 'vitest';

const sendMail = vi.fn(async (_m: { to: string; subject: string; text: string }) => {});
vi.mock('./transport', () => ({ sendMail: (m: { to: string; subject: string; text: string }) => sendMail(m) }));

import { sendRemboursementStatusChangedEmail, sendRemboursementCreatedEmail } from './remboursement';
import { sendAbandonCreatedEmail } from './abandon';
import { sendDepotCreatedEmail } from './depot';

const APP = 'https://baloo.benomite.com';

describe('liens des emails vers la demande', () => {
  beforeEach(() => sendMail.mockClear());

  it('changement de statut de remboursement → page de la demande', async () => {
    await sendRemboursementStatusChangedEmail({
      to: 'a@b.fr', invitedName: null, rbtId: 'RBT-2026-001', natureDescription: 'x',
      amountCents: 1000, newStatus: 'valide_tresorier', appUrl: APP,
    });
    const text = sendMail.mock.calls[0][0].text;
    expect(text).toContain(`${APP}/remboursements/RBT-2026-001`);
    expect(text).not.toContain('localhost');
  });

  it('création de remboursement → page de la demande', async () => {
    await sendRemboursementCreatedEmail({
      to: ['a@b.fr'], rbtId: 'RBT-2026-002', demandeur: 'D', natureDescription: 'x',
      amountCents: 1000, dateDepense: '2026-01-01', appUrl: APP,
    });
    expect(sendMail.mock.calls[0][0].text).toContain(`${APP}/remboursements/RBT-2026-002`);
  });

  it('abandon → page de l’abandon', async () => {
    await sendAbandonCreatedEmail({
      to: ['a@b.fr'], abandonId: 'ABD-2026-001', donateur: 'D', natureDescription: 'x',
      amountCents: 1000, dateDepense: '2026-01-01', appUrl: APP,
    });
    expect(sendMail.mock.calls[0][0].text).toContain(`${APP}/abandons/ABD-2026-001`);
  });

  it('dépôt de justificatif → page du dépôt', async () => {
    await sendDepotCreatedEmail({
      to: ['a@b.fr'], depotId: 'DEP-2026-001', titre: 'T', deposeur: 'D', appUrl: APP,
    });
    expect(sendMail.mock.calls[0][0].text).toContain(`${APP}/depots/DEP-2026-001`);
  });
});
