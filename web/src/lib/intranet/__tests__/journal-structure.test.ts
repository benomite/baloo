import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const clientMock = vi.hoisted(() => ({ client: null as unknown }));
vi.mock('../client', () => ({
  withIntranet: async (fn: (c: unknown) => unknown) => fn(clientMock.client),
}));

import { parseJournalStructureCsv, parseMontantFr, lirePrelevementsNational } from '../journal-structure';
import { registerIntranetPrelevementsTools } from '../../mcp/tools/intranet-prelevements';
import { captureTools } from '../../mcp/tools/__tests__/test-helpers';
import { parseAspNetForm } from '../aspnet-form';

const fx = (n: string) => readFileSync(resolve(__dirname, 'fixtures', n), 'utf8');

function fakeClient(csv: string) {
  const html = fx('journal-structure.html');
  const download = vi.fn(async (..._args: unknown[]) => ({
    filename: 'j.csv',
    contentType: 'text/csv',
    bytes: new TextEncoder().encode(csv),
  }));
  const client = {
    getPage: vi.fn(async () => ({ page: 'journalStructure', html, form: parseAspNetForm(html) })),
    download,
    postFilter: vi.fn(),
  };
  return { client, download };
}

describe('montants français', () => {
  it('lit les formats français', () => {
    expect(parseMontantFr('1 234,56')).toBe(123456);
    expect(parseMontantFr('1 234,5 €')).toBe(123450);
    expect(parseMontantFr('-12,00')).toBe(-1200);
    expect(parseMontantFr('(0,05)')).toBe(-5);
    expect(parseMontantFr('abc')).toBeNull();
  });
});

describe('parseJournalStructureCsv', () => {
  const rows = parseJournalStructureCsv(fx('journal-structure.csv.txt'));
  it('lit débits et annulations (crédit négatif)', () => {
    expect(rows[0]).toEqual({
      date: '2026-10-05',
      libelle: 'PRELEVEMENT COTISATIONS SGDF',
      montantCentimes: 123456,
      sens: 'debit',
      reference: 'REF-0001',
    });
    expect(rows[1]).toMatchObject({ montantCentimes: -10005, sens: 'credit', reference: 'REF-0002' });
    expect(rows[2]).toMatchObject({
      libelle: 'PRELEVEMENT "ADHESIONS" ; octobre',
      montantCentimes: 4250,
      reference: null,
    });
    expect(rows).toHaveLength(4); // la ligne « Total » est ignorée
  });
  it('choisit les colonnes par en-tête, pas par position', () => {
    const csv = 'Référence;Montant;Libellé;Date\nR1;-5,00;Annul;03/01/2026\n';
    expect(parseJournalStructureCsv(csv)).toEqual([
      { date: '2026-01-03', libelle: 'Annul', montantCentimes: -500, sens: 'credit', reference: 'R1' },
    ]);
  });
  it('échoue clairement si une colonne manque', () => {
    expect(() => parseJournalStructureCsv('Foo;Bar\n1;2\n')).toThrow(/colonnes introuvables/);
  });
});

describe('lecture + tool', () => {
  it('exporte sur la période, filtre et totalise', async () => {
    const { client, download } = fakeClient(fx('journal-structure.csv.txt'));
    const res = await lirePrelevementsNational(client as never, '2026-10-01', '2026-10-31');
    expect(res.prelevements).toHaveLength(3);
    expect(res.totalCentimes).toBe(123456 - 10005 + 4250);
    const arg = download.mock.calls[0][1] as { values: Record<string, string>; button: { name: string } };
    expect(arg.values).toEqual({ 'ctl00$txtDateDebut': '01/10/2026', 'ctl00$txtDateFin': '31/10/2026' });
    expect(arg.button.name).toBe('ctl00$btnExportExcel');
  });

  it('le tool renvoie le total et ne fait que lire (GET + export)', async () => {
    const { client } = fakeClient(fx('journal-structure.csv.txt'));
    clientMock.client = client;
    const tool = captureTools(registerIntranetPrelevementsTools)['intranet_prelevements_national'];
    const out = (await tool.handler({ date_debut: '2026-10-01', date_fin: '2026-10-31' })) as {
      content: { text: string }[];
    };
    expect(JSON.parse(out.content[0].text).totalCentimes).toBe(117701);
    expect(client.postFilter).not.toHaveBeenCalled();
  });
});
