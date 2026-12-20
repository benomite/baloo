// Envoi d'un brouillon bancaire à Comptaweb depuis le MCP (#70, ADR-037 levé
// pour les écritures bancaires).
//
// Même modèle que la caisse (#61) : un aperçu, puis un envoi réel sur
// confirmation explicite.
//
//   1. `dry_run` (défaut) : valide le brouillon comme le bouton « Valider »
//      (`syncDraftToComptaweb`, mêmes exigences : nature, unité, activité,
//      mode et leurs correspondances Comptaweb pour l'exercice de la date),
//      sans rien créer, et rend l'APERÇU de ce qui sera créé (nature, unité,
//      activité, mode, montant, date, titre, pièce) avec un jeton de
//      confirmation, empreinte de cet aperçu.
//   2. Envoi réel : exige ce jeton. Si le brouillon a changé depuis l'aperçu,
//      le jeton ne correspond plus et l'envoi est refusé : on n'envoie jamais
//      autre chose que ce qui a été montré.
//   3. Après l'envoi : `pending_sync` + id Comptaweb ; le sync_run suivant
//      retrouve l'écriture par cet id (clé stable) et la passe en `mirror`,
//      sans doublon.
//
// Un refus de Comptaweb laisse le brouillon tel quel (l'UPDATE local n'a lieu
// qu'après la création confirmée) et rend un message qui dit quoi faire.

import { createHash } from 'node:crypto';
import { getDb } from '../db';
import { uniteScopeSql } from '../scope';
import { formatAmount } from '../format';
import type { Ecriture } from '../types';
import {
  syncDraftToComptaweb,
  numeroPieceAEnvoyer,
  type SyncDraftOptions,
  type SyncDraftResult,
} from './drafts';
import { TIERS_CATEG_DEFAUT_LABEL, tiersAEnvoyer, type SourceTiers } from './tiers-comptaweb';

function apercuTiers(e: Ecriture): ApercuTiers {
  // Transfert interne : tiers fixe « Mon groupe » (cf. buildCwInputFromPayload).
  if (e.type === 'transfert_interne') return { categorie: 'Mon groupe', structure: null, source: 'defaut' };
  const t = tiersAEnvoyer(e);
  return {
    categorie: t.tiers_categ ?? TIERS_CATEG_DEFAUT_LABEL,
    structure: t.tiers_structure,
    source: t.source,
    ...(t.raison ? { raison: t.raison } : {}),
  };
}

export interface PushBrouillonContext {
  groupId: string;
  scopeUniteIds?: string[] | null;
}

export interface ApercuVentilation {
  montant: string;
  nature: string | null;
  unite: string | null;
  activite: string | null;
}

// Ce qui sera créé dans Comptaweb, en clair (noms Baloo, pas d'ids CW).
export interface ApercuEnvoi {
  ecriture_id: string;
  type: Ecriture['type'];
  date: string;
  titre: string;
  montant: string;
  mode_paiement: string | null;
  mode_transfert: string | null;
  carte: string | null;
  numero_piece: string | null;
  justificatifs: string[];
  ventilations: ApercuVentilation[];
  // Catégorie tiers envoyée (#189). `source` : choisi sur le brouillon,
  // proposé d'après le libellé bancaire (`raison`), ou défaut.
  tiers: ApercuTiers;
}

export interface ApercuTiers {
  categorie: string;
  structure: string | null;
  source: SourceTiers;
  raison?: string;
}

export interface PushBrouillonResult {
  ok: boolean;
  dryRun: boolean;
  message: string;
  apercu?: ApercuEnvoi;
  /** Jeton à renvoyer (avec dry_run=false) pour confirmer l'envoi. */
  confirmation?: string;
  missingFields?: string[];
  comptawebEcritureId?: number;
  status?: string;
}

export interface PushBrouillonDeps {
  sync?: (
    ctx: { groupId: string },
    ecritureId: string,
    opts: SyncDraftOptions,
  ) => Promise<SyncDraftResult>;
}

async function chargerBrouillon(
  { groupId, scopeUniteIds }: PushBrouillonContext,
  ecritureId: string,
): Promise<Ecriture | undefined> {
  // Périmètre d'unités de l'appelant : un chef d'unité n'envoie pas le
  // brouillon d'une autre unité.
  const scope = uniteScopeSql(scopeUniteIds ?? [], 'unite_id');
  return getDb()
    .prepare(
      `SELECT * FROM ecritures WHERE id = ? AND group_id = ?${scope.sql ? ` AND ${scope.sql}` : ''}`,
    )
    .get<Ecriture>(ecritureId, groupId, ...scope.params);
}

async function nom(table: string, id: string | null): Promise<string | null> {
  if (!id) return null;
  const row = await getDb().prepare(`SELECT name FROM ${table} WHERE id = ?`).get<{ name: string }>(id);
  return row?.name ?? id;
}

export async function construireApercu(e: Ecriture): Promise<ApercuEnvoi> {
  const db = getDb();
  const lignes = e.ventilation_group_id
    ? await db
        .prepare(
          `SELECT amount_cents, category_id, unite_id, activite_id FROM ecritures
            WHERE group_id = ? AND ventilation_group_id = ? ORDER BY id`,
        )
        .all<{ amount_cents: number; category_id: string | null; unite_id: string | null; activite_id: string | null }>(
          e.group_id,
          e.ventilation_group_id,
        )
    : [{ amount_cents: e.amount_cents, category_id: e.category_id, unite_id: e.unite_id, activite_id: e.activite_id }];
  const total = lignes.reduce((s, l) => s + l.amount_cents, 0);
  const transfert = e.type === 'transfert_interne';

  const ventilations: ApercuVentilation[] = transfert
    ? []
    : await Promise.all(
        lignes.map(async (l) => ({
          montant: formatAmount(l.amount_cents),
          nature: await nom('categories', l.category_id),
          unite: await nom('unites', l.unite_id),
          activite: await nom('activites', l.activite_id),
        })),
      );
  const justifs = await db
    .prepare(
      `SELECT original_filename FROM justificatifs
        WHERE entity_type = 'ecriture' AND entity_id = ? ORDER BY uploaded_at`,
    )
    .all<{ original_filename: string }>(e.id);
  const carte = e.carte_id
    ? await db.prepare('SELECT porteur, type FROM cartes WHERE id = ?').get<{ porteur: string; type: string }>(e.carte_id)
    : undefined;
  const piece = transfert ? e.numero_piece || e.id : await numeroPieceAEnvoyer(db, e);

  return {
    ecriture_id: e.id,
    type: e.type,
    date: e.date_ecriture,
    titre: e.description,
    montant: formatAmount(total),
    mode_paiement: transfert ? null : await nom('modes_paiement', e.mode_paiement_id),
    mode_transfert: transfert ? (e.mode_transfert ?? null) : null,
    carte: carte ? `${carte.type === 'procurement' ? 'Carte procurement' : 'CB'} ${carte.porteur}` : null,
    numero_piece: piece || null,
    justificatifs: justifs.map((j) => j.original_filename),
    ventilations,
    tiers: apercuTiers(e),
  };
}

// Empreinte de l'aperçu : le jeton de confirmation.
export function jetonConfirmation(apercu: ApercuEnvoi): string {
  return createHash('sha256').update(JSON.stringify(apercu)).digest('hex').slice(0, 12);
}

// Ce que l'utilisateur peut faire après un refus de Comptaweb.
function quoiFaire(message: string): string {
  if (/session comptaweb expir/i.test(message)) {
    return "Relance l'aperçu (Baloo rouvre la session) ; si le refus persiste, vérifie les identifiants Comptaweb du groupe dans l'app.";
  }
  if (/exercice/i.test(message)) {
    return "Vérifie que la date de l'écriture tombe dans un exercice ouvert dans Comptaweb (sinon corrige-la avec update_ecriture), puis relance l'aperçu.";
  }
  if (/tiers/i.test(message)) {
    return "Choisis la catégorie tiers (et la structure tiers si elle en demande une) parmi les options citées avec update_ecriture(tiers_categ, tiers_structure), puis relance l'aperçu.";
  }
  if (/mapping/i.test(message)) {
    return "Une nature, unité, activité ou un mode n'a pas d'équivalent Comptaweb pour cet exercice : lance sync_referentiels, ou choisis-en un autre avec update_ecriture, puis relance l'aperçu.";
  }
  return "Corrige le brouillon avec update_ecriture si besoin, puis relance l'aperçu (dry_run=true).";
}

export async function pushBrouillonBancaireComptaweb(
  ctx: PushBrouillonContext,
  ecritureId: string,
  opts: { dryRun?: boolean; confirmation?: string; deps?: PushBrouillonDeps } = {},
): Promise<PushBrouillonResult> {
  const dryRun = opts.dryRun !== false;
  const sync = opts.deps?.sync ?? syncDraftToComptaweb;

  const e = await chargerBrouillon(ctx, ecritureId);
  if (!e) return { ok: false, dryRun, message: `Écriture ${ecritureId} introuvable.` };
  if (e.status !== 'draft' || e.comptaweb_ecriture_id !== null) {
    const deja = e.comptaweb_ecriture_id !== null ? ` (déjà dans Comptaweb, id ${e.comptaweb_ecriture_id})` : '';
    return {
      ok: false,
      dryRun,
      message: `Envoi impossible : l'écriture ${ecritureId} est au statut « ${e.status} »${deja}. Seul un brouillon (draft) s'envoie à Comptaweb.`,
    };
  }

  const apercu = await construireApercu(e);
  const jeton = jetonConfirmation(apercu);

  if (dryRun) {
    const r = await sync({ groupId: ctx.groupId }, ecritureId, { dryRun: true });
    if (!r.ok) {
      return {
        ok: false,
        dryRun: true,
        message: `Aperçu refusé : ${r.message} ${quoiFaire(r.message)}`,
        apercu,
        missingFields: r.missingFields,
      };
    }
    return {
      ok: true,
      dryRun: true,
      message: `Aperçu OK : rien n'a été créé. Montre cet aperçu à l'utilisateur ; s'il confirme, relance avec dry_run=false et confirmation="${jeton}".`,
      apercu,
      confirmation: jeton,
    };
  }

  if (!opts.confirmation) {
    return {
      ok: false,
      dryRun: false,
      message:
        "Confirmation requise : lance d'abord l'aperçu (dry_run=true), fais-le valider par l'utilisateur, puis relance avec dry_run=false et le jeton `confirmation` de l'aperçu. Rien n'a été envoyé.",
      apercu,
    };
  }
  if (opts.confirmation !== jeton) {
    return {
      ok: false,
      dryRun: false,
      message:
        "Le brouillon a changé depuis l'aperçu (jeton de confirmation périmé) : relance l'aperçu (dry_run=true) et fais-le valider à nouveau. Rien n'a été envoyé.",
      apercu,
    };
  }

  const r = await sync({ groupId: ctx.groupId }, ecritureId, { dryRun: false, statutApresEnvoi: 'pending_sync' });
  if (!r.ok) {
    return {
      ok: false,
      dryRun: false,
      message: `Envoi refusé : ${r.message} Rien n'a été créé dans Comptaweb ; le brouillon ${ecritureId} reste tel quel. ${quoiFaire(r.message)}`,
      apercu,
      missingFields: r.missingFields,
    };
  }

  const relu = await getDb()
    .prepare('SELECT status FROM ecritures WHERE id = ? AND group_id = ?')
    .get<{ status: string }>(ecritureId, ctx.groupId);
  const status = relu?.status ?? 'pending_sync';
  return {
    ok: true,
    dryRun: false,
    message:
      status === 'pending_sync'
        ? `Envoyé à Comptaweb (id ${r.ecritureId}). L'écriture est en pending_sync : le prochain sync_run la reconnaîtra comme la ligne Comptaweb, sans doublon.`
        : `Envoyé à Comptaweb (id ${r.ecritureId}).`,
    apercu,
    comptawebEcritureId: r.ecritureId,
    status,
  };
}
