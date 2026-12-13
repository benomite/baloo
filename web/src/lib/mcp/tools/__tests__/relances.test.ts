import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { captureTools } from './test-helpers';
import { registerRelanceTools } from '../relances';

const sendMail = vi.fn(async (_m: { to: string; subject: string; text: string }) => {});
vi.mock('../../../email/transport', () => ({
  sendMail: (m: { to: string; subject: string; text: string }) => sendMail(m),
}));

const ECRITURE = {
  id: 'ECR-1',
  description: 'Courses camp',
  amount_cents: 4250,
  type: 'depense',
  date_ecriture: '2026-05-10',
};
vi.mock('../../../db', () => ({
  getDb: () => ({
    prepare: (sql: string) => ({
      get: async (...args: unknown[]) => {
        if (sql.includes('FROM users')) return { nom_affichage: 'Tina Trésorière' };
        return args[0] === 'ECR-1' && args[1] === 'g-test' ? ECRITURE : undefined;
      },
    }),
  }),
}));

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0].text;
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

describe('send_relance_justificatif', () => {
  const saved = { auth: process.env.AUTH_URL, next: process.env.NEXTAUTH_URL };
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.AUTH_URL = 'https://baloo.example.org';
    delete process.env.NEXTAUTH_URL;
  });
  afterEach(() => {
    if (saved.auth === undefined) delete process.env.AUTH_URL;
    else process.env.AUTH_URL = saved.auth;
    if (saved.next === undefined) delete process.env.NEXTAUTH_URL;
    else process.env.NEXTAUTH_URL = saved.next;
  });

  it('envoie le mail avec le lien de production', async () => {
    const tools = captureTools(registerRelanceTools, { role: 'tresorier' });
    const r = await tools.send_relance_justificatif.handler({ ecriture_id: 'ECR-1', destinataire: 'a@b.fr' });
    expect(text(r)).toContain('a@b.fr');
    expect(sendMail).toHaveBeenCalledTimes(1);
    const mail = sendMail.mock.calls[0][0];
    expect(mail.to).toBe('a@b.fr');
    expect(mail.text).toContain('https://baloo.example.org/depot');
    expect(mail.text).toContain('Tina Trésorière');
    expect(mail.text).not.toContain('localhost');
  });

  it('refuse un rôle non autorisé sans envoyer', async () => {
    const tools = captureTools(registerRelanceTools, { role: 'chef' });
    const r = await tools.send_relance_justificatif.handler({ ecriture_id: 'ECR-1', destinataire: 'a@b.fr' });
    expect(isError(r)).toBe(true);
    expect(text(r)).toContain('réservée');
    expect(sendMail).not.toHaveBeenCalled();
  });

  it('refuse si AUTH_URL est localhost ou absent', async () => {
    const tools = captureTools(registerRelanceTools, { role: 'RG' });
    process.env.AUTH_URL = 'http://localhost:3000';
    let r = await tools.send_relance_justificatif.handler({ ecriture_id: 'ECR-1', destinataire: 'a@b.fr' });
    expect(isError(r)).toBe(true);
    delete process.env.AUTH_URL;
    r = await tools.send_relance_justificatif.handler({ ecriture_id: 'ECR-1', destinataire: 'a@b.fr' });
    expect(isError(r)).toBe(true);
    expect(sendMail).not.toHaveBeenCalled();
  });

  it("refuse une écriture d'un autre groupe", async () => {
    const tools = captureTools(registerRelanceTools, { role: 'tresorier', groupId: 'g-autre' });
    const r = await tools.send_relance_justificatif.handler({ ecriture_id: 'ECR-1', destinataire: 'a@b.fr' });
    expect(text(r)).toContain('introuvable');
    expect(sendMail).not.toHaveBeenCalled();
  });
});
