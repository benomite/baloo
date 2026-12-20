// #189 — Catégorie tiers envoyée à Comptaweb : un libellé choisi est cherché
// dans les options du formulaire du jour (aucun id figé côté Baloo) et son id
// part dans le corps POST ; un libellé introuvable bloque l'envoi en listant
// les options. Sans libellé, l'id par défaut (10) part comme avant.

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CreateEcritureInput } from '../types';

const html = { value: '' };
vi.mock('../http', () => ({
  fetchHtml: async () => html.value,
  ComptawebSessionExpiredError: class extends Error {},
}));

import { createEcriture } from '../ecritures-write';

const opts = (o: Array<[string, string]>) => o.map(([v, l]) => `<option value="${v}">${l}</option>`).join('');

function formulaire(): string {
  return `<form name="ecriturecomptable">
    <input name="ecriturecomptable[_token]" value="tok" />
    <select name="ecriturecomptable[devise]">${opts([['7', 'Euro']])}</select>
    <select name="ecriturecomptable[tierscateg]">${opts([
      ['', ''], ['4', 'Mon groupe'], ['5', 'Groupe de mon territoire'], ['6', 'Mon Territoire'],
      ['8', 'Echelon National'], ['9', 'Boutique (Scoutik)'], ['10', 'Autre : pas structure SGDF'],
    ])}</select>
    <select name="ecriturecomptable[tiersstructure]">${opts([['', ''], ['321', 'Groupe Saint-Exupéry']])}</select>
    <table><tbody data-prototype=""></tbody></table>
  </form>`;
}

const depense = (o: Partial<CreateEcritureInput> = {}): CreateEcritureInput => ({
  type: 'depense',
  libel: 'Foulards',
  dateecriture: '12/10/2026',
  montant: '42,50',
  modetransactionId: '1',
  comptebancaireId: '791',
  tiersCategId: '10',
  tiersStructureId: '',
  ventilations: [{ montant: '42,50', natureId: '1', activiteId: '2', brancheprojetId: '3' }],
  ...o,
});

const cfg = { baseUrl: 'https://cw.test', cookie: '' };

describe('createEcriture — catégorie tiers (#189)', () => {
  beforeEach(() => {
    html.value = formulaire();
  });

  it('le tiers choisi part avec l’id lu dans le formulaire (casse et accents indifférents)', async () => {
    const r = await createEcriture(cfg, depense({ tiersCategLabel: 'Boutique (scoutik)' }), { dryRun: true });
    expect(r.postBody).toMatchObject({
      'ecriturecomptable[tierscateg]': '9',
      'ecriturecomptable[tiersstructure]': '',
    });
  });

  it('tiers qui demande une structure : la structure choisie part aussi', async () => {
    const r = await createEcriture(
      cfg,
      depense({ tiersCategLabel: 'Groupe de mon territoire', tiersStructureLabel: 'groupe saint-exupery' }),
      { dryRun: true },
    );
    expect(r.postBody).toMatchObject({
      'ecriturecomptable[tierscateg]': '5',
      'ecriturecomptable[tiersstructure]': '321',
    });
  });

  it('sans choix : le défaut actuel (id 10, structure vide)', async () => {
    const r = await createEcriture(cfg, depense(), { dryRun: true });
    expect(r.postBody).toMatchObject({
      'ecriturecomptable[tierscateg]': '10',
      'ecriturecomptable[tiersstructure]': '',
    });
  });

  it('libellé introuvable : erreur qui liste les options, jamais un id deviné', async () => {
    await expect(createEcriture(cfg, depense({ tiersCategLabel: 'Boutique' }), { dryRun: true })).rejects.toThrow(
      /Catégorie tiers « Boutique » introuvable.*« Echelon National », « Boutique \(Scoutik\) »/,
    );
    await expect(
      createEcriture(cfg, depense({ tiersCategLabel: 'Autre territoire', tiersStructureLabel: 'Territoire Rhône' }), {
        dryRun: true,
      }),
    ).rejects.toThrow(/Catégorie tiers « Autre territoire » introuvable/);
    await expect(
      createEcriture(cfg, depense({ tiersCategLabel: 'Mon territoire', tiersStructureLabel: 'Territoire Rhône' }), {
        dryRun: true,
      }),
    ).rejects.toThrow(/Structure tiers « Territoire Rhône » introuvable.*« Groupe Saint-Exupéry »/);
  });
});
