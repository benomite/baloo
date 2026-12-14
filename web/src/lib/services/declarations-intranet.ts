// #169 — Propositions de paiements de familles à déclarer à l'Intranet, à
// partir de l'argent que Baloo a reçu et que l'Intranet ne connaît pas encore
// (même rapprochement que #117). N'envoie rien à l'Intranet.
// Les propositions se recalculent à chaque appel ; seules les corrections, les
// écartements et le statut (`proposed` | `discarded` | `declared`, ce dernier
// posé par le ticket suivant) sont gardés, dans `declarations_intranet`.

import { createHash } from 'node:crypto';
import * as cheerio from 'cheerio';
import { getDb } from '../db';
import { ALLOWED_PAGES } from '../intranet/guard';
import { withIntranet, type IntranetClient } from '../intranet/client';
import { buildReglementFamille } from '../intranet/reglement-famille';
import {
  rapprocherPaiementsFamilles,
  type DonneesBaloo,
  type ElementBaloo,
} from '../intranet/rapprochement-paiements';
import type { PaiementFamille } from '../intranet/paiements';
import type { LigneFamille } from '../intranet/reste-a-encaisser';

export const MODES_DECLARATION = ['online', 'cheque', 'ancv', 'especes', 'virement'] as const;
export type ModeDeclaration = (typeof MODES_DECLARATION)[number];
export type StatutDeclaration = 'proposed' | 'discarded' | 'declared';

export interface Declaration {
  /** Élément Baloo d'où elle vient (dépôt ou ligne bancaire). */
  source: ElementBaloo['source'];
  source_id: string;
  /** Rang de la déclaration dans la source : une remise peut couvrir plusieurs familles (0 = la première). */
  part: number;
  statut: StatutDeclaration;
  famille: string | null;
  montant_centimes: number;
  mode: ModeDeclaration;
  date: string;
  /** « Pourquoi Baloo le pense » : montant, famille reconnue dans le libellé, reste dû… */
  raison: string;
  corrigee: boolean;
}

export interface Correction {
  source: string;
  source_id: string;
  part?: number;
  statut: StatutDeclaration;
  famille: string | null;
  montant_centimes: number | null;
  mode: string | null;
  date: string | null;
}

const MODE_PAR_SOURCE: Record<ElementBaloo['source'], ModeDeclaration> = {
  depot_cheques: 'cheque',
  depot_ancv: 'ancv',
  depot_especes: 'especes',
  ligne_bancaire: 'virement',
};
const LIBELLE_SOURCE: Record<ElementBaloo['source'], string> = {
  depot_cheques: 'dépôt de chèques',
  depot_ancv: 'dépôt de chèques-vacances',
  depot_especes: "dépôt d'espèces",
  ligne_bancaire: 'crédit bancaire',
};

const norm = (s: string) =>
  s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const euros = (c: number) => `${(c / 100).toFixed(2).replace('.', ',')} €`;

/** « 2025-2026 » → septembre 2025 – août 2026. */
export function periodeSaison(saison: string): { du: string; au: string } {
  const m = saison.match(/(\d{4})\D+(\d{4})/);
  if (!m || Number(m[2]) !== Number(m[1]) + 1) throw new Error(`Saison illisible : « ${saison} » (attendu « 2025-2026 »).`);
  return { du: `${m[1]}-09-01`, au: `${m[2]}-08-31` };
}

/** Famille dont un nom (≥ 3 lettres, mot entier) figure dans le libellé ; une seule, sinon aucune. */
function familleDansLibelle(libelle: string, familles: LigneFamille[]): LigneFamille | null {
  const l = ` ${norm(libelle)} `;
  const trouvees = familles.filter((f) =>
    norm(f.famille)
      .split(' ')
      .some((w) => w.length >= 3 && l.includes(` ${w} `)),
  );
  return trouvees.length === 1 ? trouvees[0] : null;
}

/** Fonction pure : propositions pour une période. */
export function construireDeclarations(
  paiements: PaiementFamille[],
  baloo: DonneesBaloo,
  du: string,
  au: string,
  restes: LigneFamille[],
  corrections: Correction[],
): { declarations: Declaration[]; ecartees: number } {
  const rapprochement = rapprocherPaiementsFamilles(paiements, baloo, du, au);
  const items = Object.values(rapprochement.par_type).flatMap((r) => r.baloo_non_declare);
  const parSource = new Map<string, Correction[]>();
  for (const c of corrections) {
    const k = `${c.source}|${c.source_id}`;
    parSource.set(k, [...(parSource.get(k) ?? []), c]);
  }
  const out: Declaration[] = [];
  let ecartees = 0;

  for (const it of items) {
    const cs = parSource.get(`${it.source}|${it.id}`) ?? [];
    // Chaque partie (famille + montant) a son propre statut : une partie déclarée
    // ou écartée ne bloque pas les autres. La partie 0 existe toujours.
    const parts = [...new Set([0, ...cs.map((c) => c.part ?? 0)])].sort((a, b) => a - b);
    for (const part of parts) {
      const c = cs.find((x) => (x.part ?? 0) === part);
      if (c && c.statut !== 'proposed') {
        if (c.statut === 'discarded') ecartees++;
        continue;
      }
      if (part > 0 && (!c || !c.famille || c.montant_centimes == null)) continue;
      const raisons = [
        `${LIBELLE_SOURCE[it.source]} de ${euros(it.montant_centimes)} le ${it.date}, sans paiement correspondant dans l'Intranet`,
      ];
      let famille: string | null = null;
      if (it.libelle && part === 0) {
        const f = familleDansLibelle(it.libelle, restes);
        if (f) {
          famille = f.famille;
          raisons.push(`nom de famille « ${f.famille} » reconnu dans le libellé « ${it.libelle} »`);
        }
      }
      const montant = c?.montant_centimes ?? it.montant_centimes;
      const familleFinale = c?.famille ?? famille;
      if (familleFinale) {
        const reste = restes.find((r) => norm(r.famille) === norm(familleFinale));
        if (reste && reste.statut === 'du') {
          raisons.push(
            reste.soldeCents === montant
              ? `la famille doit encore exactement ${euros(reste.soldeCents)}`
              : `la famille doit encore ${euros(reste.soldeCents)}`,
          );
        }
      } else if (it.source !== 'ligne_bancaire') {
        raisons.push('une remise peut couvrir plusieurs familles : famille à préciser');
      }
      if (part > 0) raisons.push(`partie ${part + 1} de la remise`);
      out.push({
        source: it.source,
        source_id: it.id,
        part,
        statut: 'proposed',
        famille: familleFinale,
        montant_centimes: montant,
        mode: (c?.mode as ModeDeclaration | null | undefined) ?? MODE_PAR_SOURCE[it.source],
        date: c?.date ?? it.date,
        raison: raisons.join(' ; '),
        corrigee: !!c && (c.famille != null || c.montant_centimes != null || c.mode != null || c.date != null),
      });
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date) || a.source_id.localeCompare(b.source_id) || a.part - b.part);
  return { declarations: out, ecartees };
}

export async function chargerCorrections(groupId: string): Promise<Correction[]> {
  return getDb()
    .prepare(
      `SELECT source, source_id, part, statut, famille, montant_centimes, mode, date
       FROM declarations_intranet WHERE group_id = ?`,
    )
    .all<Correction>(groupId);
}

export interface Modifs {
  famille?: string;
  montant_centimes?: number;
  mode?: ModeDeclaration;
  date?: string;
}

async function upsert(groupId: string, source: string, sourceId: string, statut: StatutDeclaration, m: Modifs, part = 0) {
  const db = getDb();
  const ex = await db
    .prepare('SELECT statut FROM declarations_intranet WHERE group_id = ? AND source = ? AND source_id = ? AND part = ?')
    .get<{ statut: StatutDeclaration }>(groupId, source, sourceId, part);
  if (ex?.statut === 'declared' && statut !== 'declared') throw new Error("Déjà déclarée à l'Intranet : non modifiable.");
  if (!ex) {
    if (part > 0 && statut === 'proposed' && (!m.famille || m.montant_centimes == null)) {
      throw new Error('Une partie supplémentaire demande une famille et un montant.');
    }
    await db
      .prepare(
        `INSERT INTO declarations_intranet (group_id, source, source_id, part, statut, famille, montant_centimes, mode, date)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(groupId, source, sourceId, part, statut, m.famille ?? null, m.montant_centimes ?? null, m.mode ?? null, m.date ?? null);
    return;
  }
  // Corriger une proposition écartée la remet en jeu ; écarter garde les corrections.
  await db
    .prepare(
      `UPDATE declarations_intranet SET statut = ?, famille = COALESCE(?, famille),
         montant_centimes = COALESCE(?, montant_centimes), mode = COALESCE(?, mode), date = COALESCE(?, date),
         updated_at = strftime('%Y-%m-%dT%H:%M:%SZ', 'now')
       WHERE group_id = ? AND source = ? AND source_id = ? AND part = ?`,
    )
    .run(statut, m.famille ?? null, m.montant_centimes ?? null, m.mode ?? null, m.date ?? null, groupId, source, sourceId, part);
}

export const corrigerDeclaration = (g: string, source: string, id: string, m: Modifs, part = 0) =>
  upsert(g, source, id, 'proposed', m, part);
export const ecarterDeclaration = (g: string, source: string, id: string, part = 0) =>
  upsert(g, source, id, 'discarded', {}, part);
/** Passe une proposition à `declared` (après envoi réussi, #171). */
export const marquerDeclaree = (g: string, source: string, id: string, part = 0) =>
  upsert(g, source, id, 'declared', {}, part);

// #171 — Déclaration d'un règlement de famille, sur confirmation explicite.

/** Valeur de la liste « mode » de la page pour chaque mode de proposition. */
const MODE_PAGE: Record<ModeDeclaration, string> = {
  online: 'ENLIGNE',
  cheque: 'AUTRE',
  ancv: 'AUTRE',
  especes: 'AUTRE',
  virement: 'AUTRE',
};

/** Lit la page rendue après l'envoi : succès explicite, message d'erreur, ou réponse inattendue. */
export function lireResultatReglement(html: string): { ok: true } | { ok: false; error: string } {
  const $ = cheerio.load(html);
  const erreur = $('[id*="lblErreur"], [id*="lblError"], [id*="ValidationSummary"], .alert-danger, .erreur, .error, .field-validation-error')
    .map((_, el) => $(el).text().replace(/\s+/g, ' ').trim())
    .get()
    .filter(Boolean)
    .join(' ; ');
  if (erreur) return { ok: false, error: `Refusé par l'Intranet : ${erreur}` };
  if ($('[id*="lblSucces"], [id*="lblSuccess"], [id*="lblConfirmation"], .alert-success, .succes').text().trim()) {
    return { ok: true };
  }
  return {
    ok: false,
    error:
      "Réponse inattendue de l'Intranet (ni confirmation ni erreur) : rien n'est marqué déclaré dans Baloo. Vérifier avec `intranet_paiements_familles` avant de réessayer.",
  };
}

export interface DeclarerEntree {
  groupId: string;
  source: string;
  sourceId: string;
  /** Rang de la déclaration dans la source (0 par défaut). */
  part?: number;
  /** Sans `true`, rien n'est envoyé : dry run seulement. */
  confirmer: boolean;
  /** Jeton rendu par le dry run : sans lui, ou s'il ne correspond plus, rien n'est envoyé. */
  jeton?: string;
}

export interface DeclarerDeps {
  /** Retrouve la proposition courante (recalculée) ; null si elle n'existe plus. */
  trouverProposition: () => Promise<Declaration | null>;
  avec?: <T>(fn: (c: Pick<IntranetClient, 'getPage' | 'submitWrite'>) => Promise<T>) => Promise<T>;
}

export interface DeclarerResultat {
  declaree: boolean;
  /** Empreinte de ce qui sera saisi : à renvoyer avec `confirmer: true`. */
  jeton?: string;
  dry_run: { lignes: { label: string; valeur: string }[]; lisible: string };
  message: string;
}

export async function declarerPaiement(entree: DeclarerEntree, deps: DeclarerDeps): Promise<DeclarerResultat> {
  const { groupId, source, sourceId, confirmer, jeton } = entree;
  const part = entree.part ?? 0;
  const ex = await getDb()
    .prepare('SELECT statut FROM declarations_intranet WHERE group_id = ? AND source = ? AND source_id = ? AND part = ?')
    .get<{ statut: StatutDeclaration }>(groupId, source, sourceId, part);
  if (ex?.statut === 'declared') {
    throw new Error("Déjà déclarée à l'Intranet : refus de la déclarer une seconde fois.");
  }
  const p = await deps.trouverProposition();
  if (!p) throw new Error("Proposition introuvable (écartée, déjà rapprochée dans l'Intranet, ou source inconnue).");
  if (!p.famille) throw new Error('Famille manquante : la préciser avec `intranet_corriger_declaration` avant de déclarer.');
  const famille = p.famille;

  const avec = deps.avec ?? withIntranet;
  return avec(async (client): Promise<DeclarerResultat> => {
    const page = await client.getPage(ALLOWED_PAGES.reglementFamille);
    const r = buildReglementFamille(
      { family: famille, amount: p.montant_centimes / 100, mode: MODE_PAGE[p.mode], date: p.date },
      page.html,
    );
    if (!r.ok) throw new Error(r.error);
    const dry_run = { lignes: r.dryRun.lines.map((l) => ({ label: l.label, valeur: l.display })), lisible: r.dryRun.readable };
    const jetonAttendu = empreinteReglement({ groupId, source, sourceId, part }, r.dryRun.lines, r.dryRun.button);
    if (!confirmer) {
      return {
        declaree: false,
        jeton: jetonAttendu,
        dry_run,
        message: "Dry run : rien envoyé. Rappeler avec confirmer: true et ce `jeton` pour déclarer exactement ceci dans l'Intranet.",
      };
    }
    if (!jeton) {
      throw new Error("Jeton de confirmation manquant : faire d'abord le dry run (sans confirmer) et renvoyer son `jeton`.");
    }
    if (jeton !== jetonAttendu) {
      throw new Error("La proposition a changé depuis le dry run (jeton différent) : rien n'est envoyé. Refaire le dry run.");
    }
    const values: Record<string, string> = {};
    for (const l of r.dryRun.lines) values[l.field] = l.value;
    const apres = await client.submitWrite(page, { values, button: r.dryRun.button }, true);
    const res = lireResultatReglement(apres.html);
    if (!res.ok) throw new Error(res.error);
    await marquerDeclaree(groupId, source, sourceId, part);
    return { declaree: true, dry_run, message: "Déclarée dans l'Intranet. Relire `intranet_paiements_familles` pour la voir." };
  });
}

/** Empreinte de ce qui sera saisi (cible + champs + bouton) : le jeton de confirmation. */
function empreinteReglement(
  cible: { groupId: string; source: string; sourceId: string; part: number },
  lines: { field: string; value: string }[],
  button: unknown,
): string {
  const contenu = JSON.stringify({ cible, lines: lines.map((l) => [l.field, l.value]), button });
  return createHash('sha256').update(contenu).digest('hex').slice(0, 32);
}
