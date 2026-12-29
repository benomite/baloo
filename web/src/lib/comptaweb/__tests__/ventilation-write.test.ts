import { describe, it, expect } from 'vitest';
import {
  corpsVentilation,
  envoyerVentilation,
  lienDeModification,
  lireFormulaireVentilation,
  parseFormulaireVentilation,
} from '../ventilation-write';
import { ComptawebSessionExpiredError } from '../http';

const config = { baseUrl: 'https://comptaweb.test', cookie: 'x=y' };
const DETAILS = 'ecriturecomptable[ecriturecomptabledetails]';

function selects(index: string, choisis: Partial<Record<'nature' | 'activite' | 'brancheprojet', string>> = {}) {
  const option = (champ: keyof typeof choisis, value: string, label: string) =>
    `<option value="${value}"${choisis[champ] === value ? ' selected' : ''}>${label}</option>`;
  return `
    <td><select name="${DETAILS}[${index}][nature]"><option value="">Choisir</option>${option('nature', '31', 'Frais Bancaires')}${option('nature', '12', 'Cotisations')}</select></td>
    <td><select name="${DETAILS}[${index}][activite]"><option value="">Choisir</option>${option('activite', '5', 'Fonctionnement')}${option('activite', '8', 'Calèche du Père Noël')}</select></td>
    <td><select name="${DETAILS}[${index}][brancheprojet]"><option value="">Choisir</option>${option('brancheprojet', '40', 'Groupe')}${option('brancheprojet', '41', 'Louveteaux')}</select></td>`;
}

function ligne(index: string, montant: string, choisis = {}) {
  return `<tr>
    <td><input type="text" name="${DETAILS}[${index}][montant]" value="${montant}" /></td>
    <td><input type="hidden" name="${DETAILS}[${index}][montantEUR]" value="${montant}" /></td>
    ${selects(index, choisis)}
  </tr>`;
}

const PROTOTYPE = ligne('__name__', '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function formulaire(lignes: string) {
  return `
    <form name="ecriturecomptable" method="post" action="/recettedepense/777/actualiser">
      <input type="hidden" name="ecriturecomptable[_token]" value="csrf-1" />
      <input type="text" name="ecriturecomptable[libel]" value="RELEVE TPE 12/12" />
      <input type="text" name="ecriturecomptable[montant]" value="120.00" />
      <table><tbody data-prototype="${PROTOTYPE}">${lignes}</tbody></table>
      <button type="submit" name="ecriturecomptable[submit]">Enregistrer</button>
    </form>`;
}

const AFFICHER = `
  <h1>Écriture 777</h1>
  <a href="/recettedepense?m=1">Retour</a>
  <a class="btn" href="/recettedepense/777/actualiser?depuis=afficher">Modifier</a>`;

const AFFICHER_COMMISSION = `
  <a href="/recettedepense/777/actualiser">Modifier</a>
  <a href="/recettedepense/777/ventilation/actualiser">Modifier ventilation</a>`;

function lireDepuis(pages: Record<string, string>) {
  const lues: { path: string; referer?: string }[] = [];
  const lire = async (_c: unknown, path: string, referer?: string) => {
    lues.push({ path, referer });
    if (!(path in pages)) throw new Error(`page inattendue ${path}`);
    return pages[path];
  };
  return { lire, lues };
}

describe('lienDeModification', () => {
  it('suit le lien « Modifier » de la page Afficher, avec ses paramètres', () => {
    expect(lienDeModification(AFFICHER, 777)).toBe('/recettedepense/777/actualiser?depuis=afficher');
  });

  it('préfère « Modifier ventilation » quand la page le propose (commission de télécollecte)', () => {
    expect(lienDeModification(AFFICHER_COMMISSION, 777)).toBe('/recettedepense/777/ventilation/actualiser');
  });

  it("sans lien de modification de cette écriture : null, rien de deviné", () => {
    expect(lienDeModification('<a href="/recettedepense/12/actualiser">Modifier</a>', 777)).toBeNull();
  });
});

describe('lireFormulaireVentilation — Afficher → Modifier', () => {
  it("ouvre d'abord la page Afficher, puis le formulaire depuis elle (Referer), et lit lignes et options", async () => {
    const { lire, lues } = lireDepuis({
      '/recettedepense/777/afficher': AFFICHER,
      '/recettedepense/777/actualiser?depuis=afficher': formulaire(ligne('0', '120.00')),
    });
    const form = await lireFormulaireVentilation(config, 777, { lire });
    expect(lues).toEqual([
      { path: '/recettedepense/777/afficher', referer: undefined },
      { path: '/recettedepense/777/actualiser?depuis=afficher', referer: '/recettedepense/777/afficher' },
    ]);
    expect(form.actionPath).toBe('/recettedepense/777/actualiser');
    expect(form.lignes).toEqual([
      { prefixe: `${DETAILS}[0]`, montantCents: 12000, nature: '', activite: '', brancheprojet: '' },
    ]);
    expect(form.options.activite).toEqual([
      { value: '5', label: 'Fonctionnement' },
      { value: '8', label: 'Calèche du Père Noël' },
    ]);
    expect(form.prototype?.prefixe).toBe(`${DETAILS}[__name__]`);
  });

  it('lit la nature déjà saisie d’une commission', () => {
    const form = parseFormulaireVentilation(formulaire(ligne('0', '1.20', { nature: '31' })), '/x')!;
    expect(form.lignes[0]).toMatchObject({ montantCents: 120, nature: '31', activite: '', brancheprojet: '' });
  });

  it('page Afficher sans lien de modification : erreur explicite', async () => {
    const { lire } = lireDepuis({ '/recettedepense/777/afficher': '<p>Écriture clôturée</p>' });
    await expect(lireFormulaireVentilation(config, 777, { lire })).rejects.toThrow(/Modifier.*introuvable/);
  });

  it('page de modification sans selects de ventilation : erreur explicite', async () => {
    const { lire } = lireDepuis({
      '/recettedepense/777/afficher': AFFICHER,
      '/recettedepense/777/actualiser?depuis=afficher': '<form><input name="a[libel]" /></form>',
    });
    await expect(lireFormulaireVentilation(config, 777, { lire })).rejects.toThrow(/Formulaire de ventilation introuvable/);
  });
});

describe('corpsVentilation', () => {
  it('garde le jeton CSRF et les autres champs, pose montant (point décimal) et ventilation', () => {
    const form = parseFormulaireVentilation(formulaire(ligne('0', '120.00')), '/x')!;
    const body = corpsVentilation(form, [{ montantCents: 12000, nature: '12', activite: '8', brancheprojet: '41' }]);
    expect(body.get('ecriturecomptable[_token]')).toBe('csrf-1');
    expect(body.get('ecriturecomptable[libel]')).toBe('RELEVE TPE 12/12');
    expect(body.get(`${DETAILS}[0][montant]`)).toBe('120.00');
    expect(body.get(`${DETAILS}[0][montantEUR]`)).toBe('120.00');
    expect(body.get(`${DETAILS}[0][nature]`)).toBe('12');
    expect(body.get(`${DETAILS}[0][activite]`)).toBe('8');
    expect(body.get(`${DETAILS}[0][brancheprojet]`)).toBe('41');
    expect(body.getAll(`${DETAILS}[0][nature]`)).toHaveLength(1);
  });

  it('ajoute une ligne depuis le prototype, au premier index libre', () => {
    const form = parseFormulaireVentilation(formulaire(ligne('0', '120.00')), '/x')!;
    const body = corpsVentilation(form, [
      { montantCents: 10000, nature: '12', activite: '8', brancheprojet: '41' },
      { montantCents: 2000, nature: '12', activite: '5', brancheprojet: '40' },
    ]);
    expect(body.get(`${DETAILS}[0][montant]`)).toBe('100.00');
    expect(body.get(`${DETAILS}[1][montant]`)).toBe('20.00');
    expect(body.get(`${DETAILS}[1][montantEUR]`)).toBe('20.00');
    expect(body.get(`${DETAILS}[1][activite]`)).toBe('5');
  });
});

describe('envoyerVentilation — interprétation de la réponse', () => {
  const form = parseFormulaireVentilation(formulaire(ligne('0', '120.00')), '/recettedepense/777/actualiser')!;
  const lignes = [{ montantCents: 12000, nature: '12', activite: '8', brancheprojet: '41' }];
  const poster = (status: number, location = '', body = '') => async () => ({ status, location, body });

  it('redirection : envoi accepté (la preuve vient de la relecture de l’écriture)', async () => {
    await expect(envoyerVentilation(config, form, lignes, { poster: poster(302, '/recettedepense/777/afficher') })).resolves.toBeUndefined();
  });

  it('redirection vers le login : session expirée', async () => {
    await expect(
      envoyerVentilation(config, form, lignes, { poster: poster(302, 'https://auth.sgdf.fr/auth/realms/x') }),
    ).rejects.toBeInstanceOf(ComptawebSessionExpiredError);
  });

  it('formulaire ré-affiché : rejet, jamais un succès', async () => {
    const body = formulaire(ligne('0', '120.00')).replace('</form>', '<div class="invalid-feedback">Branche obligatoire</div></form>');
    await expect(envoyerVentilation(config, form, lignes, { poster: poster(200, '', body) })).rejects.toThrow(
      /rejetée.*Branche obligatoire/,
    );
  });
});
