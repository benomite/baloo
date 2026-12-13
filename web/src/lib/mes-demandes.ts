// « Mes demandes » (#80) : dépôts de justificatifs, remboursements et dons
// au groupe d'une personne, réunis en une seule liste avec leur statut.
// Module pur (pas d'I/O) — testable sans BDD ni session.

import {
  describeAbandonStatus,
  describeDepotStatus,
  describeRembsStatus,
  type StatusDescription,
} from './status-descriptions';

export type DemandeKind = 'depot' | 'rembs' | 'abandon';

export interface DemandeItem {
  kind: DemandeKind;
  id: string;
  href: string;
  title: string;
  /** null : dépôt sans montant saisi. */
  amountCents: number | null;
  date: string;
  createdAt: string;
  status: string;
  description: StatusDescription;
  /** Qui a fait la demande (affiché pour les demandes de l'unité). */
  demandeur?: string;
}

export interface DepotLike {
  id: string;
  titre: string;
  amount_cents: number | null;
  date_estimee: string | null;
  statut: string;
  created_at: string;
}

export interface RembsLike {
  id: string;
  demandeur: string;
  nature: string | null;
  amount_cents: number;
  total_cents: number;
  date_depense: string | null;
  status: string;
  created_at: string;
  submitted_by_user_id: string | null;
}

export interface AbandonLike {
  id: string;
  nature: string;
  amount_cents: number;
  date_depense: string;
  status: string;
  cerfa_emis: number;
  created_at: string;
}

export function depotToDemande(d: DepotLike): DemandeItem {
  return {
    kind: 'depot',
    id: d.id,
    href: `/depots/${d.id}`,
    title: d.titre,
    amountCents: d.amount_cents,
    date: d.date_estimee ?? d.created_at.slice(0, 10),
    createdAt: d.created_at,
    status: d.statut,
    description: describeDepotStatus(d.statut),
  };
}

export function rembsToDemande(r: RembsLike): DemandeItem {
  return {
    kind: 'rembs',
    id: r.id,
    href: `/remboursements/${r.id}`,
    title: r.nature ?? '(sans nature)',
    amountCents: r.total_cents || r.amount_cents,
    date: r.date_depense ?? r.created_at.slice(0, 10),
    createdAt: r.created_at,
    status: r.status,
    description: describeRembsStatus(r.status),
    demandeur: r.demandeur,
  };
}

export function abandonToDemande(a: AbandonLike): DemandeItem {
  return {
    kind: 'abandon',
    id: a.id,
    href: `/abandons/${a.id}`,
    title: a.nature,
    amountCents: a.amount_cents,
    date: a.date_depense,
    createdAt: a.created_at,
    status: a.status,
    description: describeAbandonStatus(a.status, a.cerfa_emis === 1),
  };
}

/** Réunit les trois sortes de demandes, la plus récente d'abord. */
export function buildDemandes({
  depots = [],
  rembs = [],
  abandons = [],
}: {
  depots?: DepotLike[];
  rembs?: RembsLike[];
  abandons?: AbandonLike[];
}): DemandeItem[] {
  return [
    ...depots.map(depotToDemande),
    ...rembs.map(rembsToDemande),
    ...abandons.map(abandonToDemande),
  ].sort((x, y) => y.createdAt.localeCompare(x.createdAt));
}

/**
 * Sépare les remboursements visibles par un chef (scope de son unité) entre
 * les siens et ceux des autres personnes de son unité.
 */
export function splitMineAndUnit<T extends { submitted_by_user_id: string | null }>(
  items: T[],
  userId: string,
): { mine: T[]; unit: T[] } {
  const mine: T[] = [];
  const unit: T[] = [];
  for (const item of items) {
    if (item.submitted_by_user_id === userId) mine.push(item);
    else unit.push(item);
  }
  return { mine, unit };
}
