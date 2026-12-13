// #80 — La liste des remboursements d'un membre ou d'un chef ne parle pas
// le langage admin, et un chef y voit séparément les siennes et celles de
// son unité.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';

let role = 'membre';
let scoped: unknown[] = [];
let mine: unknown[] = [];

vi.mock('@/lib/context', () => ({
  getCurrentContext: async () => ({
    userId: 'u-moi',
    groupId: 'g1',
    role,
    scopeUniteIds: role === 'chef' ? ['U-LJ'] : [],
    email: 'moi@example.org',
    name: 'Moi',
  }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/db', () => ({
  getDb: () => ({ prepare: () => ({ get: async () => ({ n: 0 }) }) }),
}));
vi.mock('@/lib/queries/remboursements', () => ({ listRemboursements: async () => scoped }));
vi.mock('@/lib/services/remboursements', () => ({ listRemboursements: async () => mine }));

import RemboursementsPage from '../page';

const rbt = (id: string, by: string, demandeur: string) => ({
  id,
  demandeur,
  nature: `Nature ${id}`,
  amount_cents: 4200,
  total_cents: 4200,
  date_depense: '2026-11-03',
  status: 'a_traiter',
  justificatif_status: 'oui',
  ecriture_id: null,
  unite_code: 'LJ',
  created_at: '2026-11-03T10:00:00Z',
  submitted_by_user_id: by,
});

async function render(): Promise<string> {
  const el = await RemboursementsPage({ searchParams: Promise.resolve({}) });
  return renderToStaticMarkup(el as ReactElement);
}

beforeEach(() => {
  role = 'membre';
  scoped = [];
  mine = [];
});

describe('/remboursements — membre', () => {
  it('titre « Mes remboursements », état vide sans « pour autrui »', async () => {
    const html = await render();
    expect(html).toContain('Mes remboursements');
    expect(html).not.toContain('autrui');
    expect(html).not.toContain('à traiter');
    expect(html).toContain('Aucune demande de remboursement');
    expect(html).toContain('href="/demandes"');
  });
});

describe('/remboursements — chef', () => {
  it('sépare « Les miens » de « Ceux de mon unité »', async () => {
    role = 'chef';
    mine = [rbt('RBT-MOI', 'u-moi', 'Moi')];
    scoped = [rbt('RBT-MOI', 'u-moi', 'Moi'), rbt('RBT-AUTRE', 'u-autre', 'Bertrand')];
    const html = await render();
    expect(html).toContain('les miens et ceux de mon unité');
    const [miens, unite] = html.split('Ceux de mon unité');
    expect(miens).toContain('Les miens');
    expect(miens).toContain('RBT-MOI');
    expect(miens).not.toContain('RBT-AUTRE');
    expect(unite).toContain('RBT-AUTRE');
    expect(unite).toContain('Bertrand');
    expect(unite).not.toContain('RBT-MOI');
  });
});

describe('/remboursements — trésorier', () => {
  it('garde la vue admin', async () => {
    role = 'tresorier';
    const html = await render();
    expect(html).toContain('Remboursements');
    expect(html).toContain('À rattacher');
    expect(html).not.toContain('Mes remboursements');
  });
});
