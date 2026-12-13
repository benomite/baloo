// #80 — Le membre qui dépose un justif ne saisit que ce qu'il sait (pièces,
// titre, montant, date, à quoi ça a servi). L'imputation comptable
// (catégorie, carte, activité, unité) reste au trésorier.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';

let role = 'membre';
let scopeUniteIds: string[] = [];

vi.mock('@/lib/context', () => ({
  getCurrentContext: async () => ({
    userId: 'u1',
    groupId: 'g1',
    role,
    scopeUniteIds,
    email: 'u1@example.org',
    name: 'U1',
  }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/actions/depots', () => ({ createDepot: vi.fn() }));
vi.mock('@/lib/queries/reference', () => ({
  listUnites: async () => [{ id: 'U-LJ', code: 'LJ', name: 'Louveteaux' }],
  listCategories: async () => [{ id: 'CAT-1', name: 'Transport', type: 'depense' }],
  listCartes: async () => [{ id: 'CB-1', type: 'cb', porteur: 'Trésorier' }],
  getTopCategoryIds: async () => [],
  listSelectableActivites: async () => [{ id: 'ACT-1', name: 'Camp été' }],
}));
vi.mock('@/lib/selectable', () => ({
  keepSelectable: <T,>(items: T[]) => items,
  isUnmapped: () => false,
}));
vi.mock('@/components/shared/justif-multi-capture', () => ({
  JustifMultiCapture: ({ name }: { name: string }) => <input type="file" name={name} />,
}));
vi.mock('@/components/shared/category-picker', () => ({
  CategoryPicker: ({ name }: { name: string }) => <select name={name} />,
}));

import DepotPage from '../page';

async function render(search: Record<string, string> = {}): Promise<string> {
  const el = await DepotPage({ searchParams: Promise.resolve(search) });
  return renderToStaticMarkup(el as ReactElement);
}

beforeEach(() => {
  role = 'membre';
  scopeUniteIds = [];
});

describe('/depot — formulaire du membre', () => {
  it('demande seulement fichiers, titre, montant, date et à quoi ça a servi', async () => {
    const html = await render();
    for (const name of ['file', 'titre', 'amount', 'date_estimee', 'description']) {
      expect(html).toContain(`name="${name}"`);
    }
    expect(html).toContain('À quoi ça a servi ?');
  });

  it('ne demande ni catégorie, ni carte, ni activité, ni unité', async () => {
    const html = await render();
    expect(html).not.toContain('name="category_id"');
    expect(html).not.toContain('name="carte_id"');
    expect(html).not.toMatch(/<select[^>]*name="activite_id"/);
    expect(html).not.toMatch(/<select[^>]*name="unite_id"/);
    expect(html).not.toContain('Informations comptables');
  });

  it('garde en champ caché l’unité et l’activité connues par le lien du camp', async () => {
    const html = await render({ unite: 'U-LJ', activite: 'ACT-1' });
    expect(html).toContain('<input type="hidden" name="unite_id" value="U-LJ"/>');
    expect(html).toContain('<input type="hidden" name="activite_id" value="ACT-1"/>');
  });

  it('garde en champ caché l’unique unité d’un chef', async () => {
    role = 'chef';
    scopeUniteIds = ['U-LJ'];
    const html = await render();
    expect(html).toContain('<input type="hidden" name="unite_id" value="U-LJ"/>');
  });

  it('mène à « Mes demandes » pour retrouver les dépôts envoyés', async () => {
    const html = await render();
    expect(html).toContain('href="/demandes"');
  });
});

describe('/depot — le trésorier garde l’imputation comptable', () => {
  it('affiche catégorie, unité, activité et carte', async () => {
    role = 'tresorier';
    const html = await render();
    expect(html).toContain('Informations comptables');
    expect(html).toContain('name="category_id"');
    expect(html).toMatch(/<select[^>]*name="unite_id"/);
    expect(html).toMatch(/<select[^>]*name="activite_id"/);
    expect(html).toContain('name="carte_id"');
  });
});
