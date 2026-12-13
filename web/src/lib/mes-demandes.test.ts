import { describe, it, expect } from 'vitest';
import { buildDemandes, splitMineAndUnit } from './mes-demandes';

const depot = {
  id: 'DEP-1',
  titre: 'Tickets métro',
  amount_cents: 1250,
  date_estimee: '2026-11-02',
  statut: 'a_traiter',
  created_at: '2026-11-02T10:00:00Z',
};
const rembs = {
  id: 'RBT-1',
  demandeur: 'Alice',
  nature: 'Courses goûter',
  amount_cents: 4200,
  total_cents: 4200,
  date_depense: '2026-11-03',
  status: 'valide_tresorier',
  created_at: '2026-11-03T10:00:00Z',
  submitted_by_user_id: 'u-alice',
};
const abandon = {
  id: 'ABF-1',
  nature: 'Essence camp',
  amount_cents: 9000,
  date_depense: '2026-11-01',
  status: 'envoye_national',
  cerfa_emis: 1,
  created_at: '2026-11-01T10:00:00Z',
};

describe('buildDemandes — dépôts, remboursements et dons au même endroit (#80)', () => {
  it('réunit les trois sortes, la plus récente d’abord, chacune avec son statut décrit', () => {
    const items = buildDemandes({ depots: [depot], rembs: [rembs], abandons: [abandon] });
    expect(items.map((i) => [i.kind, i.id])).toEqual([
      ['rembs', 'RBT-1'],
      ['depot', 'DEP-1'],
      ['abandon', 'ABF-1'],
    ]);
    expect(items.find((i) => i.kind === 'depot')).toMatchObject({
      href: '/depots/DEP-1',
      title: 'Tickets métro',
      amountCents: 1250,
      status: 'a_traiter',
    });
    expect(items.find((i) => i.kind === 'depot')!.description.text).toMatch(/trésorier/);
    expect(items.find((i) => i.kind === 'rembs')!.description.text).toMatch(/RG/);
    expect(items.find((i) => i.kind === 'abandon')!.description.text).toMatch(/CERFA reçu/);
  });

  it('un dépôt sans montant ni date garde un montant nul et prend sa date de création', () => {
    const [item] = buildDemandes({
      depots: [{ ...depot, amount_cents: null, date_estimee: null }],
    });
    expect(item.amountCents).toBeNull();
    expect(item.date).toBe('2026-11-02');
  });
});

describe('splitMineAndUnit — un chef distingue ses demandes de celles de son unité', () => {
  it('sépare selon le soumetteur ; une demande sans soumetteur est celle de l’unité', () => {
    const items = [
      { id: 'a', submitted_by_user_id: 'u-chef' },
      { id: 'b', submitted_by_user_id: 'u-autre' },
      { id: 'c', submitted_by_user_id: null },
    ];
    const { mine, unit } = splitMineAndUnit(items, 'u-chef');
    expect(mine.map((i) => i.id)).toEqual(['a']);
    expect(unit.map((i) => i.id)).toEqual(['b', 'c']);
  });
});
