// #116 — Rapprochement des prélèvements du national (Intranet) avec les lignes
// bancaires du groupe. Fonction pure : aucune lecture, aucune écriture.

import type { PrelevementNational } from './journal-structure';

/** Ligne bancaire, montant signé en centimes : positif = débit, négatif = crédit. */
export interface LigneBancaire {
  id: string;
  /** YYYY-MM-DD */
  date: string;
  libelle: string;
  montantCentimes: number;
}

export interface PaireRapprochee {
  banque: LigneBancaire;
  intranet: PrelevementNational;
  ecartJours: number;
}

export interface RapprochementPrelevements {
  rapprochees: PaireRapprochee[];
  banqueSansIntranet: LigneBancaire[];
  intranetSansBanque: PrelevementNational[];
}

export const TOLERANCE_JOURS = 4;

const jours = (d: string) => Math.round(Date.parse(`${d}T00:00:00Z`) / 86_400_000);

const mots = (s: string) =>
  new Set(
    s
      .normalize('NFD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3),
  );

function scoreLibelle(a: string, b: string): number {
  const wb = mots(b);
  let n = 0;
  for (const w of mots(a)) if (wb.has(w)) n++;
  return n;
}

/**
 * Même montant signé (une annulation, crédit, ne se rapproche qu'avec un
 * crédit), puis date la plus proche dans la tolérance, puis libellé en cas
 * d'égalité. Une ligne bancaire n'est jamais utilisée deux fois.
 */
export function rapprocherPrelevements(
  banque: LigneBancaire[],
  intranet: PrelevementNational[],
  toleranceJours = TOLERANCE_JOURS,
): RapprochementPrelevements {
  const candidats: { b: number; i: number; ecart: number; score: number }[] = [];
  banque.forEach((l, b) =>
    intranet.forEach((p, i) => {
      if (l.montantCentimes !== p.montantCentimes) return;
      const ecart = Math.abs(jours(l.date) - jours(p.date));
      if (ecart > toleranceJours) return;
      candidats.push({ b, i, ecart, score: scoreLibelle(l.libelle, p.libelle) });
    }),
  );
  candidats.sort((x, y) => x.ecart - y.ecart || y.score - x.score || x.i - y.i || x.b - y.b);

  const bPris = new Set<number>();
  const iPris = new Set<number>();
  const rapprochees: PaireRapprochee[] = [];
  for (const c of candidats) {
    if (bPris.has(c.b) || iPris.has(c.i)) continue;
    bPris.add(c.b);
    iPris.add(c.i);
    rapprochees.push({ banque: banque[c.b], intranet: intranet[c.i], ecartJours: c.ecart });
  }
  rapprochees.sort((x, y) => x.intranet.date.localeCompare(y.intranet.date));
  return {
    rapprochees,
    banqueSansIntranet: banque.filter((_, b) => !bPris.has(b)),
    intranetSansBanque: intranet.filter((_, i) => !iPris.has(i)),
  };
}
