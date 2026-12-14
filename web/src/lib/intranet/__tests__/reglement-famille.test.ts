import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { buildReglementFamille } from '../reglement-famille';
import { IntranetClient, type IntranetPage } from '../client';
import { ALLOWED_PAGES, IntranetForbiddenError, assertRequestAllowed } from '../guard';

afterEach(() => vi.unstubAllGlobals());

const html = readFileSync(resolve(__dirname, 'fixtures', 'reglement-famille.html'), 'utf8');
const P = ALLOWED_PAGES.reglementFamille;
const C = 'ctl00$ContentPlaceHolder1$';
const base = { family: 'Famille A', amount: 123.5, mode: 'Autre (chèque, espèces…)', date: '2026-12-14' };

describe('dry run du règlement de famille', () => {
  it('produit les champs saisis et le formulaire ASP.NET prêt à envoyer', () => {
    const r = buildReglementFamille(base, html);
    if (!r.ok) throw new Error(r.error);
    expect(r.dryRun.lines.map((l) => [l.label, l.display])).toEqual([
      ['Famille', 'FAMILLE A'],
      ['Mode', 'Autre (chèque, espèces…)'],
      ['Montant', '123,50 €'],
      ['Date', '14/12/2026'],
    ]);
    const b = r.dryRun.body;
    expect(b.get('__VIEWSTATE')).toBe('VS');
    expect(b.get('__EVENTVALIDATION')).toBe('EV');
    expect(b.get(`${C}ddlFamille`)).toBe('101');
    expect(b.get(`${C}ddlMode`)).toBe('AUTRE');
    expect(b.get(`${C}txtMontant`)).toBe('123,50');
    expect(b.get(`${C}txtDate`)).toBe('14/12/2026');
    expect(b.get(`${C}btnEnregistrerReglement`)).toBe('Enregistrer');
    expect(b.has(`${C}btnSupprimer`)).toBe(false);
    expect(b.has(`${C}btnAnnuler`)).toBe(false);
    expect(r.dryRun.readable).toContain('Montant : 123,50 €');
  });

  it('accepte le mode paiement en ligne', () => {
    const r = buildReglementFamille({ ...base, mode: 'paiement securise en ligne' }, html);
    expect(r.ok && r.dryRun.body.get(`${C}ddlMode`)).toBe('ENLIGNE');
  });

  it('refuse une famille inconnue, sans formulaire partiel', () => {
    const r = buildReglementFamille({ ...base, family: 'Famille Z' }, html);
    expect(r).toEqual({ ok: false, error: 'Famille inconnue : « Famille Z ».' });
  });

  it('refuse un mode non proposé par la page, en listant les modes offerts', () => {
    const r = buildReglementFamille({ ...base, mode: 'Virement' }, html);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toMatch(/Mode non proposé.*Paiement sécurisé en ligne/);
  });

  it('refuse un champ manquant ou invalide', () => {
    for (const [patch, msg] of [
      [{ family: '' }, /manquant : famille/],
      [{ amount: undefined }, /manquant : montant/],
      [{ mode: undefined }, /manquant : mode/],
      [{ date: '' }, /manquant : date/],
      [{ amount: 0 }, /Montant invalide/],
      [{ date: '2026-02-31' }, /Date invalide/],
    ] as const) {
      const r = buildReglementFamille({ ...base, ...patch }, html);
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toMatch(msg);
    }
  });

  it('refuse une page sans les champs attendus', () => {
    const r = buildReglementFamille(base, '<html><body><form></form></body></html>');
    expect(r.ok).toBe(false);
  });
});

describe('garde : écriture limitée au règlement de famille', () => {
  const write = (control: string, confirmWrite?: boolean, path: string = P) =>
    assertRequestAllowed('POST', path, { kind: 'write', control }, { confirmWrite });

  it('admet la page en lecture et le bouton d’enregistrement avec confirmation', () => {
    expect(assertRequestAllowed('GET', P)).toBe('reglementFamille');
    expect(write(`${C}btnEnregistrerReglement`, true)).toBe('reglementFamille');
  });

  it('refuse toute écriture sans confirmation explicite', () => {
    expect(() => write(`${C}btnEnregistrerReglement`)).toThrow(IntranetForbiddenError);
    expect(() => write(`${C}btnEnregistrerReglement`, false)).toThrow(/confirmation/);
    expect(() => assertRequestAllowed('POST', P, { kind: 'write', control: `${C}btnEnregistrerReglement` })).toThrow(
      /confirmation/,
    );
  });

  it('refuse supprimer / modifier / annuler sur cette page, même confirmé', () => {
    for (const c of ['btnSupprimer', 'btnModifier', 'btnAnnuler', 'btnEnregistrerReglementEtSupprimer']) {
      expect(() => write(`${C}${c}`, true)).toThrow(IntranetForbiddenError);
    }
    // en postback de filtre, le bouton d'enregistrement reste interdit
    expect(() => assertRequestAllowed('POST', P, { kind: 'filter', control: `${C}btnEnregistrerReglement` })).toThrow(
      IntranetForbiddenError,
    );
  });

  it('refuse toute écriture sur les autres pages, même confirmée', () => {
    for (const path of [
      ALLOWED_PAGES.journalStructure,
      ALLOWED_PAGES.extractionPaiements,
      ALLOWED_PAGES.donsLocaux,
      ALLOWED_PAGES.accueil,
    ]) {
      expect(() => write(`${C}btnEnregistrerReglement`, true, path)).toThrow(/lecture seule/);
    }
    expect(() => write(`${C}btnEnregistrerReglement`, true, '/Adhesion/Autre.aspx')).toThrow(IntranetForbiddenError);
  });

  it('le client ne poste jamais une écriture (aucun appel réseau)', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const client = new IntranetClient('c=1');
    const page: IntranetPage = {
      page: 'reglementFamille',
      html,
      form: { action: null, fields: { __VIEWSTATE: 'vs' } },
    };
    await expect(
      client.postFilter(page, { kind: 'filter', button: { name: `${C}btnEnregistrerReglement`, value: 'x' } }),
    ).rejects.toBeInstanceOf(IntranetForbiddenError);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
