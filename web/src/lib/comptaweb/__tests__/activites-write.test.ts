// #180 — Le client trouve le formulaire Administration > Activités > Ajouter
// en suivant le menu (aucune URL figée), le lit (libellé, catégorie, jeton
// CSRF), l'envoie, et ne prend jamais un formulaire ré-affiché pour un succès.
//
// Test rouge ? Si Comptaweb a changé son menu ou son formulaire, ouvre la
// page dans un navigateur et ajuste `trouverLienActivites` / `trouverLienAjout`
// / `parseFormulaireActivite` (noms des champs libellé / catégorie).

import { describe, it, expect } from 'vitest';
import {
  activiteExiste,
  corpsActivite,
  envoyerActivite,
  lireFormulaireActivite,
  normaliserLibelle,
  parseFormulaireActivite,
} from '../activites-write';
import { ComptawebSessionExpiredError } from '../http';

const config = { baseUrl: 'https://comptaweb.test', cookie: 'x=y' };

const MENU = `
  <nav><ul>
    <li><a href="/recettedepense?m=1">Recettes / Dépenses</a></li>
    <li class="dropdown">Administration<ul>
      <li><a href="/comptebancaire?m=1">Comptes bancaires</a></li>
      <li><a href="/activite?m=1">Activités</a></li>
    </ul></li>
  </ul></nav>`;

const LISTE = `
  <h1>Activités</h1>
  <a class="btn" href="/activite/creer"><i class="fa fa-plus"></i> Ajouter</a>
  <table><tr><td>ExtraJob</td></tr></table>`;

const FORM = `
  <form name="activite" method="post" action="/activite/nouveau">
    <input type="text" name="activite[libelle]" value="" />
    <select name="activite[categorieactivite]">
      <option value="">Choisir…</option>
      <option value="3">Extra-job</option>
      <option value="4">Week-end</option>
    </select>
    <select name="activite[structure]"><option value="77" selected>Groupe</option></select>
    <input type="checkbox" name="activite[actif]" value="1" checked />
    <input type="checkbox" name="activite[archive]" value="1" />
    <input type="hidden" name="activite[_token]" value="csrf-abc" />
    <button type="submit" name="activite[submit]">Enregistrer</button>
  </form>`;

function lireDepuis(pages: Record<string, string>) {
  const lues: string[] = [];
  const lire = async (_c: unknown, path: string) => {
    lues.push(path);
    if (!(path in pages)) throw new Error(`page inattendue ${path}`);
    return pages[path];
  };
  return { lire, lues };
}

describe('normaliserLibelle', () => {
  it('ignore accents, casse, tirets et espaces', () => {
    expect(normaliserLibelle('  Calèche du  Père-Noël ')).toBe(normaliserLibelle('caleche du pere noel'));
    expect(normaliserLibelle('Extra-job')).toBe(normaliserLibelle('EXTRA JOB'));
  });
});

describe('lireFormulaireActivite — menu → liste → Ajouter', () => {
  it('suit le lien « Activités » du menu puis « Ajouter », et lit le formulaire', async () => {
    const { lire, lues } = lireDepuis({ '/exercice?m=1': MENU, '/activite?m=1': LISTE, '/activite/creer': FORM });
    const form = await lireFormulaireActivite(config, { lire });
    expect(lues).toEqual(['/exercice?m=1', '/activite?m=1', '/activite/creer']);
    expect(form.actionPath).toBe('/activite/nouveau');
    expect(form.champLibelle).toBe('activite[libelle]');
    expect(form.champCategorie).toBe('activite[categorieactivite]');
    expect(form.categories).toEqual([
      { value: '3', label: 'Extra-job' },
      { value: '4', label: 'Week-end' },
    ]);
  });

  it('formulaire directement sur la liste : pas de troisième page', async () => {
    const { lire, lues } = lireDepuis({ '/exercice?m=1': MENU, '/activite?m=1': LISTE + FORM });
    const form = await lireFormulaireActivite(config, { lire });
    expect(lues).toHaveLength(2);
    expect(form.formPath).toBe('/activite?m=1');
  });

  it('menu sans « Activités » : erreur explicite, rien de deviné', async () => {
    const { lire } = lireDepuis({ '/exercice?m=1': '<a href="/recettedepense?m=1">Recettes</a>' });
    await expect(lireFormulaireActivite(config, { lire })).rejects.toThrow(/Activités.*introuvable/);
  });

  it('page d’ajout sans formulaire reconnaissable : erreur explicite', async () => {
    const { lire } = lireDepuis({ '/exercice?m=1': MENU, '/activite?m=1': LISTE, '/activite/creer': '<p>Accès refusé</p>' });
    await expect(lireFormulaireActivite(config, { lire })).rejects.toThrow(/Formulaire d'ajout d'activité introuvable/);
  });

  it('refuse de suivre un lien hors du domaine Comptaweb', async () => {
    const { lire } = lireDepuis({ '/exercice?m=1': '<a href="https://ailleurs.test/activite">Activités</a>' });
    await expect(lireFormulaireActivite(config, { lire })).rejects.toThrow(/hors de/);
  });
});

describe('corpsActivite', () => {
  it('envoie libellé, catégorie, jeton CSRF et valeurs par défaut — pas les cases décochées', () => {
    const form = parseFormulaireActivite(FORM, '/activite/creer')!;
    const body = corpsActivite(form, 'Calèche du Père Noël', '3');
    expect(body.get('activite[libelle]')).toBe('Calèche du Père Noël');
    expect(body.get('activite[categorieactivite]')).toBe('3');
    expect(body.get('activite[_token]')).toBe('csrf-abc');
    expect(body.get('activite[structure]')).toBe('77');
    expect(body.get('activite[actif]')).toBe('1');
    expect(body.has('activite[archive]')).toBe(false);
    expect(body.has('activite[submit]')).toBe(true);
  });
});

describe('envoyerActivite — interprétation de la réponse', () => {
  const form = parseFormulaireActivite(FORM, '/activite/creer')!;
  const poster = (status: number, location = '', body = '') => async () => ({ status, location, body });

  it('redirection : envoi accepté (la preuve vient de la relecture de la liste)', async () => {
    await expect(envoyerActivite(config, form, 'X', '3', { poster: poster(302, '/activite?m=1') })).resolves.toBeUndefined();
  });

  it('redirection vers le login : session expirée, rien de créé', async () => {
    await expect(
      envoyerActivite(config, form, 'X', '3', { poster: poster(302, 'https://auth.sgdf.fr/auth/realms/x') }),
    ).rejects.toBeInstanceOf(ComptawebSessionExpiredError);
  });

  it('formulaire ré-affiché avec erreur : rejet avec le message de Comptaweb', async () => {
    const body = FORM.replace('</form>', '<div class="invalid-feedback">Ce libellé est déjà utilisé.</div></form>');
    await expect(envoyerActivite(config, form, 'X', '3', { poster: poster(200, '', body) })).rejects.toThrow(
      /rejetée.*déjà utilisé/,
    );
  });

  it('formulaire ré-affiché sans message : rejet quand même, jamais un succès', async () => {
    await expect(envoyerActivite(config, form, 'X', '3', { poster: poster(200, '', FORM) })).rejects.toThrow(/rejetée/);
  });
});

describe('activiteExiste', () => {
  it('retrouve une activité malgré accents et casse', () => {
    const liste = [
      { value: '', label: 'Choisir' },
      { value: '12', label: 'Calèche du Père Noël' },
    ];
    expect(activiteExiste(liste, 'caleche du pere noel')?.value).toBe('12');
    expect(activiteExiste(liste, 'Calèche')).toBeNull();
  });
});
