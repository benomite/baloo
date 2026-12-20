import { describe, it, expect, vi } from 'vitest';
import { controleExport, exporterPaiements, lirePaiementsFamilles, parseExtractionPaiements } from '../paiements';
import { parseAspNetForm } from '../aspnet-form';
import type { IntranetClient, IntranetDownload, IntranetPage } from '../client';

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

// #193 — l'export renvoyait la page HTML au lieu du fichier.
describe('export des paiements (#193)', () => {
  const pageDe = (html: string): IntranetPage => ({ page: 'extractionPaiements', html, form: parseAspNetForm(html) });
  const FORM = (corps: string) =>
    `<html><head><title>Extraction des paiements</title></head><body><form method="post" action="./Paiements.aspx">
      <input type="hidden" name="__VIEWSTATE" value="VS" />
      <input type="text" name="ctl00$MainContent$tbDateDebut" value="" />
      <input type="text" name="ctl00$MainContent$tbDateFin" value="" />
      ${corps}
    </form></body></html>`;
  const AVEC_RECHERCHE = FORM(`
      <input type="submit" name="ctl00$MainContent$btnRechercher" value="Rechercher" />
      <input type="image" name="ctl00$MainContent$imgExportDetail" src="excel.png" alt="Export détaillé" />`);
  const fichier = (body: string | Uint8Array, headers: Partial<IntranetDownload> = {}): IntranetDownload => ({
    filename: null,
    contentType: 'text/html; charset=utf-8',
    bytes: typeof body === 'string' ? new TextEncoder().encode(body) : body,
    status: 200,
    disposition: null,
    ...headers,
  });
  const client = (html: string, reponse: IntranetDownload) => {
    const getPage = vi.fn(async () => pageDe(html));
    const postFilter = vi.fn(async (p: IntranetPage) => p);
    const download = vi.fn(async () => reponse);
    return { c: { getPage, postFilter, download } as unknown as IntranetClient, postFilter, download };
  };

  it('fait comme un navigateur : dates, Rechercher, puis clic sur le bouton image d’export détaillé', async () => {
    const { c, postFilter, download } = client(
      AVEC_RECHERCHE,
      fichier(CSV, { contentType: 'text/csv', filename: 'paiements.csv' }),
    );
    const lus = await exporterPaiements(c, '2026-09-01', '2026-09-30');
    expect(lus).toHaveLength(3);
    expect((postFilter.mock.calls[0] as unknown[])[1]).toMatchObject({
      kind: 'search',
      button: { name: 'ctl00$MainContent$btnRechercher' },
      values: { ctl00$MainContent$tbDateDebut: '01/09/2026', ctl00$MainContent$tbDateFin: '30/09/2026' },
    });
    expect((download.mock.calls[0] as unknown[])[1]).toEqual({
      values: { ctl00$MainContent$tbDateDebut: '01/09/2026', ctl00$MainContent$tbDateFin: '30/09/2026' },
      button: { name: 'ctl00$MainContent$imgExportDetail', value: '', image: true },
    });
  });

  it('suit un lien d’export en __doPostBack', () => {
    const html = FORM(`<a id="lnk" href="javascript:__doPostBack('ctl00$MainContent$lnkExportCsv','')">Exporter</a>`);
    expect(controleExport(html)).toEqual({ eventTarget: 'ctl00$MainContent$lnkExportCsv' });
  });

  it('page réaffichée au lieu du fichier : l’erreur dit ce qui est revenu, sans recopier les noms de la page', async () => {
    const reponse = FORM(`
      <input type="image" name="ctl00$MainContent$imgExportDetail" src="excel.png" />
      <span id="ctl00_MainContent_lblErreur" class="erreur">La date de début est obligatoire.</span>
      <span class="validator" style="display:none">Format invalide</span>
      <table><tr><th>Famille</th></tr><tr><td>DUPONT Jean</td></tr></table>`);
    const { c } = client(AVEC_RECHERCHE, fichier(reponse));
    const err = await exporterPaiements(c, '2026-09-01', '2026-09-30').catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    const msg = (err as Error).message;
    expect(msg).not.toMatch(/Colonnes introuvables|DOCTYPE/);
    expect(msg).toMatch(/a renvoyé une page HTML au lieu du fichier \(HTTP 200, text\/html; charset=utf-8, sans pièce jointe\)/);
    expect(msg).toMatch(/réaffiché la page Extraction des paiements .*le clic sur ctl00\$MainContent\$imgExportDetail n'a pas été pris/);
    expect(msg).toContain('« La date de début est obligatoire. »');
    expect(msg).not.toContain('Format invalide'); // validateur masqué
    expect(msg).not.toContain('DUPONT');
    expect(msg).toContain('après une recherche ; dates : ctl00$MainContent$tbDateDebut, ctl00$MainContent$tbDateFin');
    expect(msg).toContain('pnpm intranet:echantillons extractionPaiements');
  });

  it('page de connexion au lieu du fichier : le dit', async () => {
    const login = '<!DOCTYPE html><html><head><title>Connexion</title></head><body><form action="https://auth.sgdf.fr/login"><input type="password" name="pwd"/></form></body></html>';
    const { c } = client(AVEC_RECHERCHE, fichier(login));
    await expect(exporterPaiements(c, '2026-09-01', '2026-09-30')).rejects.toThrow(/page de connexion : la session n'est pas reconnue/);
  });

  it('cite un fichier proposé ailleurs par la page (téléchargement en deux temps)', async () => {
    const reponse = '<html><head><title>Export</title><script>window.open("/Specialisation/Sgdf/Telechargement.ashx?id=12")</script></head><body></body></html>';
    const { c } = client(AVEC_RECHERCHE, fichier(reponse));
    await expect(exporterPaiements(c, '2026-09-01', '2026-09-30')).rejects.toThrow(
      /La page cite un fichier : \/Specialisation\/Sgdf\/Telechargement\.ashx\?id=12/,
    );
  });

  it('lit un export « Excel » qui n’est qu’un tableau HTML en pièce jointe, sans garder les données personnelles', async () => {
    const xlsHtml = `<html><body><table>
      <tr><td colspan="4">Extraction des paiements</td></tr>
      <tr><th>Prénom enfant</th><th>Date de paiement</th><th>Famille</th><th>Montant</th><th>Type de paiement</th><th>E-mail</th></tr>
      <tr><td>Léo</td><td>05/09/2026</td><td>DUPONT</td><td>120,50</td><td>Chèque</td><td>d@exemple.fr</td></tr>
    </table></body></html>`;
    const { c } = client(
      AVEC_RECHERCHE,
      fichier(xlsHtml, { contentType: 'application/vnd.ms-excel', disposition: 'attachment; filename=paiements.xls', filename: 'paiements.xls' }),
    );
    const lus = await exporterPaiements(c, '2026-09-01', '2026-09-30');
    expect(lus).toEqual([{ date: '2026-09-05', famille: 'DUPONT', montant_centimes: 12050, type: 'cheque', reference: null }]);
    expect(JSON.stringify(lus)).not.toMatch(/Léo|exemple/);
  });

  it('lit le CSV même annoncé en application/vnd.ms-excel, refuse un vrai classeur', async () => {
    const csvXls = client(AVEC_RECHERCHE, fichier(CSV, { contentType: 'application/vnd.ms-excel', filename: 'p.csv' }));
    expect(await exporterPaiements(csvXls.c, '2026-09-01', '2026-09-30')).toHaveLength(3);
    const xlsx = client(AVEC_RECHERCHE, fichier(new Uint8Array([0x50, 0x4b, 3, 4]), { contentType: 'application/octet-stream' }));
    await expect(exporterPaiements(xlsx.c, '2026-09-01', '2026-09-30')).rejects.toThrow(/Export Excel \(xlsx/);
  });
});
