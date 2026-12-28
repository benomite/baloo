import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { filtrerPage, parseMontantCents, parseSyntheseJournauxFamille, totalDuCents } from '../reste-a-encaisser';
import { parseAspNetForm } from '../aspnet-form';
import type { IntranetPage } from '../client';

const html = readFileSync(join(__dirname, 'fixtures/synthese-journaux-famille.html'), 'utf8');
const page = (): IntranetPage => ({ page: 'syntheseJournauxFamille', html, form: parseAspNetForm(html) });

describe('parseMontantCents', () => {
  it('lit les formats français', () => {
    expect(parseMontantCents('1 234,50 €')).toBe(123450);
    expect(parseMontantCents('-25,00')).toBe(-2500);
    expect(parseMontantCents('(12,5)')).toBe(-1250);
    expect(parseMontantCents('abc')).toBeNull();
  });
});

describe('parseSyntheseJournauxFamille', () => {
  const lignes = parseSyntheseJournauxFamille(html);
  it('liste les familles au solde non nul, sans la ligne de total', () => {
    expect(lignes.map((l) => l.famille)).toEqual(['DUPONT', 'MARTIN', 'DURAND']);
  });
  it('montre le crédit comme tel et ne le compte pas dans le dû', () => {
    expect(lignes[2]).toEqual({ famille: 'DURAND', soldeCents: -2500, statut: 'credit' });
    expect(totalDuCents(lignes)).toBe(123450 + 8000);
  });
});

describe('filtrerPage', () => {
  it('coche « masquer soldes nuls », choisit la saison et clique Afficher', async () => {
    const postFilter = vi.fn(async (p: IntranetPage) => p);
    await filtrerPage({ postFilter } as never, page(), '2025-2026');
    const [cur, input] = postFilter.mock.calls[0] as unknown as [IntranetPage, Record<string, unknown>];
    expect(input).toMatchObject({
      kind: 'search',
      values: { 'ctl00$ddlPeriode': '2025-2026', 'ctl00$chkMasquerSoldeNul': 'on' },
      button: { name: 'ctl00$btnAfficher' },
    });
    expect(Object.hasOwn(cur.form!.fields, 'ctl00$chkMasquerSoldeNul')).toBe(true);
  });
  it('refuse une saison absente', async () => {
    await expect(filtrerPage({} as never, page(), '1999-2000')).rejects.toThrow(/absente/);
  });

  // #193 — « Saison absente des filtres » sur 2026-2027 : le libellé de la liste diffère.
  const variante = (select: string) => {
    const h = html.replace(/<select[\s\S]*?<\/select>/, select);
    return { page: 'syntheseJournauxFamille', html: h, form: parseAspNetForm(h) } as IntranetPage;
  };

  it('#193 — trouve la saison sous un autre libellé (« Saison 2026 / 2027 », valeur technique)', async () => {
    const postFilter = vi.fn(async (p: IntranetPage) => p);
    const p = variante(
      '<select name="ctl00$MainContent$ddlSaison"><option value="41">Saison 2025 / 2026</option><option value="42" selected="selected">Saison 2026 / 2027</option></select>',
    );
    await filtrerPage({ postFilter } as never, p, '2026-2027');
    const [, input] = postFilter.mock.calls[0] as unknown as [IntranetPage, { values: Record<string, string> }];
    expect(input.values).toMatchObject({ ctl00$MainContent$ddlSaison: '42' });
  });

  it('#193 — saison introuvable : l’erreur liste les options lues', async () => {
    const p = variante('<select name="ctl00$ddlSaison"><option value="1">2024-2025</option><option value="2">2025-2026</option></select>');
    await expect(filtrerPage({} as never, p, '2026-2027')).rejects.toThrow(
      /Saison « 2026-2027 » absente des filtres de la page\. Listes lues : ctl00\$ddlSaison = « 2024-2025 », « 2025-2026 »/,
    );
  });

  it('#193 — sans liste de saison, applique la période 01/09 → 31/08 aux champs de dates', async () => {
    const postFilter = vi.fn(async (p: IntranetPage) => p);
    const p = variante('<input type="text" name="ctl00$txtDateDebut" value="" /><input type="text" name="ctl00$txtDateFin" value="" />');
    await filtrerPage({ postFilter } as never, p, '2026-2027');
    const [, input] = postFilter.mock.calls[0] as unknown as [IntranetPage, Record<string, unknown>];
    expect(input).toMatchObject({
      kind: 'search',
      values: { ctl00$txtDateDebut: '01/09/2026', ctl00$txtDateFin: '31/08/2027', ctl00$chkMasquerSoldeNul: 'on' },
      button: { name: 'ctl00$btnAfficher' },
    });
  });

  const pageSansFiltreDeSaison = (): IntranetPage => {
    const h = html.replace(
      /<select[\s\S]*?<input type="submit"[^>]*>/,
      `<select name="ctl00$MainContent$ddlStructure"><option value="1" selected="selected">0123456789 - GROUPE TEST</option></select>
       <input type="checkbox" name="ctl00$MainContent$chkCacherSoldeZero" />
       <select name="ctl00$MainContent$ddlTri"><option value="NOM">Nom</option><option value="SOLDE">Solde</option></select>
       <input type="submit" name="ctl00$MainContent$btnValider" value="Valider" />`,
    );
    return { page: 'syntheseJournauxFamille', html: h, form: parseAspNetForm(h) };
  };
  const le28decembre2026 = new Date(2026, 11, 28);

  it('#203 — sans liste de saison ni dates, lit la saison courante telle quelle : case cochée, Valider', async () => {
    const postFilter = vi.fn(async (p: IntranetPage) => p);
    await filtrerPage({ postFilter } as never, pageSansFiltreDeSaison(), '2026-2027', le28decembre2026);
    const [, input] = postFilter.mock.calls[0] as unknown as [IntranetPage, Record<string, unknown>];
    expect(input).toEqual({
      kind: 'search',
      values: { ctl00$MainContent$chkCacherSoldeZero: 'on' },
      button: { name: 'ctl00$MainContent$btnValider', value: 'Valider' },
    });
  });

  it('#203 — sans liste de saison ni dates, refuse une autre saison que la courante', async () => {
    await expect(filtrerPage({} as never, pageSansFiltreDeSaison(), '2025-2026', le28decembre2026)).rejects.toThrow(
      /ne montre que la saison courante \(2026-2027\), pas « 2025-2026 »/,
    );
  });
});
