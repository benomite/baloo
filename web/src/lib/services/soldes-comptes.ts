import { getDb } from '../db';
import {
  withAutoReLogin,
  fetchSoldeRapprochement,
  fetchCaisseGestion,
  type SoldeCompteComptaweb,
} from '../comptaweb';
import { formatAmount } from '../format';
import { listComptesBancaires, type CompteBancaire, type ComptesContext } from './comptes';

// Soldes des comptes (#153) : le solde calculé par Baloo à côté du solde lu
// dans Comptaweb. LECTURE SEULE des deux côtés.

export const METHODE_CALCUL_BALOO =
  "Solde Baloo = solde d'ouverture du compte (solde_ouverture_cents, valable au solde_ouverture_date) " +
  "+ somme des mouvements du compte datés de la date d'ouverture (incluse) à la date demandée (incluse). " +
  'Caisse : mouvements de caisse non archivés (entrée +, sortie −). ' +
  "Compte bancaire : écritures hors fusionnées / supprimées dans Comptaweb / agrégats remplacés / mode « Espèces » (lignes de caisse) " +
  '(recette +, dépense −, dépôt d\'espèces +, retrait d\'espèces −). ' +
  "Les écritures ne sont pas rattachées à un compte précis : elles ne sont comptées que pour l'unique " +
  "compte courant actif du groupe ; pour tout autre compte bancaire ou livret, Baloo ne calcule pas de solde. " +
  "Sans solde d'ouverture, Baloo ne calcule rien pour le compte.";

export interface SoldeBaloo {
  solde_centimes: number | null;
  solde: string | null;
  /** Date (AAAA-MM-JJ) jusqu'à laquelle le solde est calculé. */
  a_la_date: string;
  /** Horodatage du calcul. */
  calcule_le: string;
  /** Pourquoi il n'y a pas de solde (sinon null). */
  erreur: string | null;
}

export interface SoldeComptawebCompte {
  solde_centimes: number | null;
  solde: string | null;
  /** Horodatage de la lecture en direct dans Comptaweb. */
  lu_le: string;
  /** Nature du solde lu : « comptable » / « bancaire » (compte), « caisse ». */
  nature: string | null;
  /** Date annoncée par la page à côté du solde, si elle en donne une. */
  date_solde: string | null;
  erreur: string | null;
}

export interface SoldeCompte {
  compte_id: string;
  code: string;
  nom: string;
  type_compte: string | null;
  comptaweb_id: number | null;
  baloo: SoldeBaloo;
  comptaweb: SoldeComptawebCompte;
  ecart_centimes: number | null;
  /** Baloo − Comptaweb ; null si l'un des deux manque (ou date ≠ aujourd'hui). */
  ecart: string | null;
  ecart_note: string | null;
}

export interface SoldesComptesResult {
  date: string;
  methode_calcul_baloo: string;
  comptes: SoldeCompte[];
}

const ECRITURES_EXCLUES = ['fusionne', 'supprimee_cw', 'agrege_remplace'];

async function sommeMouvements(
  compte: CompteBancaire,
  groupId: string,
  du: string,
  au: string,
): Promise<number> {
  const db = getDb();
  if (compte.type_compte === 'caisse') {
    const row = await db
      .prepare(
        `SELECT COALESCE(SUM(amount_cents), 0) AS total FROM mouvements_caisse
         WHERE group_id = ? AND archived_at IS NULL AND date_mouvement >= ? AND date_mouvement <= ?`,
      )
      .get<{ total: number }>(groupId, du, au);
    return row?.total ?? 0;
  }
  const placeholders = ECRITURES_EXCLUES.map(() => '?').join(', ');
  // Les écritures en mode « Espèces » sont des lignes de caisse (déjà comptées
  // via mouvements_caisse) : hors du compte bancaire, comme caisse-comptaweb.ts.
  const modes = await db.prepare('SELECT id, name FROM modes_paiement').all<{ id: string; name: string }>();
  const especesIds = modes
    .filter((m) => m.name.normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase() === 'especes')
    .map((m) => m.id);
  const horsEspeces = especesIds.length
    ? `AND (mode_paiement_id IS NULL OR mode_paiement_id NOT IN (${especesIds.map(() => '?').join(', ')}))`
    : '';
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(CASE
          WHEN type = 'recette' THEN amount_cents
          WHEN type = 'depense' THEN -amount_cents
          WHEN type = 'transfert_interne' AND mode_transfert = 'depot_especes' THEN amount_cents
          WHEN type = 'transfert_interne' AND mode_transfert = 'retrait_especes' THEN -amount_cents
          ELSE 0 END), 0) AS total
       FROM ecritures
       WHERE group_id = ? AND status NOT IN (${placeholders}) AND date_ecriture >= ? AND date_ecriture <= ? ${horsEspeces}`,
    )
    .get<{ total: number }>(groupId, ...ECRITURES_EXCLUES, du, au, ...especesIds);
  return row?.total ?? 0;
}

export async function calculerSoldeBaloo(
  compte: CompteBancaire,
  tousActifs: CompteBancaire[],
  groupId: string,
  date: string,
  maintenant: string,
): Promise<SoldeBaloo> {
  const base = { a_la_date: date, calcule_le: maintenant };
  const sans = (erreur: string): SoldeBaloo => ({ ...base, solde_centimes: null, solde: null, erreur });

  if (compte.solde_ouverture_cents == null || !compte.solde_ouverture_date) {
    return sans(
      "Pas de solde d'ouverture pour ce compte : Baloo ne calcule pas de solde. " +
        "Renseigner solde_ouverture et solde_ouverture_date via update_compte_bancaire.",
    );
  }
  if (compte.type_compte !== 'caisse') {
    const courants = tousActifs.filter((c) => c.type_compte === 'courant');
    if (compte.type_compte !== 'courant' || courants.length !== 1) {
      return sans(
        "Les écritures de Baloo ne sont pas rattachées à ce compte (elles ne le sont qu'à l'unique compte courant actif) : " +
          'solde non calculé.',
      );
    }
  }
  if (date < compte.solde_ouverture_date) {
    return sans(`La date demandée (${date}) précède le solde d'ouverture (${compte.solde_ouverture_date}).`);
  }
  const mouvements = await sommeMouvements(compte, groupId, compte.solde_ouverture_date, date);
  const total = compte.solde_ouverture_cents + mouvements;
  return { ...base, solde_centimes: total, solde: formatAmount(total), erreur: null };
}

// ── Côté Comptaweb ───────────────────────────────────────────────────

type LectureRapprochement = { ok: true; data: SoldeCompteComptaweb } | { ok: false; erreur: string };

function message(err: unknown): string {
  return `Comptaweb injoignable : ${err instanceof Error ? err.message : String(err)}`;
}

function soldeCw(
  maintenant: string,
  r: { centimes: number | null; nature: string | null; date: string | null; erreur: string | null },
): SoldeComptawebCompte {
  return {
    solde_centimes: r.centimes,
    solde: r.centimes == null ? null : formatAmount(r.centimes),
    lu_le: maintenant,
    nature: r.nature,
    date_solde: r.date,
    erreur: r.erreur,
  };
}

async function lireComptaweb(
  compte: CompteBancaire,
  maintenant: string,
  rapprochement: () => Promise<LectureRapprochement>,
): Promise<SoldeComptawebCompte> {
  const echec = (erreur: string) => soldeCw(maintenant, { centimes: null, nature: null, date: null, erreur });
  if (compte.comptaweb_id == null) {
    return echec("Pas de comptaweb_id pour ce compte : impossible de le retrouver dans Comptaweb (update_compte_bancaire).");
  }
  const cwId = compte.comptaweb_id;
  try {
    if (compte.type_compte === 'caisse') {
      const data = await withAutoReLogin((cfg) => fetchCaisseGestion(cfg, cwId));
      return soldeCw(maintenant, { centimes: data.soldeCentimes, nature: 'caisse', date: null, erreur: null });
    }
    const lu = await rapprochement();
    if (!lu.ok) return echec(lu.erreur);
    if (lu.data.idCompte !== cwId) {
      const propose = lu.data.comptesProposes.some((c) => c.id === cwId);
      return echec(
        `La page de rapprochement bancaire de Comptaweb n'affiche que le compte ${lu.data.idCompte} (${lu.data.libelleCompte}) : ` +
          `le solde du compte ${cwId} n'y est pas lisible${propose ? '' : ' (et ce compte n\'y est pas proposé)'}.`,
      );
    }
    if (lu.data.soldeCentimes == null) {
      return echec(
        `La page de rapprochement bancaire de Comptaweb n'affiche aucun solde pour le compte ${cwId} (${lu.data.libelleCompte}).`,
      );
    }
    return soldeCw(maintenant, {
      centimes: lu.data.soldeCentimes,
      nature: lu.data.nature,
      date: lu.data.dateSolde,
      erreur: null,
    });
  } catch (err) {
    return echec(message(err));
  }
}

export async function soldesComptes(
  ctx: ComptesContext,
  options: { date: string; aujourdhui: string; maintenant: string },
): Promise<SoldesComptesResult> {
  const comptes = await listComptesBancaires(ctx, { statut: 'actif' });

  // Une seule lecture de la page de rapprochement pour tous les comptes bancaires.
  let cache: Promise<LectureRapprochement> | null = null;
  const rapprochement = () =>
    (cache ??= withAutoReLogin((cfg) => fetchSoldeRapprochement(cfg)).then(
      (data) => ({ ok: true as const, data }),
      (err) => ({ ok: false as const, erreur: message(err) }),
    ));

  const out: SoldeCompte[] = [];
  for (const compte of comptes) {
    const baloo = await calculerSoldeBaloo(compte, comptes, ctx.groupId, options.date, options.maintenant);
    const comptaweb = await lireComptaweb(compte, options.maintenant, rapprochement);
    let ecartCentimes: number | null = null;
    let ecartNote: string | null = null;
    if (baloo.solde_centimes != null && comptaweb.solde_centimes != null) {
      if (options.date === options.aujourdhui) {
        ecartCentimes = baloo.solde_centimes - comptaweb.solde_centimes;
      } else {
        ecartNote = `Écart non calculé : Comptaweb donne le solde d'aujourd'hui (${options.aujourdhui}), pas celui du ${options.date}.`;
      }
    }
    out.push({
      compte_id: compte.id,
      code: compte.code,
      nom: compte.nom,
      type_compte: compte.type_compte,
      comptaweb_id: compte.comptaweb_id,
      baloo,
      comptaweb,
      ecart_centimes: ecartCentimes,
      ecart: ecartCentimes == null ? null : formatAmount(ecartCentimes),
      ecart_note: ecartNote,
    });
  }
  return { date: options.date, methode_calcul_baloo: METHODE_CALCUL_BALOO, comptes: out };
}
