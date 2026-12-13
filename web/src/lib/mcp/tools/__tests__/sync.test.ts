// Tests sentinelles des tools MCP sync_run + sync_status (Phase 2 Task 5).
//
// Convention : on ne re-teste pas la logique de runSyncCycle / getSyncStatus
// (déjà couverte par sync-cycle.test.ts) — seulement la surface MCP :
// noms exposés, schémas, routage du retour.

import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { parseToolResult } from './test-helpers';
import { registerSyncTools, withSyncFresh } from '../sync';

vi.mock('@/lib/services/sync-cycle', () => ({
  runSyncCycle: vi.fn(async () => ({
    sync_run_id: 'SYNC-2026-001',
    status: 'ok',
    promoted_to_mirror: 2,
    new_drafts: 1,
    updated_drafts: 0,
    divergent_detected: 0,
    duration_ms: 1234,
  })),
  getSyncStatus: vi.fn(async () => ({
    group_id: 'g-test',
    last_run: null,
    is_running: false,
    stale: true,
    throttle_until: null,
  })),
  ensureSyncFresh: vi.fn(async () => undefined),
}));

vi.mock('@/lib/db', () => ({
  getDb: vi.fn(() => ({} as never)),
}));

describe('sync MCP tools (Phase 2 Task 5)', () => {
  // Vrai McpServer + Client en mémoire : les appels passent par la validation
  // d'entrée du SDK, comme un client réel.
  const tools = {
    sync_run: {
      handler: (input: Record<string, unknown> = {}) =>
        client.callTool({ name: 'sync_run', arguments: input }),
    },
    sync_status: {
      handler: () => client.callTool({ name: 'sync_status', arguments: {} }),
    },
  };
  let client: Client;
  let listed: Array<{ name: string; inputSchema: { properties?: Record<string, unknown> } }>;

  beforeAll(async () => {
    const server = new McpServer({ name: 'test', version: '0.0.0' });
    registerSyncTools(server, {
      userId: 'u-test',
      groupId: 'g-test',
      role: 'tresorier',
      scopeUniteIds: [],
      scope: 'mcp:read mcp:write',
      clientId: 'client-test',
    });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    client = new Client({ name: 'test-client', version: '0.0.0' });
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    listed = (await client.listTools()).tools as typeof listed;
  });
  beforeEach(() => vi.clearAllMocks());

  it('expose les 2 tools attendus', () => {
    expect(listed.map((t) => t.name).sort()).toEqual(['sync_run', 'sync_status']);
  });

  it('sync_run accepte un schema avec force optionnel, sans scope', () => {
    const props = listed.find((t) => t.name === 'sync_run')!.inputSchema.properties ?? {};
    expect(props).toHaveProperty('force');
    expect(props).not.toHaveProperty('scope');
  });

  it('sync_run retourne le SyncCycleResult sérialisé', async () => {
    const r = await tools.sync_run.handler({});
    const parsed = parseToolResult(r) as { status: string; promoted_to_mirror: number };
    expect(parsed.status).toBe('ok');
    expect(parsed.promoted_to_mirror).toBe(2);
  });

  it('sync_run propage force=true au service', async () => {
    const mod = await import('@/lib/services/sync-cycle');
    await tools.sync_run.handler({ force: true });
    expect(mod.runSyncCycle).toHaveBeenCalledWith(
      expect.anything(),
      'g-test',
      expect.objectContaining({ trigger: 'mcp', force: true }),
    );
  });

  it('sync_run par défaut envoie force=false', async () => {
    const mod = await import('@/lib/services/sync-cycle');
    await tools.sync_run.handler({});
    expect(mod.runSyncCycle).toHaveBeenCalledWith(
      expect.anything(),
      'g-test',
      expect.objectContaining({ trigger: 'mcp', force: false }),
    );
  });

  it("sync_run n'expose plus scope et l'ignore avec une note s'il est passé", async () => {
    const r = await tools.sync_run.handler({ scope: 'exercice' });
    expect((r as { isError?: boolean }).isError).toBeFalsy();
    const parsed = parseToolResult(r) as { status: string; note?: string };
    expect(parsed.status).toBe('ok');
    expect(parsed.note).toContain('scope');
    const mod = await import('@/lib/services/sync-cycle');
    expect(mod.runSyncCycle).toHaveBeenCalledWith(
      expect.anything(),
      'g-test',
      expect.not.objectContaining({ scope: expect.anything() }),
    );
    const sans = parseToolResult(await tools.sync_run.handler({})) as { note?: string };
    expect(sans.note).toBeUndefined();
  });

  it('sync_run marque isError quand status=failed', async () => {
    const mod = await import('@/lib/services/sync-cycle');
    vi.mocked(mod.runSyncCycle).mockResolvedValueOnce({
      sync_run_id: 'SYNC-2026-002',
      status: 'failed',
      promoted_to_mirror: 0,
      new_drafts: 0,
      updated_drafts: 0,
      divergent_detected: 0,
      updated_mirror: 0,
      supprimee_cw_detected: 0,
      imported_from_cw: 0,
      link_suggestions_created: 0,
      detail_fetches: 0,
      remaining: 0,
      exercices: [],
      scope: 'recent',
      duration_ms: 0,
      caisse: null,
      error_message: 'CW down',
    });
    const r = (await tools.sync_run.handler({})) as { isError?: boolean };
    expect(r.isError).toBe(true);
  });

  it('sync_status retourne le statut sérialisé', async () => {
    const r = await tools.sync_status.handler();
    const parsed = parseToolResult(r) as { stale: boolean; group_id: string };
    expect(parsed.stale).toBe(true);
    expect(parsed.group_id).toBe('g-test');
  });
});

describe('withSyncFresh', () => {
  beforeEach(() => vi.clearAllMocks());

  it('appelle ensureSyncFresh puis exécute fn', async () => {
    const mod = await import('@/lib/services/sync-cycle');
    const fn = vi.fn(async () => 'result');
    const out = await withSyncFresh('g-test', fn);
    expect(out).toBe('result');
    expect(mod.ensureSyncFresh).toHaveBeenCalledWith(
      expect.anything(),
      'g-test',
      'mcp',
    );
    expect(fn).toHaveBeenCalled();
  });

  it("ne masque pas l'exception levée par fn", async () => {
    const fn = vi.fn(async () => {
      throw new Error('boom');
    });
    await expect(withSyncFresh('g-test', fn)).rejects.toThrow('boom');
  });
});
