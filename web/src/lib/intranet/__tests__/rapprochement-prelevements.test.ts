import { describe, it, expect } from 'vitest';
import { rapprocherPrelevements, type LigneBancaire } from '../rapprochement-prelevements';
import type { PrelevementNational } from '../journal-structure';

const banque = (id: string, date: string, montantCentimes: number, libelle = 'PRLV SGDF'): LigneBancaire => ({
  id,
  date,
  montantCentimes,
  libelle,
});
const intra = (date: string, montantCentimes: number, libelle = 'Prélèvement SGDF'): PrelevementNational => ({
  date,
  libelle,
  montantCentimes,
  sens: montantCentimes > 0 ? 'debit' : 'credit',
  reference: null,
});

describe('rapprocherPrelevements', () => {
  it('rapproche un montant et une date identiques', () => {
    const r = rapprocherPrelevements([banque('b1', '2026-10-05', 12000)], [intra('2026-10-05', 12000)]);
    expect(r.rapprochees).toHaveLength(1);
    expect(r.rapprochees[0].banque.id).toBe('b1');
    expect(r.rapprochees[0].ecartJours).toBe(0);
    expect(r.banqueSansIntranet).toEqual([]);
    expect(r.intranetSansBanque).toEqual([]);
  });

  it('accepte un décalage de date dans la tolérance, pas au-delà', () => {
    const ok = rapprocherPrelevements([banque('b1', '2026-10-08', 5000)], [intra('2026-10-05', 5000)]);
    expect(ok.rapprochees[0].ecartJours).toBe(3);
    const ko = rapprocherPrelevements([banque('b1', '2026-10-20', 5000)], [intra('2026-10-05', 5000)]);
    expect(ko.rapprochees).toEqual([]);
    expect(ko.banqueSansIntranet).toHaveLength(1);
    expect(ko.intranetSansBanque).toHaveLength(1);
  });

  it('deux débits de même montant : chacun prend la date la plus proche, jamais deux fois la même ligne', () => {
    const r = rapprocherPrelevements(
      [banque('b-5', '2026-10-05', 3000), banque('b-9', '2026-10-09', 3000)],
      [intra('2026-10-09', 3000), intra('2026-10-05', 3000)],
    );
    const paires = Object.fromEntries(r.rapprochees.map((p) => [p.intranet.date, p.banque.id]));
    expect(paires).toEqual({ '2026-10-05': 'b-5', '2026-10-09': 'b-9' });
  });

  it('une seule ligne bancaire pour deux lignes Intranet : la seconde reste sans banque', () => {
    const r = rapprocherPrelevements(
      [banque('b1', '2026-10-05', 3000)],
      [intra('2026-10-05', 3000), intra('2026-10-06', 3000)],
    );
    expect(r.rapprochees).toHaveLength(1);
    expect(r.intranetSansBanque).toHaveLength(1);
  });

  it('à date égale, départage par le libellé', () => {
    const r = rapprocherPrelevements(
      [banque('b-autre', '2026-10-06', 3000, 'VIR ASSURANCE'), banque('b-sgdf', '2026-10-06', 3000, 'PRLV COTISATIONS SGDF')],
      [intra('2026-10-05', 3000, 'Cotisations SGDF')],
    );
    expect(r.rapprochees[0].banque.id).toBe('b-sgdf');
    expect(r.banqueSansIntranet.map((b) => b.id)).toEqual(['b-autre']);
  });

  it("une annulation (crédit) se rapproche d'un crédit, jamais d'un débit de même valeur", () => {
    const r = rapprocherPrelevements(
      [banque('debit', '2026-10-05', 4000), banque('credit', '2026-10-05', -4000)],
      [intra('2026-10-05', -4000, 'Annulation prélèvement')],
    );
    expect(r.rapprochees).toHaveLength(1);
    expect(r.rapprochees[0].banque.id).toBe('credit');
    expect(r.banqueSansIntranet.map((b) => b.id)).toEqual(['debit']);
  });

  it('liste ce qui reste de chaque côté', () => {
    const r = rapprocherPrelevements([banque('b1', '2026-10-05', 1111)], [intra('2026-10-05', 2222)]);
    expect(r.rapprochees).toEqual([]);
    expect(r.banqueSansIntranet.map((b) => b.id)).toEqual(['b1']);
    expect(r.intranetSansBanque.map((p) => p.montantCentimes)).toEqual([2222]);
  });
});
