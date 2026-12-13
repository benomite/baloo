import { describe, it, expect, vi } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';

const getQueFaire = vi.fn(async (...args: unknown[]) => ({
  args,
  date: '2026-12-13',
  resume: 'Rien en attente : tout est à jour.',
  total: 0,
  compteurs: [],
  items: [],
  suite: null,
}));

vi.mock('@/lib/db', () => ({ getDb: () => 'db' }));
vi.mock('@/lib/services/depots', () => ({ ensureDepotsSchema: vi.fn(async () => {}) }));
vi.mock('@/lib/services/que-faire', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/services/que-faire')>()),
  getQueFaire: (...args: unknown[]) => getQueFaire(...args),
}));

import { registerQueFaireTools } from '../que-faire';
import { registerAllTools } from '../../register-all';

describe('que_faire (#74)', () => {
  const tools = captureTools(registerQueFaireTools);

  it('expose un tool unique que_faire, avec categorie / limit / offset', () => {
    expect(Object.keys(tools)).toEqual(['que_faire']);
    expect(Object.keys(tools.que_faire.schema).sort()).toEqual(['categorie', 'limit', 'offset']);
    expect(tools.que_faire.description).toContain('que dois-je faire maintenant');
  });

  it('passe le groupe du contexte, la date du jour et la pagination au service', async () => {
    const r = await tools.que_faire.handler({ categorie: 'brouillon_incomplet', limit: 5, offset: 5 });
    expect(getQueFaire).toHaveBeenCalledWith('db', 'g-test', expect.objectContaining({
      categorie: 'brouillon_incomplet', limit: 5, offset: 5,
      today: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    }));
    expect((parseToolResult(r) as { resume: string }).resume).toContain('Rien en attente');
  });

  it('est enregistré dans le serveur MCP', () => {
    const names: string[] = [];
    registerAllTools({ tool: (n: string) => names.push(n), registerTool: (n: string) => names.push(n) } as never, {
      userId: 'u', groupId: 'g', role: 'tresorier', scopeUniteIds: [], scope: '', clientId: 'c',
    } as never);
    expect(names).toContain('que_faire');
  });
});
