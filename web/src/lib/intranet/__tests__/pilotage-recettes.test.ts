import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { filtrerSaison, parseRecettes } from '../pilotage-recettes';
import { ALLOWED_PAGES, IntranetForbiddenError, assertRequestAllowed } from '../guard';
import { parseAspNetForm } from '../aspnet-form';
import type { IntranetPage } from '../client';

const lire = (f: string) => readFileSync(join(__dirname, 'fixtures', f), 'utf8');
const ca = lire('chiffre-affaire-adhesions.html');
const dons = lire('dons-locaux.html');
const page = (): IntranetPage => ({ page: 'accueil', html: ca, form: parseAspNetForm(ca) });

describe('parseRecettes', () => {
  it('donne le total de la page et le détail par ligne en centimes', () => {
    expect(parseRecettes(ca)).toEqual({
      totalCents: 425050,
      lignes: [
        { libelle: 'Jeunes', montantCents: 320000 },
        { libelle: 'Adultes', montantCents: 105050 },
      ],
    });
  });
  it('somme les lignes sans ligne total ; ne garde que libellé et montant', () => {
    const r = parseRecettes(dons);
    expect(r.totalCents).toBe(45000);
    expect(r.lignes).toEqual([
      { libelle: 'Dons de familles', montantCents: 15000 },
      { libelle: "Dons d'entreprises", montantCents: 30000 },
    ]);
    expect(Object.keys(r.lignes[0]).sort()).toEqual(['libelle', 'montantCents']);
  });
  it('échoue clairement sans tableau', () => {
    expect(() => parseRecettes('<html></html>')).toThrow(/introuvable/);
  });
});

describe('filtrerSaison', () => {
  it('choisit la saison et clique Afficher', async () => {
    const postFilter = vi.fn(async (p: IntranetPage, _spec: unknown) => p);
    await filtrerSaison({ postFilter } as never, page(), '2025-2026');
    expect(postFilter.mock.calls[0][1]).toMatchObject({
      kind: 'search',
      values: { 'ctl00$ddlSaison': '2025-2026' },
      button: { name: 'ctl00$btnAfficher' },
    });
  });
  it('refuse une saison absente', async () => {
    await expect(filtrerSaison({} as never, page(), '1999-2000')).rejects.toThrow(/absente/);
  });
});

describe('garde', () => {
  it('admet les deux pages en lecture, filtre et export, refuse l’écriture', () => {
    for (const p of [ALLOWED_PAGES.chiffreAffaireAdhesions, ALLOWED_PAGES.donsLocaux]) {
      expect(() => assertRequestAllowed('GET', p)).not.toThrow();
      expect(() => assertRequestAllowed('POST', p, { kind: 'search', control: 'ctl00$btnAfficher' })).not.toThrow();
      expect(() => assertRequestAllowed('POST', p, { kind: 'export', control: 'ctl00$btnExportExcel' })).not.toThrow();
      expect(() => assertRequestAllowed('POST', p, { kind: 'filter', control: 'ctl00$btnSupprimer' })).toThrow(
        IntranetForbiddenError,
      );
    }
  });
});
