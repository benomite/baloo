import { describe, it, expect } from 'vitest';
import {
  DESKTOP_GROUPS,
  resolveNavItem,
  visibleItemsForRole,
  visibleTabsForRole,
  type NavGroup,
} from './nav-config';

function group(key: 'process' | 'activites' | 'comptabilite' | 'administration'): NavGroup {
  const g = DESKTOP_GROUPS.find((x) => x.key === key);
  if (!g) throw new Error(`groupe ${key} absent`);
  return g;
}

describe('nav-config — structure des groupes', () => {
  it('expose quatre groupes : process, activites, comptabilite, administration', () => {
    expect(DESKTOP_GROUPS.map((g) => g.key)).toEqual(['process', 'activites', 'comptabilite', 'administration']);
  });

  it('le groupe activités contient Camps et Année', () => {
    expect(group('activites').items.map((i) => i.href)).toEqual(['/camps', '/annee']);
  });

  it('le groupe comptabilité contient Écritures, Caisse, Rapprochement', () => {
    expect(group('comptabilite').items.map((i) => i.href)).toEqual(['/ecritures', '/caisse', '/inbox']);
  });

  it('le bloc administration est repliable et replié par défaut', () => {
    const admin = group('administration');
    expect(admin.collapsible).toBe(true);
    expect(admin.defaultCollapsed).toBe(true);
  });
});

describe('nav-config — desktop, filtrage par rôle', () => {
  it('le trésorier voit process (sans Camps) + activités + comptabilité + administration', () => {
    const process = visibleItemsForRole(group('process').items, 'tresorier').map((i) => i.href);
    expect(process).toEqual(['/depot', '/demandes', '/abandons']);
    const activites = visibleItemsForRole(group('activites').items, 'tresorier').map((i) => i.href);
    expect(activites).toEqual(['/camps', '/annee']);
    const compta = visibleItemsForRole(group('comptabilite').items, 'tresorier').map((i) => i.href);
    expect(compta).toEqual(['/ecritures', '/caisse', '/inbox']);
    const admin = visibleItemsForRole(group('administration').items, 'tresorier').map((i) => i.href);
    expect(admin).toContain('/import');
  });

  it('le chef voit Camps (activités) mais aucun item de comptabilité ni d’administration', () => {
    expect(visibleItemsForRole(group('activites').items, 'chef').map((i) => i.href)).toEqual(['/camps']);
    expect(visibleItemsForRole(group('comptabilite').items, 'chef')).toHaveLength(0);
    expect(visibleItemsForRole(group('administration').items, 'chef')).toHaveLength(0);
  });

  it('le membre voit Déposer/Demandes/Abandons mais PAS Camps (ni activités)', () => {
    const process = visibleItemsForRole(group('process').items, 'membre').map((i) => i.href);
    expect(process).toEqual(['/depot', '/demandes', '/abandons']);
    expect(visibleItemsForRole(group('activites').items, 'membre')).toHaveLength(0);
    expect(visibleItemsForRole(group('comptabilite').items, 'membre')).toHaveLength(0);
    expect(visibleItemsForRole(group('administration').items, 'membre')).toHaveLength(0);
  });
});

describe('nav-config — resolveNavItem (role-switch)', () => {
  const depot = group('process').items.find((i) => i.href === '/depot')!;
  const rembs = group('process').items.find((i) => i.href === '/demandes')!;

  it('Déposer pointe vers /depots avec le libellé "Dépôts" pour un admin', () => {
    expect(resolveNavItem(depot, 'tresorier')).toMatchObject({ href: '/depots', label: 'Dépôts' });
  });

  it('Déposer pointe vers /depot avec le libellé "Déposer" pour un membre', () => {
    expect(resolveNavItem(depot, 'membre')).toMatchObject({ href: '/depot', label: 'Déposer' });
  });

  it('Remboursements : "Remboursements" pour admin, "Mes demandes" pour membre', () => {
    expect(resolveNavItem(rembs, 'RG').label).toBe('Remboursements');
    expect(resolveNavItem(rembs, 'membre').label).toBe('Mes demandes');
  });

  it('« Mes demandes » (dépôts + rembs + dons) mène à /demandes pour membre et chef, /remboursements pour admin', () => {
    expect(resolveNavItem(rembs, 'membre').href).toBe('/demandes');
    expect(resolveNavItem(rembs, 'chef').href).toBe('/demandes');
    expect(resolveNavItem(rembs, 'tresorier').href).toBe('/remboursements');
  });
});

describe('nav-config — mobile', () => {
  it('le trésorier voit Déposer / Demandes / Abandons / Camps / Plus', () => {
    expect(visibleTabsForRole('tresorier').map((t) => t.key)).toEqual([
      'depot', 'demandes', 'abandons', 'camps', 'plus',
    ]);
  });

  it('le chef voit Camps en mobile, sans Plus', () => {
    expect(visibleTabsForRole('chef').map((t) => t.key)).toEqual(['depot', 'demandes', 'abandons', 'camps']);
  });

  it('le membre voit Déposer / Demandes / Abandons, sans Camps ni Plus', () => {
    expect(visibleTabsForRole('membre').map((t) => t.key)).toEqual(['depot', 'demandes', 'abandons']);
  });

  it('l’onglet Demandes mène à /demandes (membre, chef) et à /remboursements (admin)', () => {
    const demandes = (role: string) => visibleTabsForRole(role).find((t) => t.key === 'demandes')!.href;
    expect(demandes('membre')).toBe('/demandes');
    expect(demandes('chef')).toBe('/demandes');
    expect(demandes('RG')).toBe('/remboursements');
  });
});
