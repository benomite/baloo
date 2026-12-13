import { describe, it, expect, vi } from 'vitest';
import { lirePaiementsFamilles, parseExtractionPaiements } from '../paiements';
import type { IntranetClient } from '../client';

// Colonnes dans le désordre, avec des données personnelles à ne jamais garder.
const CSV = [
  'Prénom enfant;Date de paiement;Famille;E-mail;Montant;Adresse;Date de naissance;Type de paiement;N° remise',
  'Léo;05/09/2026;DUPONT;dupont@exemple.fr;120,50;1 rue X;01/02/2015;Chèque;R-12',
  'Mia;06/09/2026;MARTIN;martin@exemple.fr;1 000,00;2 rue Y;03/04/2014;Paiement en ligne sécurisé;',
  'Zoé;07/09/2026;DURAND;d@exemple.fr;80,00;3 rue Z;05/06/2016;Chèques vacances (ANCV);R-13',
  'Total;;;;1 200,50;;;;',
].join('\n');

describe('parseExtractionPaiements', () => {
  it('ne garde que famille, montant, date, type et référence', () => {
    const rows = parseExtractionPaiements(CSV);
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(Object.keys(r).sort()).toEqual(['date', 'famille', 'montant_centimes', 'reference', 'type']);
    }
    const dump = JSON.stringify(rows);
    for (const secret of ['Léo', 'exemple.fr', 'rue', '2015', 'Mia']) expect(dump).not.toContain(secret);
    expect(rows[0]).toEqual({
      date: '2026-09-05',
      famille: 'DUPONT',
      montant_centimes: 12050,
      type: 'cheque',
      reference: 'R-12',
    });
    expect(rows[1]).toMatchObject({ montant_centimes: 100000, type: 'paiement_en_ligne', reference: null });
    expect(rows[2].type).toBe('ancv');
  });

  it('signale une colonne obligatoire absente', () => {
    expect(() => parseExtractionPaiements('Foo;Bar\n1;2')).toThrow(/Colonnes introuvables/);
  });
});

describe('lirePaiementsFamilles', () => {
  const PAGE = {
    page: 'extractionPaiements',
    html: '<form><input type="submit" name="ctl00$btnExportDetail" value="Export détaillé"/></form>',
    form: {
      action: null,
      fields: {
        __VIEWSTATE: 'VS',
        __VIEWSTATEGENERATOR: 'GEN',
        __EVENTVALIDATION: 'EV',
        ctl00$txtDateDebut: '',
        ctl00$txtDateFin: '',
      },
    },
  };
  const fakeClient = () => {
    const download = vi.fn(async () => ({
      filename: 'paiements.csv',
      contentType: 'text/csv',
      bytes: new TextEncoder().encode(CSV),
    }));
    const client = { getPage: vi.fn(async () => PAGE), download } as unknown as IntranetClient;
    return { client, download, run: (async (fn: (c: IntranetClient) => Promise<unknown>) => fn(client)) as never };
  };

  it('filtre par période et type, avec totaux par type', async () => {
    const { run, download } = fakeClient();
    const all = await lirePaiementsFamilles('2026-09-01', '2026-09-30', undefined, run);
    expect(all.paiements).toHaveLength(3);
    expect(all.totaux_par_type.cheque).toEqual({ nombre: 1, montant_centimes: 12050 });
    const call = (download.mock.calls[0] as unknown[])[1] as { values: Record<string, string>; button: { name: string } };
    expect(call.values).toEqual({ ctl00$txtDateDebut: '01/09/2026', ctl00$txtDateFin: '30/09/2026' });
    expect(call.button.name).toBe('ctl00$btnExportDetail');

    const cheques = await lirePaiementsFamilles('2026-09-01', '2026-09-30', 'cheque', run);
    expect(cheques.paiements.map((p) => p.famille)).toEqual(['DUPONT']);
    expect(Object.keys(cheques.totaux_par_type)).toEqual(['cheque']);

    const court = await lirePaiementsFamilles('2026-09-06', '2026-09-06', undefined, run);
    expect(court.paiements.map((p) => p.famille)).toEqual(['MARTIN']);
  });
});
