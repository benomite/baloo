// #80 — Accueil d'un membre : « Mes demandes » inclut ses dépôts de justifs
// et mène à la page qui les réunit ; la bannière de bienvenue ne promet pas
// de « suivi des paiements et reçus fiscaux » (Baloo ne le fait pas).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactElement } from 'react';

let role = 'membre';

vi.mock('@/lib/context', () => ({
  getCurrentContext: async () => ({
    userId: 'u-moi',
    groupId: 'g1',
    role,
    scopeUniteIds: [],
    email: 'moi@example.org',
    name: 'Camille Test',
  }),
}));
vi.mock('@/lib/onboarding-cookie', () => ({ isWelcomeBannerDismissed: async () => false }));
vi.mock('@/lib/actions/onboarding', () => ({ dismissWelcomeBanner: vi.fn() }));
vi.mock('@/lib/services/dashboard', () => ({ getDashboardData: vi.fn() }));
vi.mock('@/components/dashboard/treasurer-dashboard', () => ({ TreasurerDashboard: () => null }));
vi.mock('@/lib/services/depots', () => ({
  listDepots: async () => [
    {
      id: 'DEP-1',
      titre: 'Tickets métro',
      amount_cents: 1250,
      date_estimee: '2026-11-02',
      statut: 'a_traiter',
      created_at: '2026-11-02T10:00:00Z',
    },
  ],
}));
vi.mock('@/lib/services/remboursements', () => ({ listRemboursements: async () => [] }));
vi.mock('@/lib/services/abandons', () => ({ listAbandons: async () => [] }));

import HomePage from '../page';

async function render(): Promise<string> {
  return renderToStaticMarkup((await HomePage()) as ReactElement);
}

beforeEach(() => {
  role = 'membre';
});

describe('accueil membre', () => {
  it('« Mes demandes » montre aussi les dépôts et mène à /demandes', async () => {
    const html = await render();
    expect(html).toContain('href="/depots/DEP-1"');
    expect(html).toContain('Tickets métro');
    expect(html).toContain('href="/demandes"');
  });

  it('la bannière ne promet ni suivi des paiements ni reçus fiscaux', async () => {
    for (const r of ['membre', 'chef', 'role-inconnu']) {
      role = r;
      const html = await render();
      expect(html).toContain('Bienvenue sur Baloo');
      expect(html).not.toMatch(/reçus fiscaux/i);
      expect(html).not.toMatch(/suivre tes paiements/i);
    }
  });
});
