// #185 — Chemins des pages de l'Intranet : accueil, redirections, page introuvable, relevé.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { IntranetClient, IntranetPageIntrouvableError, liensAccueil } from '../client';
import { IntranetSessionExpiredError } from '../auth';
import { ALLOWED_PAGES, type IntranetPageKey } from '../guard';
import { parseAspNetForm } from '../aspnet-form';
import { cheminsDansLeMenu, liensDuMenu, releverPages } from '../menu';

afterEach(() => vi.unstubAllGlobals());

const redirection = (location: string) => new Response(null, { status: 302, headers: { location } });
const ERREUR = `/Specialisation/Sgdf/erreurs/Erreur.aspx?aspxerrorpath=${ALLOWED_PAGES.journalStructure}`;
// Menu où le Journal structure aurait déménagé : le relevé doit le dire.
const MENU = `<html><body><ul id="menu">
  <li><a href="/Specialisation/Sgdf/Ailleurs/ConsultationEcrituresStructure.aspx?ids=12">Journal de la structure</a></li>
  <li><a href="FluxFinanciers/SyntheseJournauxFamille.aspx">Synthèse</a></li>
  <li><a href="https://intranet.sgdf.fr/Specialisation/Sgdf/Pilotage/Adherents/DonsLocaux.aspx">Dons locaux</a></li>
  <li><a href="https://autre.exemple.fr/Specialisation/Sgdf/Pilotage/Extraction/Paiements.aspx">ailleurs</a></li>
  <li><a href="javascript:__doPostBack('ctl00$lnk','')">postback</a></li>
  <li><a href="/Documents/guide.pdf">guide</a></li>
</ul></body></html>`;

// Relevé du chef sur le vrai Intranet, 20/12/2026 (liens relatifs à l'accueil).
const MENU_REEL = `<html><body><ul id="menu">
  <li><a href="FluxFinanciers/ConsultationEcrituresStructure.aspx">Journal structure</a></li>
  <li><a href="FluxFinanciers/ConsultationEcrituresFamille.aspx">Journal famille</a></li>
  <li><a href="FluxFinanciers/EnregistrementReglementFamille.aspx">Enregistrer un règlement de famille</a></li>
  <li><a href="FluxFinanciers/SyntheseJournauxFamille.aspx">Synthèse des journaux de famille</a></li>
  <li><a href="Pilotage/Extraction/Paiements.aspx">Extraction des paiements</a></li>
  <li><a href="Pilotage/ActivitesAnnee/BenevolatValorise.aspx">Calcul du bénévolat valorisé</a></li>
  <li><a href="Pilotage/ActivitesAnnee/PrestationPSCAF.aspx">Prestation activités (PS CAF)</a></li>
  <li><a href="Pilotage/Adherents/ChiffreAffaire.aspx">Chiffre d'affaire des adhésions</a></li>
  <li><a href="Pilotage/Adherents/DonsLocaux.aspx">Dons locaux</a></li>
</ul></body></html>`;

const url = (call: unknown[]) => (call[0] as URL).pathname;

describe('#185 — chemins relevés sur le vrai Intranet', () => {
  it("chaque page de la liste blanche est à l'adresse relevée dans le menu (sinon : relancer intranet_connexion et recopier `pages`)", () => {
    expect(ALLOWED_PAGES).toEqual({
      accueil: '/Specialisation/Sgdf/Accueil.aspx',
      journalStructure: '/Specialisation/Sgdf/FluxFinanciers/ConsultationEcrituresStructure.aspx',
      extractionPaiements: '/Specialisation/Sgdf/Pilotage/Extraction/Paiements.aspx',
      syntheseJournauxFamille: '/Specialisation/Sgdf/FluxFinanciers/SyntheseJournauxFamille.aspx',
      benevolatValorise: '/Specialisation/Sgdf/Pilotage/ActivitesAnnee/BenevolatValorise.aspx',
      prestationActivites: '/Specialisation/Sgdf/Pilotage/ActivitesAnnee/PrestationPSCAF.aspx',
      chiffreAffaireAdhesions: '/Specialisation/Sgdf/Pilotage/Adherents/ChiffreAffaire.aspx',
      donsLocaux: '/Specialisation/Sgdf/Pilotage/Adherents/DonsLocaux.aspx',
      reglementFamille: '/Specialisation/Sgdf/FluxFinanciers/EnregistrementReglementFamille.aspx',
    });
  });

  it('le relevé du menu réel dit « ok » pour chaque page', () => {
    const releve = releverPages(liensAccueil(MENU_REEL));
    expect(releve).toHaveLength(Object.keys(ALLOWED_PAGES).length - 1);
    for (const r of releve) expect(r, r.page).toMatchObject({ statut: 'ok', chemins_menu: [r.chemin] });
  });
});

describe('#185 — accueil et redirections', () => {

  it('suit une redirection GET vers une page de la liste blanche sur le même hôte', async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(redirection(`https://intranet.sgdf.fr${ALLOWED_PAGES.accueil}?r=1`))
      .mockResolvedValueOnce(new Response('<html>accueil</html>'));
    vi.stubGlobal('fetch', fetchSpy);
    const page = await new IntranetClient('c=1').getPage(ALLOWED_PAGES.journalStructure);
    expect(page.page).toBe('accueil');
    expect(page.html).toContain('accueil');
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(url(fetchSpy.mock.calls[1])).toBe('/Specialisation/Sgdf/Accueil.aspx');
    const init = fetchSpy.mock.calls[1][1] as RequestInit;
    expect((init.headers as Record<string, string>).Cookie).toBe('c=1');
  });

  it('ne suit pas une redirection hors liste blanche, ni vers un autre hôte', async () => {
    for (const loc of ['/Adhesion/SupprimerAdherent.aspx', `https://ailleurs.exemple.fr${ALLOWED_PAGES.accueil}`]) {
      const fetchSpy = vi.fn().mockResolvedValueOnce(redirection(loc));
      vi.stubGlobal('fetch', fetchSpy);
      await expect(new IntranetClient('c=1').getPage(ALLOWED_PAGES.accueil)).rejects.toThrow(/Redirection inattendue/);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }
  });

  it("ne suit jamais une redirection après un POST (l'écriture se juge sur sa réponse)", async () => {
    const html = readFileSync(join(__dirname, 'fixtures', 'reglement-famille.html'), 'utf8');
    const fetchSpy = vi.fn().mockResolvedValueOnce(redirection(ALLOWED_PAGES.reglementFamille));
    vi.stubGlobal('fetch', fetchSpy);
    const page = { page: 'reglementFamille' as const, html, form: parseAspNetForm(html) };
    await expect(
      new IntranetClient('c=1').submitWrite(page, { values: {}, button: { name: 'ctl00$btnEnregistrerReglement', value: 'OK' } }, true),
    ).rejects.toThrow(/Redirection inattendue/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("#201 — suit l'aiguillage Default.aspx vers une page admise et reporte ses cookies", async () => {
    const cible = ALLOWED_PAGES.journalStructure;
    const aiguillage = new Response(null, {
      status: 302,
      headers: { location: `/Specialisation/Sgdf/Default.aspx?redirect=${encodeURIComponent(cible)}&delegation=1&saison=2027&individu=9` },
    });
    aiguillage.headers.append('set-cookie', 'ctx=abc; path=/; HttpOnly');
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(aiguillage)
      .mockResolvedValueOnce(redirection(cible))
      .mockResolvedValueOnce(new Response('<html>journal</html>'));
    vi.stubGlobal('fetch', fetchSpy);
    const page = await new IntranetClient('c=1').getPage(cible);
    expect(page.page).toBe('journalStructure');
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(url(fetchSpy.mock.calls[1])).toBe('/Specialisation/Sgdf/Default.aspx');
    expect((fetchSpy.mock.calls[1][1] as RequestInit).method).toBe('GET');
    expect(((fetchSpy.mock.calls[2][1] as RequestInit).headers as Record<string, string>).Cookie).toBe('c=1; ctx=abc');
  });

  it("#201 — refuse l'aiguillage sans redirect, vers une page hors liste blanche ou un autre hôte, et après un POST", async () => {
    const d = '/Specialisation/Sgdf/Default.aspx';
    for (const loc of [
      d,
      `${d}?redirect=${encodeURIComponent('/Adhesion/SupprimerAdherent.aspx')}`,
      `${d}?redirect=${encodeURIComponent(`https://ailleurs.exemple.fr${ALLOWED_PAGES.accueil}`)}`,
      `https://ailleurs.exemple.fr${d}?redirect=${encodeURIComponent(ALLOWED_PAGES.accueil)}`,
    ]) {
      const fetchSpy = vi.fn().mockResolvedValueOnce(redirection(loc));
      vi.stubGlobal('fetch', fetchSpy);
      await expect(new IntranetClient('c=1').getPage(ALLOWED_PAGES.accueil)).rejects.toThrow(/Redirection inattendue/);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    }
    const html = readFileSync(join(__dirname, 'fixtures', 'reglement-famille.html'), 'utf8');
    const fetchSpy = vi.fn().mockResolvedValueOnce(redirection(`${d}?redirect=${encodeURIComponent(ALLOWED_PAGES.reglementFamille)}`));
    vi.stubGlobal('fetch', fetchSpy);
    const page = { page: 'reglementFamille' as const, html, form: parseAspNetForm(html) };
    await expect(
      new IntranetClient('c=1').submitWrite(page, { values: {}, button: { name: 'ctl00$btnEnregistrerReglement', value: 'OK' } }, true),
    ).rejects.toThrow(/Redirection inattendue/);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it('arrête une boucle de redirections', async () => {
    const fetchSpy = vi.fn(async () => redirection(ALLOWED_PAGES.accueil));
    vi.stubGlobal('fetch', fetchSpy);
    await expect(new IntranetClient('c=1').getPage(ALLOWED_PAGES.accueil)).rejects.toThrow(/Redirection inattendue/);
    expect(fetchSpy.mock.calls.length).toBeLessThanOrEqual(4);
  });

  it('une redirection vers auth.sgdf.fr reste une session expirée', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => redirection('https://auth.sgdf.fr/auth/x')));
    await expect(new IntranetClient('c=1').getPage(ALLOWED_PAGES.accueil)).rejects.toBeInstanceOf(
      IntranetSessionExpiredError,
    );
  });
});

describe('#185 — page introuvable', () => {
  it("dit « page introuvable : chemin à corriger » et donne le chemin que cite le menu", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(redirection(ERREUR))
      .mockResolvedValueOnce(new Response(MENU));
    vi.stubGlobal('fetch', fetchSpy);
    const err = await new IntranetClient('c=1').getPage(ALLOWED_PAGES.journalStructure).catch((e) => e);
    expect(err).toBeInstanceOf(IntranetPageIntrouvableError);
    expect(err.message).toContain(`introuvable : ${ALLOWED_PAGES.journalStructure}`);
    expect(err.message).toMatch(/Chemin à corriger dans ALLOWED_PAGES\.journalStructure/);
    expect(err.message).toContain('/Specialisation/Sgdf/Ailleurs/ConsultationEcrituresStructure.aspx');
    expect(err.message).not.toMatch(/Redirection inattendue/);
    expect(url(fetchSpy.mock.calls[1])).toBe(ALLOWED_PAGES.accueil);
  });

  it("le dit aussi quand le menu ne cite pas la page (ou que l'accueil est illisible)", async () => {
    const fetchSpy = vi
      .fn()
      .mockResolvedValueOnce(redirection(ERREUR))
      .mockResolvedValueOnce(new Response('boom', { status: 500 }));
    vi.stubGlobal('fetch', fetchSpy);
    const err = await new IntranetClient('c=1').getPage(ALLOWED_PAGES.extractionPaiements).catch((e) => e);
    expect(err).toBeInstanceOf(IntranetPageIntrouvableError);
    expect(err.message).toMatch(/relever son adresse dans un navigateur/);
  });

  it("vaut aussi pour un postback : page d'erreur ≠ redirection inattendue", async () => {
    const html = readFileSync(join(__dirname, 'fixtures', 'extraction-paiements.html'), 'utf8');
    vi.stubGlobal('fetch', vi.fn(async () => redirection(ERREUR)));
    const page = { page: 'extractionPaiements' as const, html, form: parseAspNetForm(html) };
    await expect(
      new IntranetClient('c=1').postFilter(page, { kind: 'filter', eventTarget: 'ctl00$ddlPeriode' }),
    ).rejects.toBeInstanceOf(IntranetPageIntrouvableError);
  });
});

describe('#185 — relevé des chemins dans le menu', () => {
  it('garde les pages .aspx du même hôte, sans paramètres', () => {
    expect(liensAccueil(MENU)).toEqual([
      '/Specialisation/Sgdf/Ailleurs/ConsultationEcrituresStructure.aspx',
      '/Specialisation/Sgdf/FluxFinanciers/SyntheseJournauxFamille.aspx',
      '/Specialisation/Sgdf/Pilotage/Adherents/DonsLocaux.aspx',
    ]);
    expect(liensDuMenu('<a href="X.aspx">x</a>', 'https://intranet.sgdf.fr/Dossier/Accueil.aspx')).toEqual([
      '/Dossier/X.aspx',
    ]);
  });

  it('compare chaque page de la liste blanche au menu', () => {
    const releve = releverPages(liensAccueil(MENU));
    const de = (p: IntranetPageKey) => releve.find((r) => r.page === p);
    expect(releve.map((r) => r.page)).not.toContain('accueil');
    expect(de('syntheseJournauxFamille')).toMatchObject({ statut: 'ok' });
    expect(de('donsLocaux')).toMatchObject({ statut: 'ok' });
    expect(de('journalStructure')).toMatchObject({
      statut: 'a_corriger',
      chemin: ALLOWED_PAGES.journalStructure,
      chemins_menu: ['/Specialisation/Sgdf/Ailleurs/ConsultationEcrituresStructure.aspx'],
    });
    expect(de('extractionPaiements')).toMatchObject({ statut: 'absente_du_menu', chemins_menu: [] });
    expect(cheminsDansLeMenu('donsLocaux', ['/A/donslocaux.ASPX'])).toEqual(['/A/donslocaux.ASPX']);
  });
});

describe('#185 — fixtures', () => {
  const FIXTURES: Record<string, IntranetPageKey> = {
    'benevolat-valorise.html': 'benevolatValorise',
    'chiffre-affaire-adhesions.html': 'chiffreAffaireAdhesions',
    'dons-locaux.html': 'donsLocaux',
    'extraction-paiements.html': 'extractionPaiements',
    'journal-structure.html': 'journalStructure',
    'prestation-activites.html': 'prestationActivites',
    'reglement-famille.html': 'reglementFamille',
    'synthese-journaux-famille.html': 'syntheseJournauxFamille',
  };

  it.each(Object.entries(FIXTURES))(
    "%s poste vers sa page de la liste blanche (sinon : recopier l'action du formulaire réel)",
    (fichier, page) => {
      const form = parseAspNetForm(readFileSync(join(__dirname, 'fixtures', fichier), 'utf8'));
      const base = new URL(ALLOWED_PAGES[page], 'https://intranet.sgdf.fr');
      expect(new URL(form.action ?? '', base).pathname).toBe(ALLOWED_PAGES[page]);
    },
  );
});
