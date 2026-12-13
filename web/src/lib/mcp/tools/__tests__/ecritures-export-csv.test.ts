import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools } from './test-helpers';
import { registerEcrituresTools } from '../ecritures';
import { GET } from '@/app/api/ecritures/export/route';

const listEcrituresMock = vi.fn();

vi.mock('@/lib/services/ecritures', () => ({
  listEcritures: (...args: unknown[]) => listEcrituresMock(...args),
  updateEcriture: vi.fn(),
  batchUpdateEcritures: vi.fn(),
}));

vi.mock('@/lib/services/reference', () => ({
  listCategories: async () => [{ id: 'cat-1', name: 'Fournitures, papeterie' }],
  listUnites: async () => [{ id: 'u-1', code: 'PC', name: 'Pionniers' }],
  listModesPaiement: async () => [{ id: 'mp-1', name: 'Carte' }],
  listActivites: async () => [{ id: 'act-1', name: 'Week-end' }],
}));

vi.mock('@/lib/api/route-helpers', () => ({
  requireApiContext: async () => ({ ctx: { groupId: 'g-test', scopeUniteIds: [] } }),
}));

const ECRITURES = [
  {
    id: 'DEP-2026-001',
    date_ecriture: '2026-03-01',
    type: 'depense',
    description: 'Achat "papier", colle',
    amount_cents: 1250,
    unite_id: 'u-1',
    category_id: 'cat-1',
    mode_paiement_id: 'mp-1',
    activite_id: 'act-1',
    status: 'mirror',
    numero_piece: 'P1',
    comptaweb_ecriture_id: 42,
    justif_attendu: 1,
    notes: 'ligne 1\nligne 2',
  },
  {
    id: 'REC-2026-002',
    date_ecriture: '2026-03-02',
    type: 'recette',
    description: 'Cotisation',
    amount_cents: -5,
    unite_id: null,
    category_id: null,
    mode_paiement_id: null,
    activite_id: null,
    status: 'draft',
    numero_piece: null,
    comptaweb_ecriture_id: null,
    justif_attendu: 0,
    notes: null,
  },
];

describe('export_ecritures_csv (parité app ↔ MCP)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    listEcrituresMock.mockResolvedValue({ ecritures: ECRITURES, total: 2 });
  });

  it('renvoie exactement le CSV de la route app sur les mêmes données et filtres', async () => {
    const tools = captureTools(registerEcrituresTools);
    const res = await tools.export_ecritures_csv.handler({
      type: 'depense',
      month: '2026-03',
      unite_id: 'u-1',
    });
    const mcpCsv = (res as { content: Array<{ text: string }> }).content[0].text;

    const appRes = await GET(
      new Request('http://x/api/ecritures/export?type=depense&month=2026-03&unite_id=u-1'),
    );
    // Response.text() retire le BOM : on décode en le conservant.
    const appCsv = new TextDecoder('utf-8', { ignoreBOM: true }).decode(await appRes.arrayBuffer());

    expect(mcpCsv).toBe(appCsv);
    expect(mcpCsv).toContain('id,date,type,description,montant,unite,categorie,mode_paiement,activite,statut,numero_piece,comptaweb_id,justif_attendu,notes');
    expect(mcpCsv).toContain('"Achat ""papier"", colle","12,50",');

    // mêmes filtres transmis au service dans les deux cas
    const [mcpCall, appCall] = listEcrituresMock.mock.calls;
    expect(mcpCall[1]).toEqual(appCall[1]);
    expect(mcpCall[1]).toMatchObject({ type: 'depense', month: '2026-03', unite_id: 'u-1', limit: 10_000 });
  });
});
