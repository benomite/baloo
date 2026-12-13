import { describe, it, expect, vi } from 'vitest';

const m = vi.hoisted(() => ({
  prelevements: [] as unknown[],
  ecritures: [] as unknown[],
  cw: [] as unknown[],
}));
vi.mock('../journal-structure', () => ({
  prelevementsNational: async () => ({ du: '', au: '', prelevements: m.prelevements, totalCentimes: 0 }),
}));
vi.mock('@/lib/services/ecritures', () => ({
  listEcritures: async () => ({ ecritures: m.ecritures, total: m.ecritures.length }),
}));
vi.mock('@/lib/comptaweb', () => ({
  withAutoReLogin: async (fn: (c: unknown) => unknown) => fn({}),
  listRapprochementBancaire: async () => ({ ecrituresBancaires: m.cw }),
}));

import { registerIntranetPrelevementsTools } from '../../mcp/tools/intranet-prelevements';
import { captureTools } from '../../mcp/tools/__tests__/test-helpers';

describe('rapprocher_prelevements_national', () => {
  it('rend les trois listes (lignes liées et lignes Comptaweb non rapprochées)', async () => {
    m.prelevements = [
      { date: '2026-10-05', libelle: 'Cotisations', montantCentimes: 12000, sens: 'debit', reference: null },
      { date: '2026-10-20', libelle: 'Autre', montantCentimes: 999, sens: 'debit', reference: null },
    ];
    m.ecritures = [
      {
        id: 'e1',
        date_ecriture: '2026-10-06',
        description: 'Cotis',
        libelle_origine: 'PRLV SGDF',
        type: 'depense',
        amount_cents: 12000,
        ligne_bancaire_id: 42,
      },
      { id: 'e2', date_ecriture: '2026-10-06', description: 'x', libelle_origine: null, type: 'depense', amount_cents: 1, ligne_bancaire_id: null },
    ];
    m.cw = [{ id: 7, dateOperation: '2026-10-10', montantCentimes: -3300, intitule: 'CB RESTO', sousLignes: [] }];

    const tool = captureTools(registerIntranetPrelevementsTools)['rapprocher_prelevements_national'];
    const res = (await tool.handler({ date_debut: '2026-10-01', date_fin: '2026-10-31' })) as {
      content: { text: string }[];
    };
    const out = JSON.parse(res.content[0].text);
    expect(out.rapprochees).toHaveLength(1);
    expect(out.rapprochees[0].banque.id).toBe('ecriture:e1');
    expect(out.debits_bancaires_sans_ligne_intranet.map((l: { id: string }) => l.id)).toEqual(['cw:7']);
    expect(out.lignes_intranet_sans_debit_bancaire).toHaveLength(1);
  });

  it('une ligne bancaire désignée par une écriture brouillon et par Comptaweb n’apparaît qu’une fois', async () => {
    m.prelevements = [];
    m.ecritures = [
      { id: 'e9', date_ecriture: '2026-10-10', description: 'x', libelle_origine: 'CB RESTO', type: 'depense', amount_cents: 3300, ligne_bancaire_id: 7 },
      // ligne découpée en deux sous-lignes : une seule entrée, montants sommés
      { id: 'e10', date_ecriture: '2026-10-12', description: 'a', libelle_origine: 'DSP2', type: 'depense', amount_cents: 1000, ligne_bancaire_id: 8 },
      { id: 'e11', date_ecriture: '2026-10-12', description: 'b', libelle_origine: 'DSP2', type: 'depense', amount_cents: 500, ligne_bancaire_id: 8 },
    ];
    m.cw = [{ id: 7, dateOperation: '2026-10-10', montantCentimes: -3300, intitule: 'CB RESTO', sousLignes: [] }];

    const tool = captureTools(registerIntranetPrelevementsTools)['rapprocher_prelevements_national'];
    const res = (await tool.handler({ date_debut: '2026-10-01', date_fin: '2026-10-31' })) as {
      content: { text: string }[];
    };
    const out = JSON.parse(res.content[0].text);
    expect(out.debits_bancaires_sans_ligne_intranet).toHaveLength(2);
    expect(out.debits_bancaires_sans_ligne_intranet.map((l: { id: string; montantCentimes: number }) => [l.id, l.montantCentimes])).toEqual([
      ['cw:7', 3300],
      ['ecriture:e10', 1500],
    ]);
  });
});
