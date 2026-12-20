import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPostbackBody, parseAspNetForm } from '../aspnet-form';
import { IntranetClient } from '../client';
import { ALLOWED_PAGES } from '../guard';
import { createAnonymiser } from '../anonymise';

afterEach(() => vi.unstubAllGlobals());

const html = readFileSync(join(__dirname, 'fixtures', 'extraction-paiements.html'), 'utf8');

describe('formulaire ASP.NET', () => {
  it('reprend les champs cachés et les valeurs courantes de la page', () => {
    const form = parseAspNetForm(html);
    expect(form.fields.__VIEWSTATE).toBe('VS-ABC');
    expect(form.fields.__EVENTVALIDATION).toBe('EV-XYZ');
    expect(form.fields.__VIEWSTATEGENERATOR).toBe('GEN123');
    expect(form.fields['ctl00$ddlPeriode']).toBe('2026-2027'); // option sélectionnée
    expect(form.fields['ctl00$ddlType']).toBe('tous'); // 1re option par défaut
    expect(form.fields['ctl00$chkInclureAnnules']).toBeUndefined(); // case décochée
    expect(form.fields['ctl00$btnExportCsv']).toBeUndefined(); // boutons exclus
  });

  it('reporte les champs cachés dans le postback et applique le filtre', () => {
    const body = buildPostbackBody(parseAspNetForm(html), {
      values: { 'ctl00$ddlPeriode': '2025-2026' },
      eventTarget: 'ctl00$ddlPeriode',
    });
    expect(body.get('__VIEWSTATE')).toBe('VS-ABC');
    expect(body.get('__EVENTVALIDATION')).toBe('EV-XYZ');
    expect(body.get('__EVENTTARGET')).toBe('ctl00$ddlPeriode');
    expect(body.get('ctl00$ddlPeriode')).toBe('2025-2026');
    expect(body.get('ctl00$ddlType')).toBe('tous');
  });

  it('#193 — poste un bouton image en .x / .y, comme un navigateur (sinon ASP.NET réaffiche la page)', () => {
    const body = buildPostbackBody(parseAspNetForm(html), {
      button: { name: 'ctl00$imgExportExcel', value: '', image: true },
    });
    expect(body.get('ctl00$imgExportExcel.x')).toBe('1');
    expect(body.get('ctl00$imgExportExcel.y')).toBe('1');
    expect(body.has('ctl00$imgExportExcel')).toBe(false);
    expect(body.get('__VIEWSTATE')).toBe('VS-ABC');
  });

  it('envoie le bouton d’export et les champs cachés dans la requête réelle', async () => {
    const fetchSpy = vi.fn(async () => new Response('a;b\n1;2', { headers: { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="x.csv"' } }));
    vi.stubGlobal('fetch', fetchSpy);
    const client = new IntranetClient('c=1');
    const file = await client.download(
      { page: 'extractionPaiements', html, form: parseAspNetForm(html) },
      { button: { name: 'ctl00$btnExportCsv', value: 'Exporter' } },
    );
    expect(file.filename).toBe('x.csv');
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [URL, RequestInit];
    expect(init.method).toBe('POST');
    expect(url.pathname).toBe(ALLOWED_PAGES.extractionPaiements);
    const sent = new URLSearchParams(init.body as string);
    expect(sent.get('__VIEWSTATE')).toBe('VS-ABC');
    expect(sent.get('ctl00$btnExportCsv')).toBe('Exporter');
  });
});

describe('anonymisation', () => {
  it('masque noms, montants, e-mails et états ASP.NET', () => {
    const out = createAnonymiser().html(html);
    expect(out).not.toContain('DUPONT');
    expect(out).not.toContain('42,50');
    expect(out).not.toContain('VS-ABC');
    expect(out).not.toContain('dupont@exemple.fr');
  });
});
