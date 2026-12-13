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
});
