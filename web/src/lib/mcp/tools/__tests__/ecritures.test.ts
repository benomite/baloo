import { describe, it, expect, vi, beforeEach } from 'vitest';
import { captureTools, parseToolResult } from './test-helpers';
import { registerEcrituresTools } from '../ecritures';

const listEcrituresMock = vi.fn();
const updateEcritureMock = vi.fn();
const batchUpdateEcrituresMock = vi.fn();
const ventilateDraftMock = vi.fn();
const sortirMock = vi.fn();

vi.mock('@/lib/services/ecritures', () => ({
  listEcritures: (...args: unknown[]) => listEcrituresMock(...args),
  updateEcriture: (...args: unknown[]) => updateEcritureMock(...args),
  batchUpdateEcritures: (...args: unknown[]) => batchUpdateEcrituresMock(...args),
}));

vi.mock('@/lib/services/ecritures-ventilate', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    ventilateDraft: (...args: unknown[]) => ventilateDraftMock(...args),
    sortirDuGroupeVentilation: (...args: unknown[]) => sortirMock(...args),
  };
});

vi.mock('@/lib/services/ecritures-status', async (orig) => {
  const actual = (await orig()) as Record<string, unknown>;
  return {
    ...actual,
    pendingStatuses: () => ['draft', 'pending_cw', 'pending_sync'] as string[],
  };
});

describe('ecritures tools (Vague 4 — étendus)', () => {
  const tools = captureTools(registerEcrituresTools);

  beforeEach(() => {
    vi.clearAllMocks();
    listEcrituresMock.mockResolvedValue({
      ecritures: [
        {
          id: 'DEP-2026-001',
          status: 'mirror',
          comptaweb_ecriture_id: 12345,
          notes: null,
          justif_attendu: 1,
        },
      ],
      total: 1,
    });
  });

  it('expose list_ecritures + update_ecriture + batch_update_ecritures + ventiler_ecriture + fusionner_brouillons (sans create_ecriture)', () => {
    expect(Object.keys(tools).sort()).toEqual([
      'batch_update_ecritures',
      'export_ecritures_csv',
      'fusionner_brouillons',
      'list_ecritures',
      'sortir_du_groupe_ventilation',
      'update_ecriture',
      'ventiler_ecriture',
    ]);
  });

  // ─── list_ecritures étendu ─────────────────────────────────────────────

  it('list_ecritures retourne l’enveloppe commune (items, total, limit, offset, has_more, fraîcheur)', async () => {
    const r = await tools.list_ecritures.handler({});
    const parsed = parseToolResult(r) as {
      items: Array<{ id: string }>;
      total: number;
      limit: number;
      offset: number;
      has_more: boolean;
      source: string;
      last_sync_at: string | null;
    };
    expect(parsed.items[0].id).toBe('DEP-2026-001');
    expect(parsed.total).toBe(1);
    expect(parsed.limit).toBe(50);
    expect(parsed.offset).toBe(0);
    expect(parsed.has_more).toBe(false);
    expect(parsed.source).toBe('comptaweb_copy');
    expect(parsed).toHaveProperty('last_sync_at');
  });

  it('list_ecritures accepte status string ou array', async () => {
    await tools.list_ecritures.handler({ status: 'draft' });
    expect(listEcrituresMock).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({ status: 'draft' }),
    );

    await tools.list_ecritures.handler({ status: ['draft', 'pending_cw'] });
    expect(listEcrituresMock).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({ statusIn: ['draft', 'pending_cw'] }),
    );
  });

  it('list_ecritures pending_only=true mappe sur la sémantique pendingStatuses', async () => {
    await tools.list_ecritures.handler({ pending_only: true });
    expect(listEcrituresMock).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({ statusIn: ['draft', 'pending_cw', 'pending_sync'] }),
    );
  });

  it('list_ecritures accepte carte_id / mode_paiement_id', async () => {
    await tools.list_ecritures.handler({ carte_id: 'carte-cb-x', mode_paiement_id: 'mp-1' });
    expect(listEcrituresMock).toHaveBeenLastCalledWith(
      expect.any(Object),
      expect.objectContaining({ carte_id: 'carte-cb-x', mode_paiement_id: 'mp-1' }),
    );
  });

  it('list_ecritures filtre par comptaweb_ecriture_id (post-filter)', async () => {
    const r = await tools.list_ecritures.handler({ comptaweb_ecriture_id: 12345 });
    const parsed = parseToolResult(r) as { items: Array<{ id: string }>; total: number };
    expect(parsed.items).toHaveLength(1);

    const r2 = await tools.list_ecritures.handler({ comptaweb_ecriture_id: 99999 });
    const parsed2 = parseToolResult(r2) as { items: Array<unknown>; total: number };
    expect(parsed2.items).toHaveLength(0);
  });

  // ─── update_ecriture ───────────────────────────────────────────────────

  it("update_ecriture expose les champs d'imputation (éditables sur un brouillon)", () => {
    const schema = tools.update_ecriture.schema as Record<string, unknown>;
    const keys = Object.keys(schema);
    // Champs Baloo-only toujours présents.
    expect(keys).toContain('notes');
    expect(keys).toContain('justif_attendu');
    // Champs d'imputation désormais exposés : modifiables tant que l'écriture
    // est un brouillon, ignorés par le service `updateEcriture` si elle est
    // déjà dans CW (mirror/divergent). C'est ce qui permet de catégoriser un
    // draft sans le recréer dans Comptaweb.
    for (const k of ['category_id', 'unite_id', 'activite_id', 'mode_paiement_id', 'carte_id']) {
      expect(keys).toContain(k);
    }
  });

  it('update_ecriture met à jour les notes', async () => {
    updateEcritureMock.mockResolvedValue({
      id: 'DEP-2026-001',
      status: 'mirror',
      notes: 'Notes du trésorier',
      justif_attendu: 1,
    });
    const r = await tools.update_ecriture.handler({
      id: 'DEP-2026-001',
      notes: 'Notes du trésorier',
    });
    const parsed = parseToolResult(r) as { ok: boolean; ecriture: { notes: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.ecriture.notes).toBe('Notes du trésorier');
  });

  it("update_ecriture transmet la catégorisation d'un brouillon au service (sans push CW)", async () => {
    updateEcritureMock.mockResolvedValue({
      id: 'DEP-2026-009',
      status: 'draft',
      category_id: 'cat-x',
      unite_id: 'unite-y',
      activite_id: 'act-z',
      notes: null,
      justif_attendu: 1,
    });
    const r = await tools.update_ecriture.handler({
      id: 'DEP-2026-009',
      category_id: 'cat-x',
      unite_id: 'unite-y',
      activite_id: 'act-z',
    });
    const parsed = parseToolResult(r) as { ok: boolean; ecriture: { category_id: string } };
    expect(parsed.ok).toBe(true);
    expect(parsed.ecriture.category_id).toBe('cat-x');
    // Le handler doit transmettre l'imputation telle quelle au service ;
    // updateEcriture ne pousse RIEN dans CW (simple UPDATE local sur le draft).
    expect(updateEcritureMock).toHaveBeenCalledWith(
      expect.anything(),
      'DEP-2026-009',
      expect.objectContaining({ category_id: 'cat-x', unite_id: 'unite-y', activite_id: 'act-z' }),
    );
  });

  it('update_ecriture introuvable → message clair', async () => {
    updateEcritureMock.mockResolvedValue(null);
    const r = await tools.update_ecriture.handler({ id: 'DEP-INVALID', notes: 'x' });
    expect(parseToolResult(r) as string).toContain('introuvable');
  });

  it('update_ecriture documente la sémantique brouillon-éditable / mirror-verrouillé', () => {
    const d = tools.update_ecriture.description;
    expect(d).toMatch(/brouillon/i);
    expect(d).toMatch(/Comptaweb/);
  });

  // ─── batch_update_ecritures ────────────────────────────────────────────

  it('batch_update_ecritures transmet ids + patch au service et retourne updated/skipped', async () => {
    batchUpdateEcrituresMock.mockResolvedValue({ updated: 3, skipped: 1 });
    const r = await tools.batch_update_ecritures.handler({
      ids: ['DEP-2026-001', 'DEP-2026-002', 'DEP-2026-003', 'DEP-2026-004'],
      patch: { category_id: 'cat-x', unite_id: 'unite-y' },
    });
    expect(batchUpdateEcrituresMock).toHaveBeenCalledWith(
      expect.any(Object),
      ['DEP-2026-001', 'DEP-2026-002', 'DEP-2026-003', 'DEP-2026-004'],
      expect.objectContaining({ category_id: 'cat-x', unite_id: 'unite-y' }),
    );
    const parsed = parseToolResult(r) as { updated: number; skipped: number };
    expect(parsed.updated).toBe(3);
    expect(parsed.skipped).toBe(1);
  });

  it('batch_update_ecritures : le champ status est absent du schéma', () => {
    const schema = tools.batch_update_ecritures.schema as Record<string, unknown>;
    const patchSchema = schema.patch as Record<string, unknown>;
    // Le patch est un z.object(), son shape est accessible via .shape dans zod
    // mais le test-helper capture le schéma brut. On vérifie que status n'y figure pas.
    expect(String(JSON.stringify(patchSchema))).not.toContain('"status"');
  });
  // ─── rapport champ par champ (#130) ────────────────────────────────────

  it('update_ecriture sur un brouillon : tous les champs demandés sont appliqués', async () => {
    updateEcritureMock.mockResolvedValue({ id: 'ECR-1', status: 'draft', type: 'depense', notes: 'n', justif_attendu: 1 });
    const r = await tools.update_ecriture.handler({ id: 'ECR-1', category_id: 'cat-x', montant: '42,50', notes: 'n' });
    const parsed = parseToolResult(r) as { ok: boolean; applied: string[]; not_applied: unknown[] };
    expect((r as { isError?: boolean }).isError).toBeUndefined();
    expect([...parsed.applied].sort()).toEqual(['amount_cents', 'category_id', 'notes']);
    expect(parsed.not_applied).toEqual([]);
  });

  it('update_ecriture sur une écriture miroir : mixte, les champs CW sont listés avec la raison', async () => {
    updateEcritureMock.mockResolvedValue({ id: 'ECR-2', status: 'mirror', type: 'depense', notes: 'n', justif_attendu: 1 });
    const r = await tools.update_ecriture.handler({ id: 'ECR-2', category_id: 'cat-x', unite_id: 'u', notes: 'n' });
    const parsed = parseToolResult(r) as {
      ok: boolean;
      applied: string[];
      not_applied: { field: string; reason: string }[];
    };
    expect((r as { isError?: boolean }).isError).toBeUndefined();
    expect(parsed.applied).toEqual(['notes']);
    expect(parsed.not_applied.map((n) => n.field).sort()).toEqual(['category_id', 'unite_id']);
    expect(parsed.not_applied[0].reason).toMatch(/modifie-la dans Comptaweb/);
  });

  it('update_ecriture sur une écriture miroir avec seulement des champs Comptaweb : erreur MCP', async () => {
    updateEcritureMock.mockResolvedValue({ id: 'ECR-2', status: 'divergent', type: 'depense', notes: null, justif_attendu: 1 });
    const r = (await tools.update_ecriture.handler({ id: 'ECR-2', category_id: 'cat-x', montant: '10,00' })) as {
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    const text = parseToolResult(r) as string;
    expect(text).toMatch(/Aucun champ/);
    expect(text).toContain('category_id');
    expect(text).toContain('amount_cents');
    expect(text).toMatch(/Comptaweb/);
  });

  it('batch_update_ecritures rapporte par écriture appliqué / non appliqué', async () => {
    batchUpdateEcrituresMock.mockResolvedValue({
      updated: 1,
      skipped: 1,
      entries: [
        { id: 'ECR-1', applied: ['category_id'], not_applied: [] },
        { id: 'ECR-2', applied: [], not_applied: [{ field: 'category_id', reason: "l'écriture est dans Comptaweb" }] },
      ],
    });
    const r = await tools.batch_update_ecritures.handler({ ids: ['ECR-1', 'ECR-2'], patch: { category_id: 'c' } });
    expect((r as { isError?: boolean }).isError).toBeUndefined();
    const parsed = parseToolResult(r) as { entries: { id: string; applied: string[] }[] };
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[1].applied).toEqual([]);
  });

  it("batch_update_ecritures : erreur MCP si rien n'a pu être appliqué sur aucune écriture", async () => {
    batchUpdateEcrituresMock.mockResolvedValue({
      updated: 0,
      skipped: 1,
      entries: [
        { id: 'ECR-2', applied: [], not_applied: [{ field: 'category_id', reason: "l'écriture est dans Comptaweb" }] },
      ],
    });
    const r = (await tools.batch_update_ecritures.handler({ ids: ['ECR-2'], patch: { category_id: 'c' } })) as {
      isError?: boolean;
    };
    expect(r.isError).toBe(true);
    expect(parseToolResult(r) as string).toContain('ECR-2');
  });

  // ─── ventiler_ecriture ─────────────────────────────────────────────────

  it('ventiler_ecriture convertit les montants FR en cents et délègue au service', async () => {
    ventilateDraftMock.mockResolvedValue({ ok: true, ventilation_group_id: 'vg_1', ids: ['ECR-1', 'ECR-2'] });
    await tools.ventiler_ecriture.handler({
      id: 'ECR-1',
      ventilations: [
        { montant: '150,00', category_id: 'cat-part', unite_id: 'u-lj', activite_id: 'act-1' },
        { montant: '150,00', category_id: 'cat-part', unite_id: 'u-sg', activite_id: 'act-1' },
      ],
    });
    expect(ventilateDraftMock).toHaveBeenCalledWith(
      expect.any(Object),
      'ECR-1',
      [
        { amount_cents: 15000, category_id: 'cat-part', unite_id: 'u-lj', activite_id: 'act-1' },
        { amount_cents: 15000, category_id: 'cat-part', unite_id: 'u-sg', activite_id: 'act-1' },
      ],
    );
  });

  it('ventiler_ecriture retourne les ids créés et le groupe de ventilation', async () => {
    ventilateDraftMock.mockResolvedValue({ ok: true, ventilation_group_id: 'vg_1', ids: ['ECR-1', 'ECR-2'] });
    const r = await tools.ventiler_ecriture.handler({
      id: 'ECR-1',
      ventilations: [
        { montant: '150,00' },
        { montant: '150,00' },
      ],
    });
    const parsed = parseToolResult(r) as { ok: boolean; ventilation_group_id: string; ids: string[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.ventilation_group_id).toBe('vg_1');
    expect(parsed.ids).toEqual(['ECR-1', 'ECR-2']);
  });

  it('ventiler_ecriture accepte une imputation partielle (catégorie à compléter ensuite)', async () => {
    ventilateDraftMock.mockResolvedValue({ ok: true, ventilation_group_id: 'vg_1', ids: ['ECR-1', 'ECR-2'] });
    await tools.ventiler_ecriture.handler({
      id: 'ECR-1',
      ventilations: [{ montant: '10,00' }, { montant: '20,00' }],
    });
    expect(ventilateDraftMock).toHaveBeenCalledWith(
      expect.any(Object),
      'ECR-1',
      [
        { amount_cents: 1000, category_id: null, unite_id: null, activite_id: null },
        { amount_cents: 2000, category_id: null, unite_id: null, activite_id: null },
      ],
    );
  });

  it('ventiler_ecriture traduit un refus du service en message métier', async () => {
    ventilateDraftMock.mockResolvedValue({ ok: false, reason: 'sum_mismatch' });
    const r = await tools.ventiler_ecriture.handler({
      id: 'ECR-1',
      ventilations: [{ montant: '10,00' }, { montant: '5,00' }],
    });
    expect(parseToolResult(r) as string).toContain('somme');
  });

  it('ventiler_ecriture refuse une écriture déjà dans Comptaweb avec un message explicite', async () => {
    ventilateDraftMock.mockResolvedValue({ ok: false, reason: 'in_cw' });
    const r = await tools.ventiler_ecriture.handler({
      id: 'ECR-1',
      ventilations: [{ montant: '10,00' }],
    });
    expect(parseToolResult(r) as string).toContain('Comptaweb');
  });

  it('ventiler_ecriture documente la refusion en une seule ventilation', () => {
    expect(tools.ventiler_ecriture.description).toMatch(/refusionn|une seule ventilation/i);
  });

  it("ventiler_ecriture, bloqué par une ligne qui n'est pas un brouillon, indique comment l'en sortir (#192)", async () => {
    ventilateDraftMock.mockResolvedValue({ ok: false, reason: 'member_not_draft' });
    const r = await tools.ventiler_ecriture.handler({ id: 'ECR-1', ventilations: [{ montant: '10,00' }] });
    expect(parseToolResult(r) as string).toContain('sortir_du_groupe_ventilation');
  });

  // ─── sortir_du_groupe_ventilation (#192) ───────────────────────────────

  it('sortir_du_groupe_ventilation délègue au service et rend le total restant', async () => {
    sortirMock.mockResolvedValue({
      ok: true, ventilation_group_id: 'vg_1', restants: ['ECR-1', 'ECR-3'],
      total_restant_cents: 10000, ligne_bancaire_detachee: 19100001,
    });
    const r = await tools.sortir_du_groupe_ventilation.handler({ id: 'ECR-2' });
    expect(sortirMock).toHaveBeenCalledWith(expect.any(Object), 'ECR-2');
    expect(parseToolResult(r)).toMatchObject({
      ok: true, ventilation_group_id: 'vg_1', restants: ['ECR-1', 'ECR-3'],
      total_restant_cents: 10000, ligne_bancaire_detachee: 19100001,
    });
  });

  it('sortir_du_groupe_ventilation traduit un refus en message métier', async () => {
    sortirMock.mockResolvedValue({ ok: false, reason: 'is_draft' });
    const r = await tools.sortir_du_groupe_ventilation.handler({ id: 'ECR-2' });
    expect(parseToolResult(r) as string).toContain('ventiler_ecriture');
  });
});
