import { describe, expect, it } from 'vitest';
import {
  SaisonAbsenteError,
  anneesSaison,
  champsDates,
  optionsDesListes,
  trouverOptionSaison,
  valeurDate,
  valeursPeriode,
} from '../filtres';

const liste = (name: string, options: Array<[string, string]>) =>
  `<form><select name="${name}">${options.map(([v, t]) => `<option value="${v}">${t}</option>`).join('')}</select></form>`;

describe('anneesSaison (#193)', () => {
  it('lit les écritures courantes d’une saison', () => {
    for (const s of ['2026-2027', '2026/2027', '2026 - 2027', 'Saison 2026-2027', '2026-27', '2026 / 27']) {
      expect(anneesSaison(s), s).toEqual({ debut: 2026, fin: 2027 });
    }
    expect(anneesSaison('2026-2028')).toBeNull();
    expect(anneesSaison('2027')).toBeNull();
  });
});

describe('trouverOptionSaison (#193 : « Saison absente des filtres »)', () => {
  it.each([
    ['2026/2027', '2026/2027'],
    ['Saison 2026 - 2027', 'Saison 2026 - 2027'],
    ['2026-27', '2026-27'],
  ])('reconnaît « %s » pour la saison 2026-2027, valeur postée = la valeur de l’option', (libelle) => {
    const html = liste('ctl00$MainContent$ddlSaison', [
      ['11', '2025/2026'],
      ['12', libelle],
    ]);
    expect(trouverOptionSaison(html, '2026-2027')).toEqual({
      select: 'ctl00$MainContent$ddlSaison',
      value: '12',
      libelle,
    });
  });

  it('accepte « Saison 2027 » (année de fin) seulement dans une liste de saisons', () => {
    const saisons = liste('ctl00$ddlSaison', [['7', 'Saison 2026'], ['8', 'Saison 2027']]);
    expect(trouverOptionSaison(saisons, '2026-2027')?.value).toBe('8');
    const annees = liste('ctl00$ddlAnnee', [['2026', '2026'], ['2027', '2027']]);
    expect(trouverOptionSaison(annees, '2026-2027')).toBeNull();
  });

  it('préfère le libellé identique à une correspondance par années', () => {
    const html =
      liste('ctl00$ddlA', [['a', '2026/2027']]) + liste('ctl00$ddlB', [['b', '2026-2027']]);
    expect(trouverOptionSaison(html, '2026-2027')).toMatchObject({ select: 'ctl00$ddlB', value: 'b' });
  });

  it('l’erreur cite les options lues (et seulement les listes de période)', () => {
    const html =
      liste('ctl00$ddlSaison', [['1', '2024-2025'], ['2', '2025-2026']]) +
      liste('ctl00$ddlFamille', [['f1', 'DUPONT'], ['f2', 'MARTIN']]);
    expect(trouverOptionSaison(html, '2026-2027')).toBeNull();
    const msg = new SaisonAbsenteError('2026-2027', html).message;
    expect(msg).toMatch(/Saison « 2026-2027 » absente/);
    expect(msg).toContain('ctl00$ddlSaison = « 2024-2025 », « 2025-2026 »');
    expect(msg).toContain('ctl00$ddlFamille = 2 options');
    expect(msg).not.toContain('DUPONT');
    expect(optionsDesListes('<form></form>')).toMatch(/Aucune liste déroulante/);
  });
});

describe('champs de dates (#193)', () => {
  it('reconnaît les champs simples et ceux d’un sélecteur de date, sans les états techniques', () => {
    const fields = {
      __VIEWSTATE: 'x',
      ctl00$MainContent$tbDateDebut: '',
      ctl00$MainContent$tbDateFin: '',
      ctl00$MainContent$rdpDu: '2026-09-01-00-00-00',
      ctl00$MainContent$rdpDu$dateInput: '01/09/2026',
      ctl00_MainContent_rdpDu_dateInput_ClientState: '{"enabled":true}',
      ctl00$MainContent$txtAu: '',
      ctl00$MainContent$ddlFinancement: 'x',
      ctl00$MainContent$txtNom: '',
    };
    const { debut, fin } = champsDates(fields);
    expect(debut.sort()).toEqual(
      ['ctl00$MainContent$rdpDu', 'ctl00$MainContent$rdpDu$dateInput', 'ctl00$MainContent$tbDateDebut'].sort(),
    );
    expect(fin.sort()).toEqual(['ctl00$MainContent$tbDateFin', 'ctl00$MainContent$txtAu'].sort());
    expect(valeursPeriode(fields, '2026-09-01', '2027-08-31')).toMatchObject({
      ctl00$MainContent$tbDateDebut: '01/09/2026',
      ctl00$MainContent$rdpDu: '2026-09-01-00-00-00',
      ctl00$MainContent$txtAu: '31/08/2027',
    });
  });

  it('écrit la date au format de la valeur actuelle du champ', () => {
    expect(valeurDate('2026-09-01')).toBe('01/09/2026');
    expect(valeurDate('2026-09-01', '2025-01-31')).toBe('2026-09-01');
  });
});
