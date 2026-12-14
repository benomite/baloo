import { describe, it, expect } from 'vitest';
import { parseSoldeRapprochementHtml } from '../solde-compte-scrape';
import { ComptawebSessionExpiredError } from '../http';

// Page de rapprochement bancaire d'exemple : même structure que celle lue par
// parseRapprochementHtml (form#form_rapprochement, select comptebancaire),
// avec le bandeau de solde au-dessus des deux tables.
function page(bandeau: string, action = '/rapprochementbancaire/update/791'): string {
  return `<!doctype html><html><body>
  <div class="soldes">${bandeau}</div>
  <form id="form_rapprochement" action="${action}" method="post">
    <select name="comptebancaire">
      <option value="791" selected>Compte courant Groupe</option>
      <option value="792">Livret A</option>
    </select>
    <table><tr><td><table><thead><tr><th>Date écriture</th></tr></thead><tbody></tbody></table></td></tr></table>
  </form></body></html>`;
}

describe('#153 parseSoldeRapprochementHtml', () => {
  it('lit le solde comptable, le compte affiché et les comptes proposés', () => {
    const r = parseSoldeRapprochementHtml(page('<span>Solde comptable : 4 321,05 €</span>'));
    expect(r.idCompte).toBe(791);
    expect(r.libelleCompte).toBe('Compte courant Groupe');
    expect(r.comptesProposes).toEqual([
      { id: 791, libelle: 'Compte courant Groupe' },
      { id: 792, libelle: 'Livret A' },
    ]);
    expect(r.soldeCentimes).toBe(432105);
    expect(r.nature).toBe('comptable');
    expect(r.dateSolde).toBeNull();
  });

  it('lit un solde négatif et la date annoncée', () => {
    const r = parseSoldeRapprochementHtml(
      page('<p>Solde comptable au 30/11/2026 : -12,50 €</p>'),
    );
    expect(r.soldeCentimes).toBe(-1250);
    expect(r.dateSolde).toBe('2026-11-30');
  });

  it('se rabat sur le solde du relevé bancaire (espaces insécables, milliers)', () => {
    const r = parseSoldeRapprochementHtml(
      page('<p>Solde du relevé bancaire au 01/12/2026 :&nbsp;1&nbsp;234,50&nbsp;€</p>'),
    );
    expect(r.soldeCentimes).toBe(123450);
    expect(r.nature).toBe('bancaire');
    expect(r.dateSolde).toBe('2026-12-01');
  });

  it("ne renvoie aucun solde (null, pas 0) si la page n'en affiche pas", () => {
    const r = parseSoldeRapprochementHtml(page('<p>Rien à voir</p>'));
    expect(r.soldeCentimes).toBeNull();
    expect(r.nature).toBeNull();
  });

  it('une page de login servie en 200 lève la session expirée', () => {
    expect(() =>
      parseSoldeRapprochementHtml(
        '<html><h1 id="kc-page-title">Connexion</h1><input name="password"></html>',
      ),
    ).toThrow(ComptawebSessionExpiredError);
  });

  it('une page sans formulaire de rapprochement est une erreur claire', () => {
    expect(() => parseSoldeRapprochementHtml('<html><body>autre page</body></html>')).toThrow(
      /form_rapprochement/,
    );
  });
});
