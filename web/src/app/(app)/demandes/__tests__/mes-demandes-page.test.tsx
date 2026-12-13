// #80 — « Mes demandes » : tous mes dépôts, remboursements et dons au même
// endroit, avec leur statut. Un chef voit à part ceux de son unité.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';

let role = 'membre';
let scopeUniteIds: string[] = [];
const listRemboursements = vi.fn();

vi.mock('@/lib/context', () => ({
  getCurrentContext: async () => ({
    userId: 'u-moi',
    groupId: 'g1',
    role,
    scopeUniteIds,
    email: 'moi@example.org',
    name: 'Moi',
  }),
}));
vi.mock('next/navigation', () => ({ redirect: vi.fn() }));
vi.mock('@/lib/services/depots', () => ({
  listDepots: async (_ctx: unknown, opts: { submitted_by_user_id?: string }) =>
    opts.submitted_by_user_id === 'u-moi'
      ? [
          {
            id: 'DEP-1',
            titre: 'Tickets métro',
            amount_cents: 1250,
            date_estimee: '2026-11-02',
            statut: 'rattache',
            created_at: '2026-11-02T10:00:00Z',
          },
        ]
      : [],
}));
vi.mock('@/lib/services/remboursements', () => ({
  listRemboursements: (...args: unknown[]) => listRemboursements(...args),
}));
vi.mock('@/lib/services/abandons', () => ({
  listAbandons: async () => [
    {
      id: 'ABF-1',
      nature: 'Essence camp',
      amount_cents: 9000,
      date_depense: '2026-11-01',
      status: 'a_traiter',
      cerfa_emis: 0,
      created_at: '2026-11-01T10:00:00Z',
    },
  ],
}));

import MesDemandesPage from '../page';

const rbt = (id: string, by: string, demandeur: string) => ({
  id,
  demandeur,
  nature: `Nature ${id}`,
  amount_cents: 4200,
  total_cents: 4200,
  date_depense: '2026-11-03',
  status: 'a_traiter',
  created_at: '2026-11-03T10:00:00Z',
  submitted_by_user_id: by,
});

beforeEach(() => {
  role = 'membre';
  scopeUniteIds = [];
  listRemboursements.mockReset();
  listRemboursements.mockImplementation(
    async (ctx: { submittedByUserId?: string; scopeUniteIds?: string[] }) => {
      if (ctx.submittedByUserId === 'u-moi') return [rbt('RBT-MOI', 'u-moi', 'Moi')];
      if (ctx.scopeUniteIds?.length) {
        return [rbt('RBT-MOI', 'u-moi', 'Moi'), rbt('RBT-AUTRE', 'u-autre', 'Bertrand')];
      }
      return [];
    },
  );
});

async function render(): Promise<string> {
  return renderToStaticMarkup((await MesDemandesPage()) as ReactElement);
}

describe('/demandes — membre', () => {
  it('montre ses dépôts, remboursements et dons, chacun avec son statut', async () => {
    const html = await render();
    expect(html).toContain('Mes demandes');
    expect(html).toContain('href="/depots/DEP-1"');
    expect(html).toContain('href="/remboursements/RBT-MOI"');
    expect(html).toContain('href="/abandons/ABF-1"');
    expect(html).toContain('rattaché');
    expect(html).toContain('Rattaché à la dépense par le trésorier');
    expect(html).toContain('En attente de validation par le trésorier');
  });

  it("ne cherche pas les demandes d'une unité", async () => {
    const html = await render();
    expect(html).not.toContain('Celles de mon unité');
    expect(listRemboursements).toHaveBeenCalledTimes(1);
  });
});

describe('/demandes — chef', () => {
  it('sépare les siennes de celles de son unité, en nommant le demandeur', async () => {
    role = 'chef';
    scopeUniteIds = ['U-LJ'];
    const html = await render();
    const [miennes, unite] = html.split('Celles de mon unité');
    expect(miennes).toContain('Les miennes');
    expect(miennes).toContain('href="/remboursements/RBT-MOI"');
    expect(miennes).not.toContain('RBT-AUTRE');
    expect(unite).toContain('href="/remboursements/RBT-AUTRE"');
    expect(unite).toContain('Bertrand');
    expect(unite).not.toContain('RBT-MOI');
  });
});
