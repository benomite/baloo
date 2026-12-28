import { describe, it, expect } from 'vitest';
import type { PaiementFamille } from '../paiements';
import { rapprocherPaiementsFamilles, type DonneesBaloo } from '../rapprochement-paiements';

const p = (famille: string, montant: number, date: string, type: string, reference: string | null = null): PaiementFamille => ({
  famille,
  montant_centimes: montant,
  date,
  type,
  reference,
});

const vide: DonneesBaloo = { depots_cheques: [], depots_ancv: [], depots_especes: [], credits_bancaires: [] };
const run = (ps: PaiementFamille[], b: Partial<DonneesBaloo>, type?: Parameters<typeof rapprocherPaiementsFamilles>[4]) =>
  rapprocherPaiementsFamilles(ps, { ...vide, ...b }, '2026-09-01', '2026-09-30', type);

describe('rapprocherPaiementsFamilles', () => {
  it('un dépôt de chèques couvre plusieurs familles (par numéro de remise)', () => {
    const r = run(
      [p('DUPONT', 10000, '2026-09-10', 'cheque', 'R42'), p('MARTIN', 5000, '2026-09-11', 'cheque', 'R42'), p('LEROY', 7000, '2026-09-12', 'cheque', 'R43')],
      { depots_cheques: [{ id: 'CHQ-1', date: '2026-09-14', montant_centimes: 15000, texte: 'remise R42' }] },
    );
    const t = r.par_type.cheque;
    expect(t.rapproches).toHaveLength(1);
    expect(t.rapproches[0].baloo.id).toBe('CHQ-1');
    expect(t.rapproches[0].paiements.map((x) => x.famille)).toEqual(['DUPONT', 'MARTIN']);
    expect(t.rapproches[0].total_centimes).toBe(15000);
    expect(t.intranet_sans_argent.map((x) => x.famille)).toEqual(['LEROY']);
    expect(t.intranet.total_centimes).toBe(22000);
  });

  it('sans numéro de remise : par date et montant', () => {
    const r = run(
      [p('A', 3000, '2026-09-10', 'cheque'), p('B', 2000, '2026-09-10', 'cheque')],
      { depots_cheques: [{ id: 'CHQ-2', date: '2026-09-12', montant_centimes: 5000 }] },
    );
    expect(r.par_type.cheque.rapproches[0].baloo.id).toBe('CHQ-2');
    expect(r.par_type.cheque.intranet_sans_argent).toEqual([]);
  });

  it('chèques-vacances : comparés aux dépôts ANCV, pas aux dépôts banque', () => {
    const r = run([p('A', 4000, '2026-09-10', 'ancv')], {
      depots_cheques: [{ id: 'CHQ-B', date: '2026-09-10', montant_centimes: 4000 }],
      depots_ancv: [{ id: 'ANCV-1', date: '2026-09-11', montant_centimes: 4000 }],
    });
    expect(r.par_type.ancv.rapproches[0].baloo).toMatchObject({ id: 'ANCV-1', source: 'depot_ancv' });
    expect(r.par_type.cheque.baloo_non_declare.map((x) => x.id)).toEqual(['CHQ-B']);
  });

  it('espèces : dépôt rapproché', () => {
    const r = run([p('A', 2500, '2026-09-05', 'especes'), p('B', 2500, '2026-09-05', 'especes')], {
      depots_especes: [{ id: 'DES-1', date: '2026-09-08', montant_centimes: 5000 }],
    });
    expect(r.par_type.especes.rapproches[0].baloo).toMatchObject({ id: 'DES-1', source: 'depot_especes' });
    expect(r.par_type.especes.rapproches[0].paiements).toHaveLength(2);
  });

  it('virement : un par un, avec non trouvé et non déclaré de chaque côté', () => {
    const r = run(
      [p('DUPONT', 12000, '2026-09-10', 'virement'), p('MARTIN', 9900, '2026-09-11', 'virement')],
      {
        credits_bancaires: [
          { id: 'E1', date: '2026-09-11', montant_centimes: 12000, libelle: 'VIR SEPA DUPONT' },
          { id: 'E2', date: '2026-09-20', montant_centimes: 3000, libelle: 'VIR SEPA INCONNU' },
          { id: 'E3', date: '2026-09-21', montant_centimes: 80000, libelle: 'SUBVENTION MAIRIE' },
        ],
      },
    );
    const t = r.par_type.virement;
    expect(t.rapproches.map((x) => x.baloo.id)).toEqual(['E1']);
    expect(t.intranet_sans_argent.map((x) => x.famille)).toEqual(['MARTIN']);
    expect(t.baloo_non_declare.map((x) => x.id)).toEqual(['E2']); // la subvention n'est pas un virement famille
  });

  it('un crédit « VIR HELLOASSO » ou carte n’est pas un virement non déclaré', () => {
    const credits = [
      { id: 'H1', date: '2026-09-12', montant_centimes: 1000, libelle: 'VIR HELLOASSO' },
      { id: 'S1', date: '2026-09-12', montant_centimes: 2000, libelle: 'VIR SUMUP' },
    ];
    const avec = run([p('A', 500, '2026-09-10', 'virement')], { credits_bancaires: credits });
    expect(avec.par_type.virement.baloo_non_declare).toEqual([]);
    const sans = run([], { credits_bancaires: credits });
    expect(sans.par_type.virement).toBeUndefined();
  });

  it('#203 — un crédit Lemonway est un paiement en ligne déjà connu de l’Intranet, pas un virement non déclaré', () => {
    const r = run([p('DUPONT', 4500, '2026-09-10', 'paiement_en_ligne')], {
      credits_bancaires: [
        { id: 'LW1', date: '2026-09-12', montant_centimes: 3000, libelle: 'VIR SEPA LEMONWAY SAS' },
        { id: 'LW2', date: '2026-09-13', montant_centimes: 1500, libelle: 'VIR LEMON WAY' },
      ],
    });
    expect(r.par_type.virement).toBeUndefined();
    expect(r.par_type.paiement_en_ligne.comparaison_totaux).toEqual({ intranet_centimes: 4500, banque_centimes: 4500, ecart_centimes: 0 });
  });

  it('un dépôt Baloo sans paiement Intranet est « reçu non déclaré » ; hors période ignoré', () => {
    const r = run([], {
      depots_cheques: [
        { id: 'CHQ-9', date: '2026-09-15', montant_centimes: 1000 },
        { id: 'CHQ-OLD', date: '2026-08-30', montant_centimes: 1000 },
      ],
    });
    expect(r.par_type.cheque.baloo_non_declare.map((x) => x.id)).toEqual(['CHQ-9']);
  });

  it('cb / en ligne : totaux, comparés si le libellé est reconnu, sinon non rapprochable ici', () => {
    const r = run([p('A', 1000, '2026-09-10', 'paiement_en_ligne'), p('B', 2000, '2026-09-10', 'cb_terminal')], {
      credits_bancaires: [{ id: 'E1', date: '2026-09-12', montant_centimes: 1000, libelle: 'VIR HELLOASSO' }],
    });
    expect(r.par_type.paiement_en_ligne.comparaison_totaux).toEqual({ intranet_centimes: 1000, banque_centimes: 1000, ecart_centimes: 0 });
    expect(r.par_type.cb_terminal.mode).toBe('non_rapprochable_ici');
    expect(r.par_type.cb_terminal.intranet.total_centimes).toBe(2000);
  });

  it('filtre par type et sortie limitée à famille, montant, date, type', () => {
    const r = run([p('A', 1000, '2026-09-10', 'cheque', 'SECRET-REF'), p('B', 500, '2026-09-10', 'especes')], {}, 'cheque');
    expect(Object.keys(r.par_type)).toEqual(['cheque']);
    expect(Object.keys(r.par_type.cheque.intranet_sans_argent[0]).sort()).toEqual(['date', 'famille', 'montant_centimes', 'type']);
    expect(JSON.stringify(r)).not.toContain('SECRET-REF');
  });
});
