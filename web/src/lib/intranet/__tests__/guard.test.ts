import { describe, it, expect, vi, afterEach } from 'vitest';
import { IntranetClient, type IntranetPage } from '../client';
import { ALLOWED_PAGES, IntranetForbiddenError, assertRequestAllowed } from '../guard';

afterEach(() => vi.unstubAllGlobals());

const JOURNAL = ALLOWED_PAGES.journalStructure;
const EXTRACTION = ALLOWED_PAGES.extractionPaiements;

const page: IntranetPage = {
  page: 'extractionPaiements',
  html: '',
  form: { action: null, fields: { __VIEWSTATE: 'vs' } },
};

describe('garde lecture seule de l’Intranet', () => {
  it('refuse une page hors liste blanche avant tout appel réseau', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const client = new IntranetClient('c=1');
    await expect(client.getPage('/Adhesion/SupprimerAdherent.aspx')).rejects.toBeInstanceOf(IntranetForbiddenError);
    await expect(client.getPage(`${JOURNAL}/../Admin.aspx`)).rejects.toBeInstanceOf(
      IntranetForbiddenError,
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuse un postback qui n’est ni filtre, ni recherche, ni export avant tout appel réseau', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const client = new IntranetClient('c=1');
    await expect(
      client.postFilter(page, { kind: 'filter', button: { name: 'ctl00$btnSupprimer', value: 'Supprimer' } }),
    ).rejects.toBeInstanceOf(IntranetForbiddenError);
    await expect(client.postFilter(page, { kind: 'search', eventTarget: 'ctl00$btnEnregistrer' })).rejects.toBeInstanceOf(
      IntranetForbiddenError,
    );
    // ressemble à un filtre, mais évoque une écriture : refusé
    await expect(client.postFilter(page, { kind: 'filter', eventTarget: 'ctl00$ddlTypeSupprimer' })).rejects.toBeInstanceOf(
      IntranetForbiddenError,
    );
    // un contrôle d'export déclaré comme filtre est refusé aussi
    await expect(client.postFilter(page, { kind: 'filter', eventTarget: 'ctl00$btnExportExcel' })).rejects.toBeInstanceOf(
      IntranetForbiddenError,
    );
    await expect(client.download(page, { eventTarget: 'ctl00$btnModifier' })).rejects.toBeInstanceOf(
      IntranetForbiddenError,
    );
    await expect(client.download(page, {})).rejects.toBeInstanceOf(IntranetForbiddenError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuse un bouton d’écriture joint à une cible de filtre valide', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const client = new IntranetClient('c=1');
    await expect(
      client.postFilter(page, {
        kind: 'filter',
        eventTarget: 'ctl00$ddlPeriode',
        button: { name: 'ctl00$btnSupprimer', value: 'Supprimer' },
      }),
    ).rejects.toBeInstanceOf(IntranetForbiddenError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('refuse une clé de values absente du formulaire parsé (bouton glissé)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const client = new IntranetClient('c=1');
    await expect(
      client.postFilter(page, {
        kind: 'filter',
        eventTarget: 'ctl00$ddlPeriode',
        values: { 'ctl00$btnSupprimer': 'Supprimer' },
      }),
    ).rejects.toBeInstanceOf(IntranetForbiddenError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('admet les pages listées et les postbacks de filtre / recherche / export', () => {
    expect(assertRequestAllowed('GET', JOURNAL)).toBe('journalStructure');
    expect(() => assertRequestAllowed('POST', EXTRACTION, { kind: 'filter', control: 'ctl00$ddlPeriode' })).not.toThrow();
    expect(() => assertRequestAllowed('POST', EXTRACTION, { kind: 'search', control: 'ctl00$btnRechercher' })).not.toThrow();
    expect(() => assertRequestAllowed('POST', EXTRACTION, { kind: 'export', control: 'ctl00$btnExportCsv' })).not.toThrow();
  });

  it('refuse les anciens chemins devinés en /Comptabilite/ (#185)', () => {
    expect(() => assertRequestAllowed('GET', '/Comptabilite/JournalStructure.aspx')).toThrow(IntranetForbiddenError);
    expect(() => assertRequestAllowed('GET', '/Accueil.aspx')).toThrow(IntranetForbiddenError);
  });

  it('refuse un POST sans postback déclaré', () => {
    expect(() => assertRequestAllowed('POST', JOURNAL)).toThrow(IntranetForbiddenError);
  });
});
