import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

const m = vi.hoisted(() => ({ fail: false }));
vi.mock('../valorisation', async (orig) => {
  const real = await orig<typeof import('../valorisation')>();
  return {
    ...real,
    lireValorisation: async (saison: string) => {
      if (m.fail) throw new Error('Intranet injoignable');
      return {
        saison,
        benevolat_valorise: real.parseBenevolatValorise(
          readFileSync(join(__dirname, 'fixtures', 'benevolat-valorise.html'), 'utf8'),
        ),
        prestation_activites: { montantCents: 2, elements: [] },
      };
    },
  };
});

import { choisirSaison, parseBenevolatValorise, parsePrestationActivites } from '../valorisation';
import { parseAspNetForm } from '../aspnet-form';
import { ALLOWED_PAGES, assertPageAllowed, assertPostbackAllowed } from '../guard';
import type { IntranetPage } from '../client';
import { registerIntranetTools } from '../../mcp/tools/intranet';
import { captureTools } from '../../mcp/tools/__tests__/test-helpers';

const lire = (f: string) => readFileSync(join(__dirname, 'fixtures', f), 'utf8');
const benevolat = lire('benevolat-valorise.html');
const prestation = lire('prestation-activites.html');

describe('liste blanche', () => {
  it('admet les deux pages, et seulement des postbacks de filtre / recherche', () => {
    expect(assertPageAllowed(ALLOWED_PAGES.benevolatValorise)).toBe('benevolatValorise');
    expect(assertPageAllowed(ALLOWED_PAGES.prestationActivites)).toBe('prestationActivites');
    expect(() => assertPostbackAllowed('search', 'ctl00$btnAfficher')).not.toThrow();
    expect(() => assertPostbackAllowed('filter', 'ctl00$btnEnregistrer')).toThrow();
  });
});

describe('parseurs', () => {
  it('bénévolat valorisé : total et éléments du calcul, en centimes', () => {
    expect(parseBenevolatValorise(benevolat)).toEqual({
      montantCents: 1620000,
      elements: [
        { libelle: 'Heures de bénévolat des responsables', quantite: 1200, montantCents: 1440000 },
        { libelle: 'Heures de bénévolat du bureau', quantite: 150, montantCents: 180000 },
        { libelle: 'Taux horaire valorisé', quantite: null, montantCents: 1200 },
      ],
    });
  });
  it('prestation activités : montant et éléments du calcul', () => {
    expect(parsePrestationActivites(prestation)).toEqual({
      montantCents: 170000,
      elements: [
        { libelle: "Journées d'activité éligibles", quantite: 3400, montantCents: null },
        { libelle: 'Taux par journée', quantite: null, montantCents: 50 },
      ],
    });
  });
  it('ne sort aucun nom d’enfant du tableau de détail', () => {
    expect(benevolat).toContain('Dupont');
    const json = JSON.stringify(parseBenevolatValorise(benevolat));
    for (const nom of ['Dupont', 'Léa', 'Martin', 'Hugo', '2015', '2016']) expect(json).not.toContain(nom);
  });
  it('ignore un tableau de personnes même placé avant le calcul et doté d’un total', () => {
    const html = `<table><tr><th>Enfant</th><th>Jours</th><th>Montant</th></tr>
      <tr><td>Léa Dupont</td><td>12</td><td>6,00 €</td></tr>
      <tr><td>Total prestation</td><td>12</td><td>6,00 €</td></tr></table>
      <table><tr><td>Journées</td><td>3400</td><td></td></tr><tr><td>Total prestation</td><td></td><td>1 700,00 €</td></tr></table>`;
    const r = parsePrestationActivites(html);
    expect(r.montantCents).toBe(170000);
    expect(JSON.stringify(r)).not.toContain('Dupont');
  });
  it('échoue clairement sans montant', () => {
    expect(() => parsePrestationActivites('<table><tr><td>x</td><td>y</td></tr></table>')).toThrow(/introuvable/);
  });
});

describe('choisirSaison', () => {
  const page = (): IntranetPage => ({ page: 'benevolatValorise', html: benevolat, form: parseAspNetForm(benevolat) });
  it('choisit la saison et clique Afficher', async () => {
    const postFilter = vi.fn(async (p: IntranetPage) => p);
    await choisirSaison({ postFilter } as never, page(), '2024-2025');
    expect((postFilter.mock.calls[0] as unknown[])[1]).toMatchObject({
      kind: 'search',
      values: { 'ctl00$ddlSaison': '2024-2025' },
      button: { name: 'ctl00$btnAfficher' },
    });
  });
  it('refuse une saison absente', async () => {
    await expect(choisirSaison({} as never, page(), '1999-2000')).rejects.toThrow(/absente/);
  });
});

describe('intranet_pilotage_valorisation', () => {
  const tool = () => captureTools(registerIntranetTools).intranet_pilotage_valorisation;
  it('annonce lecture en direct, rien stocké ni écrit, isError', () => {
    const d = tool().description;
    expect(d).toMatch(/EN DIRECT/);
    expect(d).toMatch(/lent, pas de cache/);
    expect(d).toMatch(/ne stocke rien/);
    expect(d).toMatch(/n'écrit rien/);
    expect(d).toMatch(/isError/);
  });
  it('renvoie les deux montants, et isError en cas d’échec', async () => {
    m.fail = false;
    const ok = (await tool().handler({ saison: '2025-2026' })) as { content: { text: string }[] };
    expect(JSON.parse(ok.content[0].text).prestation_activites.montantCents).toBe(2);
    expect(JSON.parse(ok.content[0].text).benevolat_valorise.montantCents).toBe(1620000);
    for (const nom of ['Dupont', 'Léa', 'Martin', 'Hugo', '2015', '2016']) expect(ok.content[0].text).not.toContain(nom);
    m.fail = true;
    const ko = (await tool().handler({ saison: '2025-2026' })) as { isError?: boolean; content: { text: string }[] };
    expect(ko.isError).toBe(true);
    expect(JSON.parse(ko.content[0].text).erreur).toMatch(/injoignable/);
  });
});
