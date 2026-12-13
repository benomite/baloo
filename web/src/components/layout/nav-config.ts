import {
  BookOpen, Bot, CalendarRange, Coins, Ellipsis, Files, Gift, HandCoins, Link2, Mail,
  Paperclip, ShieldAlert, SlidersHorizontal, Tent,
  type LucideIcon,
} from 'lucide-react';

export type Role = 'tresorier' | 'RG' | 'chef' | 'membre';
export type GroupKey = 'process' | 'activites' | 'comptabilite' | 'administration';

const ADMIN: Role[] = ['tresorier', 'RG'];
const MEMBERS: Role[] = ['tresorier', 'RG', 'chef', 'membre'];
const CAMPS: Role[] = ['tresorier', 'RG', 'chef'];

export function isAdminRole(role: string): boolean {
  return role === 'tresorier' || role === 'RG';
}

export interface NavItem {
  /** href par défaut (non-admin). */
  href: string;
  /** href admin (ex. Déposer → liste /depots). */
  adminHref?: string;
  /** libellé par défaut. */
  label: string;
  /** libellé admin. */
  adminLabel?: string;
  icon: LucideIcon;
  /** Rôles autorisés. Absent = tous les rôles authentifiés. */
  roles?: Role[];
}

export interface NavGroup {
  key: GroupKey;
  title: string;
  /** Bloc repliable (Administration). */
  collapsible?: boolean;
  /** Replié par défaut. */
  defaultCollapsed?: boolean;
  items: NavItem[];
}

export interface ResolvedNavItem {
  href: string;
  label: string;
  icon: LucideIcon;
}

// Desktop : façade « process » (filtrée par rôle, items role-switched) +
// groupe « Comptabilité » (admins) + bloc « Administration » repliable
// (système). /cloture reste hors nav (accès par lien direct).
// Suite ADR-033 / 034, puis réintroduction du groupe Comptabilité + /inbox.
export const DESKTOP_GROUPS: NavGroup[] = [
  {
    key: 'process',
    title: 'Process',
    items: [
      { href: '/depot', adminHref: '/depots', label: 'Déposer', adminLabel: 'Dépôts', icon: Paperclip, roles: MEMBERS },
      // « Mes demandes » (#80) : dépôts + remboursements + dons au même endroit.
      { href: '/demandes', adminHref: '/remboursements', label: 'Mes demandes', adminLabel: 'Remboursements', icon: HandCoins, roles: MEMBERS },
      { href: '/abandons', label: 'Abandons', icon: Gift, roles: MEMBERS },
    ],
  },
  {
    // Gestion par activité (camps, et plus tard l'année). À part des
    // démarches perso (Process) : c'est de la gestion d'unité, visible chefs.
    key: 'activites',
    title: 'Activités',
    items: [
      { href: '/camps', label: 'Camps', icon: Tent, roles: CAMPS },
      // Année = le réalisé hors camps par unité. Admin-only : c'est une vue
      // transverse au groupe, pas le suivi d'une unité par son chef.
      { href: '/annee', label: 'Année', icon: CalendarRange, roles: ADMIN },
    ],
  },
  {
    key: 'comptabilite',
    title: 'Comptabilité',
    items: [
      { href: '/ecritures', label: 'Écritures', icon: BookOpen, roles: ADMIN },
      { href: '/caisse', label: 'Caisse', icon: Coins, roles: ADMIN },
      { href: '/inbox', label: 'Justificatifs', icon: Files, roles: ADMIN },
    ],
  },
  {
    key: 'administration',
    title: 'Administration',
    collapsible: true,
    defaultCollapsed: true,
    items: [
      { href: '/import', label: 'Configs Comptaweb', icon: Link2, roles: ADMIN },
      { href: '/moi/connexions', label: 'Connexion Claude', icon: Bot, roles: ADMIN },
      { href: '/admin/invitations', label: 'Membres', icon: Mail, roles: ADMIN },
      { href: '/admin/parametres', label: 'Paramètres', icon: SlidersHorizontal, roles: ADMIN },
      { href: '/admin/errors', label: "Journal d'erreurs", icon: ShieldAlert, roles: ADMIN },
    ],
  },
];

/** Résout href + label d'un item selon le rôle (admin / défaut). */
export function resolveNavItem(item: NavItem, role: string): ResolvedNavItem {
  const admin = isAdminRole(role);
  const href = admin && item.adminHref ? item.adminHref : item.href;
  const label = admin && item.adminLabel ? item.adminLabel : item.label;
  return { href, label, icon: item.icon };
}

export interface MobileTab {
  key: 'depot' | 'demandes' | 'abandons' | 'camps' | 'plus';
  href: string;
  /** href admin (ex. Demandes → /remboursements). */
  adminHref?: string;
  label: string;
  icon: LucideIcon;
  roles?: Role[];
}

// Mobile : process en bas + tiroir « Plus » (admins). L'ordre du tableau =
// ordre d'affichage.
export const MOBILE_TABS: MobileTab[] = [
  { key: 'depot', href: '/depot', label: 'Déposer', icon: Paperclip, roles: MEMBERS },
  { key: 'demandes', href: '/demandes', adminHref: '/remboursements', label: 'Demandes', icon: HandCoins, roles: MEMBERS },
  { key: 'abandons', href: '/abandons', label: 'Abandons', icon: Gift, roles: MEMBERS },
  { key: 'camps', href: '/camps', label: 'Camps', icon: Tent, roles: CAMPS },
  { key: 'plus', href: '#plus', label: 'Plus', icon: Ellipsis, roles: ADMIN },
];

function roleAllowed(roles: Role[] | undefined, role: string): boolean {
  return !roles || roles.includes(role as Role);
}

export function visibleItemsForRole(items: NavItem[], role: string): NavItem[] {
  return items.filter((i) => roleAllowed(i.roles, role));
}

/** Onglets mobiles visibles, href résolu selon le rôle (admin / défaut). */
export function visibleTabsForRole(role: string): MobileTab[] {
  const admin = isAdminRole(role);
  return MOBILE_TABS.filter((t) => roleAllowed(t.roles, role)).map((t) =>
    admin && t.adminHref ? { ...t, href: t.adminHref } : t,
  );
}
