import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createClient } from '@libsql/client';
import { wrapClient } from '../db';
import { ensureDeclarationsIntranetSchema } from '../db/business-schema';

const m = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../db', async (orig) => ({ ...(await orig<typeof import('../db')>()), getDb: () => m.db }));

import {
  chargerCorrections,
  construireDeclarations,
  corrigerDeclaration,
  ecarterDeclaration,
  marquerDeclaree,
  periodeSaison,
} from './declarations-intranet';
import type { DonneesBaloo } from '../intranet/rapprochement-paiements';
import type { PaiementFamille } from '../intranet/paiements';
import type { LigneFamille } from '../intranet/reste-a-encaisser';

const baloo: DonneesBaloo = {
  depots_cheques: [
    { id: 'dc1', date: '2026-10-05', montant_centimes: 12000 }, // rapproché ci-dessous
    { id: 'dc2', date: '2026-10-12', montant_centimes: 8000 },
  ],
  depots_ancv: [{ id: 'da1', date: '2026-10-13', montant_centimes: 3000 }],
  depots_especes: [],
  credits_bancaires: [
    { id: 'l1', date: '2026-10-08', montant_centimes: 15000, libelle: 'VIR SEPA DUPONT COTISATION' },
    { id: 'l2', date: '2026-10-09', montant_centimes: 999, libelle: 'SUBVENTION MAIRIE' }, // pas un virement
  ],
};
const paiements: PaiementFamille[] = [
  { date: '2026-10-05', famille: 'Martin', montant_centimes: 12000, type: 'cheque', reference: null },
];
const restes: LigneFamille[] = [
  { famille: 'DUPONT', soldeCents: 15000, statut: 'du' },
  { famille: 'Durand', soldeCents: 500, statut: 'du' },
];

const build = (corr = [] as Parameters<typeof construireDeclarations>[5]) =>
  construireDeclarations(paiements, baloo, '2026-09-01', '2027-08-31', restes, corr);

describe('construireDeclarations', () => {
  it("n'inclut pas les éléments déjà rapprochés d'un paiement Intranet", () => {
    const ids = build().declarations.map((d) => d.source_id);
    expect(ids).not.toContain('dc1');
    expect(ids).not.toContain('l2');
    expect(ids.sort()).toEqual(['da1', 'dc2', 'l1']);
  });

  it('remplit mode, date, montant et raison ; reconnaît la famille dans le libellé', () => {
    const l1 = build().declarations.find((d) => d.source_id === 'l1')!;
    expect(l1).toMatchObject({ famille: 'DUPONT', mode: 'virement', montant_centimes: 15000, date: '2026-10-08', statut: 'proposed' });
    expect(l1.raison).toContain('150,00 €');
    expect(l1.raison).toContain('« DUPONT » reconnu dans le libellé');
    expect(l1.raison).toContain('doit encore exactement 150,00 €');
    const dc2 = build().declarations.find((d) => d.source_id === 'dc2')!;
    expect(dc2).toMatchObject({ famille: null, mode: 'cheque' });
    expect(dc2.raison).toContain('famille à préciser');
    expect(build().declarations.find((d) => d.source_id === 'da1')!.mode).toBe('ancv');
  });

  it('applique les corrections et écarte les propositions écartées', () => {
    const r = build([
      { source: 'depot_cheques', source_id: 'dc2', statut: 'proposed', famille: 'Durand', montant_centimes: 7500, mode: null, date: '2026-10-14' },
      { source: 'ligne_bancaire', source_id: 'l1', statut: 'discarded', famille: null, montant_centimes: null, mode: null, date: null },
    ]);
    expect(r.ecartees).toBe(1);
    expect(r.declarations.map((d) => d.source_id)).toEqual(['da1', 'dc2']);
    const dc2 = r.declarations.find((d) => d.source_id === 'dc2')!;
    expect(dc2).toMatchObject({ famille: 'Durand', montant_centimes: 7500, date: '2026-10-14', corrigee: true });
    expect(dc2.raison).toContain('doit encore 5,00 €');
  });
});

describe('periodeSaison', () => {
  it('va de septembre à août', () => {
    expect(periodeSaison('2025-2026')).toEqual({ du: '2025-09-01', au: '2026-08-31' });
    expect(() => periodeSaison('2025')).toThrow();
  });
});

describe('corrections gardées en base', () => {
  beforeEach(async () => {
    const db = wrapClient(createClient({ url: 'file::memory:' }));
    await ensureDeclarationsIntranetSchema(db);
    m.db = db;
  });

  it('une correction puis un écartement survivent et ne reviennent pas', async () => {
    await corrigerDeclaration('g', 'depot_cheques', 'dc2', { famille: 'Durand', montant_centimes: 7500 });
    let r = build(await chargerCorrections('g'));
    expect(r.declarations.find((d) => d.source_id === 'dc2')).toMatchObject({ famille: 'Durand', montant_centimes: 7500 });

    await ecarterDeclaration('g', 'depot_cheques', 'dc2');
    r = build(await chargerCorrections('g'));
    expect(r.declarations.map((d) => d.source_id)).not.toContain('dc2');
    expect(r.ecartees).toBe(1);

    // Corriger la remet en jeu, en gardant la correction précédente.
    await corrigerDeclaration('g', 'depot_cheques', 'dc2', { date: '2026-10-20' });
    r = build(await chargerCorrections('g'));
    expect(r.declarations.find((d) => d.source_id === 'dc2')).toMatchObject({ famille: 'Durand', date: '2026-10-20' });
  });

  it('une proposition `declared` sort des propositions et n’est plus modifiable', async () => {
    await marquerDeclaree('g', 'ligne_bancaire', 'l1');
    expect(build(await chargerCorrections('g')).declarations.map((d) => d.source_id)).not.toContain('l1');
    await expect(ecarterDeclaration('g', 'ligne_bancaire', 'l1')).rejects.toThrow(/déclarée/);
    await expect(corrigerDeclaration('g', 'ligne_bancaire', 'l1', { famille: 'X' })).rejects.toThrow();
  });

  it('un dépôt peut porter plusieurs déclarations, chacune avec son statut, sans bloquer les autres', async () => {
    const ids = async () =>
      build(await chargerCorrections('g')).declarations
        .filter((d) => d.source_id === 'dc2')
        .map((d) => `${d.part}:${d.famille}:${d.montant_centimes}`);
    await corrigerDeclaration('g', 'depot_cheques', 'dc2', { famille: 'Durand', montant_centimes: 5000 });
    await corrigerDeclaration('g', 'depot_cheques', 'dc2', { famille: 'Martin', montant_centimes: 3000 }, 1);
    expect(await ids()).toEqual(['0:Durand:5000', '1:Martin:3000']);

    // La première déclarée ne retire pas la seconde.
    await marquerDeclaree('g', 'depot_cheques', 'dc2', 0);
    expect(await ids()).toEqual(['1:Martin:3000']);
    // Écarter la seconde n'affecte pas la première (toujours déclarée).
    await ecarterDeclaration('g', 'depot_cheques', 'dc2', 1);
    expect(await ids()).toEqual([]);
    await expect(ecarterDeclaration('g', 'depot_cheques', 'dc2', 0)).rejects.toThrow(/déclarée/);
    // Une partie supplémentaire exige famille et montant.
    await expect(corrigerDeclaration('g', 'depot_cheques', 'dc2', { date: '2026-10-20' }, 2)).rejects.toThrow(/famille et un montant/);
  });

  it('les corrections d’un groupe ne touchent pas un autre', async () => {
    await ecarterDeclaration('g1', 'depot_cheques', 'dc2');
    expect(await chargerCorrections('g2')).toEqual([]);
  });
});
