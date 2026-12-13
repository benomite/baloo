// #80 — L'email d'invitation ne promet rien que Baloo ne fasse pas : le RG
// ne valide pas les abandons (seulement les remboursements, après le
// trésorier) et un chef n'a pas de vue « compta de son unité » (il a ses
// camps). Si un nouveau texte promet une capacité, vérifier qu'elle existe
// dans la navigation du rôle (`components/layout/nav-config.ts`).
import { describe, it, expect, vi, beforeEach } from 'vitest';

const sendMail = vi.fn();
vi.mock('./transport', () => ({ sendMail: (...args: unknown[]) => sendMail(...args) }));

import { sendInvitationEmail } from './invitation';

async function mailFor(role: string): Promise<{ text: string; html: string }> {
  sendMail.mockClear();
  await sendInvitationEmail({
    to: 'x@example.org',
    invitedName: 'Camille',
    inviterName: 'Dominique',
    groupName: 'Groupe test',
    role,
    appUrl: 'https://baloo.example.org',
  });
  const { text, html } = sendMail.mock.calls[0][0] as { text: string; html: string };
  return { text, html };
}

beforeEach(() => sendMail.mockReset());

describe('email d’invitation — pas de fausse promesse', () => {
  it('RG : contresigne les remboursements, pas les abandons, pas de « double validation »', async () => {
    for (const body of Object.values(await mailFor('RG'))) {
      expect(body).toContain('Contresigner les remboursements');
      expect(body).not.toMatch(/abandon/i);
      expect(body).not.toMatch(/double validation/i);
    }
  });

  it('chef : suit les camps de son unité, pas de « compta de ton unité »', async () => {
    for (const body of Object.values(await mailFor('chef'))) {
      expect(body).toContain('Suivre les camps de ton unité');
      expect(body).not.toMatch(/compta de ton unité/i);
    }
  });
});
