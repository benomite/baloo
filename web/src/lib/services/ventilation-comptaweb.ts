import { createHash } from 'node:crypto';
import { getDb } from '../db';
import { formatAmount, parseAmount } from '../format';
import { comptawebEcritureUrl } from '../comptaweb-url';
import { scrapeEcritureDetail, withComptaweb, type ComptawebConfig, type EcritureDetail } from '../comptaweb';
import {
  CHAMPS_VENTILATION,
  envoyerVentilation,
  lireFormulaireVentilation,
  type ChampVentilation,
  type FormulaireVentilation,
  type ImputationCw,
  type LigneVentilationCw,
} from '../comptaweb/ventilation-write';
import { lookupComptawebId } from './ecritures-create-cw-adapter';
import { resoudreExercicePourDate } from './exercice-pour-ecriture';
import { resyncEcritureDetail, type ResyncResult } from './sync-cycle';
import type { ExerciceActif } from './exercices-actifs';

export interface LigneVentilationDemandee {
  montant?: string;
  category_id?: string;
  activite_id?: string;
  unite_id?: string;
}

interface ApercuLigneVentilation {
  montant: string;
  nature: string | null;
  activite: string | null;
  branche: string | null;
}

interface ApercuCompletion {
  ecriture_cw_id: number;
  ecriture_id: string;
  titre: string;
  date: string;
  montant: string;
  exercice: string;
  avant: ApercuLigneVentilation[];
  apres: ApercuLigneVentilation[];
}

interface LigneProposee {
  montant: string;
  category_id: string | null;
  activite_id: string;
  unite_id: string;
  nature: string | null;
  activite: string | null;
  unite: string | null;
}

interface PropositionVentilation {
  raison: string;
  lignes: LigneProposee[];
}

interface CompleterVentilationResult {
  ok: boolean;
  dryRun: boolean;
  message: string;
  lien?: string;
  apercu?: ApercuCompletion;
  avant?: ApercuLigneVentilation[];
  confirmation?: string;
  proposition?: PropositionVentilation | null;
  resync?: ResyncResult;
}

export interface CompleterVentilationDeps {
  exercicePourDate?: (groupId: string, dateIso: string) => Promise<ExerciceActif>;
  session?: <T>(exerciceCwId: number, fn: (cfg: ComptawebConfig) => Promise<T>) => Promise<T>;
  lireFormulaire?: (cfg: ComptawebConfig, ecritureCwId: number) => Promise<FormulaireVentilation>;
  envoyer?: (cfg: ComptawebConfig, form: FormulaireVentilation, lignes: LigneVentilationCw[]) => Promise<void>;
  lireDetail?: (cfg: ComptawebConfig, ecritureCwId: number) => Promise<EcritureDetail>;
  resync?: (groupId: string, ecritureId: string) => Promise<ResyncResult>;
}

interface LigneMiroir {
  id: string;
  date_ecriture: string;
  description: string;
  amount_cents: number;
  type: string;
  category_id: string | null;
  activite_id: string | null;
  unite_id: string | null;
  cw_numero_piece: string | null;
  numero_piece: string | null;
}

type DemandeCw = Partial<ImputationCw> & { montantCents?: number };

const NOM_DU_CHAMP: Record<ChampVentilation, string> = {
  nature: 'nature',
  activite: 'activité',
  brancheprojet: 'branche (unité)',
};

const TABLE_DU_CHAMP = {
  nature: { table: 'categories', champ: 'category_id' },
  activite: { table: 'activites', champ: 'activite_id' },
  brancheprojet: { table: 'unites', champ: 'unite_id' },
} as const;

function jetonCompletion(groupId: string, apercu: ApercuCompletion): string {
  return createHash('sha256').update(JSON.stringify({ groupId, ...apercu })).digest('hex').slice(0, 12);
}

function ventilationComplete(l: ImputationCw): boolean {
  return CHAMPS_VENTILATION.every((c) => l[c] !== '');
}

function libelleOption(form: FormulaireVentilation, champ: ChampVentilation, value: string): string | null {
  if (!value) return null;
  return form.options[champ].find((o) => o.value === value)?.label ?? value;
}

function apercuLigne(form: FormulaireVentilation, l: LigneVentilationCw): ApercuLigneVentilation {
  return {
    montant: formatAmount(l.montantCents),
    nature: libelleOption(form, 'nature', l.nature),
    activite: libelleOption(form, 'activite', l.activite),
    branche: libelleOption(form, 'brancheprojet', l.brancheprojet),
  };
}

function planifierVentilation(
  form: FormulaireVentilation,
  demandes: DemandeCw[],
  totalCents: number,
): { ok: true; lignes: LigneVentilationCw[] } | { ok: false; message: string } {
  const existantes = form.lignes;
  if (demandes.length === 0) return { ok: false, message: 'Aucune ligne de ventilation donnée.' };
  if (demandes.length < existantes.length) {
    return {
      ok: false,
      message: `Comptaweb porte ${existantes.length} lignes de ventilation : donne une ligne par ventilation existante, dans l'ordre (Baloo n'en supprime aucune).`,
    };
  }
  if (demandes.length > existantes.length && !form.prototype) {
    return {
      ok: false,
      message: `Le formulaire Comptaweb ne permet pas d'ajouter de ligne : donne ${existantes.length} ligne(s), une par ventilation existante.`,
    };
  }

  const lignes: LigneVentilationCw[] = [];
  for (const [i, demande] of demandes.entries()) {
    const existante = existantes[i];
    const numero = `Ligne ${i + 1}`;
    const montantParDefaut = existante?.montantCents || (demandes.length === 1 ? totalCents : undefined);
    const montantCents = demande.montantCents ?? montantParDefaut;
    if (!montantCents) return { ok: false, message: `${numero} : montant manquant.` };
    if (existante && ventilationComplete(existante) && montantCents !== existante.montantCents) {
      return {
        ok: false,
        message: `${numero} : déjà ventilée dans Comptaweb pour ${formatAmount(existante.montantCents)}, Baloo n'écrase pas une ventilation saisie.`,
      };
    }
    const ligne = { montantCents } as LigneVentilationCw;
    for (const c of CHAMPS_VENTILATION) {
      const saisi = existante?.[c] ?? '';
      const demandee = demande[c] ?? '';
      if (saisi && demandee && saisi !== demandee) {
        return {
          ok: false,
          message: `${numero} : la ${NOM_DU_CHAMP[c]} est déjà saisie dans Comptaweb (« ${libelleOption(form, c, saisi)} ») ; Baloo n'écrase pas une ventilation saisie. Omets ce champ pour la garder.`,
        };
      }
      const valeur = demandee || saisi;
      if (!valeur) return { ok: false, message: `${numero} : ${NOM_DU_CHAMP[c]} manquante.` };
      if (!form.options[c].some((o) => o.value === valeur)) {
        return {
          ok: false,
          message: `${numero} : ${NOM_DU_CHAMP[c]} (id Comptaweb ${valeur}) absente du formulaire Comptaweb de cette écriture. Lance cw_sync_referentiels, ou choisis-en une autre.`,
        };
      }
      ligne[c] = valeur;
    }
    lignes.push(ligne);
  }

  const somme = lignes.reduce((s, l) => s + l.montantCents, 0);
  if (somme !== totalCents) {
    return {
      ok: false,
      message: `La somme des lignes (${formatAmount(somme)}) ne correspond pas au montant de l'écriture (${formatAmount(totalCents)}).`,
    };
  }
  return { ok: true, lignes };
}

async function lignesMiroir(groupId: string, ecritureCwId: number): Promise<LigneMiroir[]> {
  return getDb()
    .prepare(
      `SELECT id, date_ecriture, description, amount_cents, type, category_id, activite_id, unite_id,
              cw_numero_piece, numero_piece
         FROM ecritures
        WHERE group_id = ? AND comptaweb_ecriture_id = ? AND status = 'mirror'
        ORDER BY id`,
    )
    .all<LigneMiroir>(groupId, ecritureCwId);
}

async function nomBaloo(table: string, id: string | null): Promise<string | null> {
  if (!id) return null;
  const row = await getDb().prepare(`SELECT name FROM ${table} WHERE id = ?`).get<{ name: string }>(id);
  return row?.name ?? id;
}

async function ligneProposee(
  montantCents: number,
  imputation: { category_id: string | null; activite_id: string; unite_id: string },
): Promise<LigneProposee> {
  return {
    montant: formatAmount(montantCents),
    ...imputation,
    nature: await nomBaloo('categories', imputation.category_id),
    activite: await nomBaloo('activites', imputation.activite_id),
    unite: await nomBaloo('unites', imputation.unite_id),
  };
}

async function proposerVentilation(
  groupId: string,
  ecritureCwId: number,
  miroir: LigneMiroir[],
): Promise<PropositionVentilation | null> {
  const db = getDb();
  const tete = miroir[0];
  const piece = tete.cw_numero_piece || tete.numero_piece;
  if (piece) {
    const memePiece = await db
      .prepare(
        `SELECT comptaweb_ecriture_id, activite_id, unite_id FROM ecritures
          WHERE group_id = ? AND status = 'mirror' AND comptaweb_ecriture_id <> ?
            AND (cw_numero_piece = ? OR numero_piece = ?)
            AND activite_id IS NOT NULL AND unite_id IS NOT NULL
          ORDER BY id LIMIT 1`,
      )
      .get<{ comptaweb_ecriture_id: number; activite_id: string; unite_id: string }>(groupId, ecritureCwId, piece, piece);
    if (memePiece) {
      return {
        raison: `Activité et branche de l'écriture Comptaweb ${memePiece.comptaweb_ecriture_id} de même n° de pièce (${piece}), le relevé TPE de cette commission.`,
        lignes: await Promise.all(
          miroir.map((m) =>
            ligneProposee(m.amount_cents, {
              category_id: m.category_id,
              activite_id: memePiece.activite_id,
              unite_id: memePiece.unite_id,
            }),
          ),
        ),
      };
    }
  }
  const total = miroir.reduce((s, m) => s + m.amount_cents, 0);
  const brouillon = await db
    .prepare(
      `SELECT id, category_id, activite_id, unite_id FROM ecritures
        WHERE group_id = ? AND status = 'draft' AND type = ? AND date_ecriture = ? AND amount_cents = ?
          AND category_id IS NOT NULL AND activite_id IS NOT NULL AND unite_id IS NOT NULL
        ORDER BY id LIMIT 1`,
    )
    .get<{ id: string; category_id: string; activite_id: string; unite_id: string }>(
      groupId,
      tete.type,
      tete.date_ecriture,
      total,
    );
  if (!brouillon) return null;
  return {
    raison: `Nature, activité et branche du brouillon Baloo ${brouillon.id}, de même montant et même date.`,
    lignes: [
      await ligneProposee(total, {
        category_id: brouillon.category_id,
        activite_id: brouillon.activite_id,
        unite_id: brouillon.unite_id,
      }),
    ],
  };
}

async function traduireEnIdsComptaweb(
  lignes: LigneVentilationDemandee[],
  exercice: string,
): Promise<{ ok: true; demandes: DemandeCw[] } | { ok: false; message: string }> {
  const demandes: DemandeCw[] = [];
  for (const [i, ligne] of lignes.entries()) {
    const demande: DemandeCw = {};
    if (ligne.montant !== undefined) {
      const cents = parseAmount(ligne.montant);
      if (!Number.isFinite(cents) || cents <= 0) {
        return { ok: false, message: `Ligne ${i + 1} : montant « ${ligne.montant} » illisible (format attendu "42,50").` };
      }
      demande.montantCents = cents;
    }
    for (const c of CHAMPS_VENTILATION) {
      const { table, champ } = TABLE_DU_CHAMP[c];
      const idBaloo = ligne[champ];
      if (!idBaloo) continue;
      const cwId = await lookupComptawebId(table, idBaloo, exercice);
      if (cwId === null) {
        return {
          ok: false,
          message: `Ligne ${i + 1} : ${NOM_DU_CHAMP[c]} ${idBaloo} sans correspondance Comptaweb pour l'exercice ${exercice}. Lance cw_sync_referentiels, ou choisis-en une autre.`,
        };
      }
      demande[c] = String(cwId);
    }
    demandes.push(demande);
  }
  return { ok: true, demandes };
}

export async function completerVentilationComptaweb(
  groupId: string,
  input: { ecritureCwId: number; lignes?: LigneVentilationDemandee[] },
  opts: { dryRun?: boolean; confirmation?: string; deps?: CompleterVentilationDeps } = {},
): Promise<CompleterVentilationResult> {
  const dryRun = opts.dryRun !== false;
  const deps = opts.deps ?? {};
  const exercicePourDate = deps.exercicePourDate ?? resoudreExercicePourDate;
  const session = deps.session ?? withComptaweb;
  const lireFormulaire = deps.lireFormulaire ?? ((cfg, id) => lireFormulaireVentilation(cfg, id));
  const envoyer = deps.envoyer ?? ((cfg, form, lignes) => envoyerVentilation(cfg, form, lignes));
  const lireDetail = deps.lireDetail ?? scrapeEcritureDetail;
  const resync = deps.resync ?? ((gid, id) => resyncEcritureDetail(getDb(), gid, id));

  const { ecritureCwId } = input;
  const lien = comptawebEcritureUrl(ecritureCwId);
  const miroir = await lignesMiroir(groupId, ecritureCwId);
  if (miroir.length === 0) {
    return {
      ok: false,
      dryRun,
      message: `Écriture Comptaweb ${ecritureCwId} absente de la copie Baloo : lance sync_run(force=true), puis relance. Rien n'a été modifié.`,
    };
  }
  if (!dryRun && (!opts.confirmation || !input.lignes?.length)) {
    return {
      ok: false,
      dryRun,
      message:
        "Confirmation requise : lance d'abord l'aperçu (dry_run=true) avec `lignes`, fais-le valider par l'utilisateur, puis relance avec les mêmes lignes, dry_run=false et le jeton `confirmation` de l'aperçu. Rien n'a été modifié.",
    };
  }

  const tete = miroir[0];
  const totalCents = miroir.reduce((s, m) => s + m.amount_cents, 0);
  const proposition = dryRun ? await proposerVentilation(groupId, ecritureCwId, miroir) : undefined;
  const exercice = await exercicePourDate(groupId, tete.date_ecriture);
  const traduction = input.lignes ? await traduireEnIdsComptaweb(input.lignes, exercice.code) : null;
  if (traduction && !traduction.ok) return { ok: false, dryRun, message: traduction.message, proposition };

  const etape = await session(exercice.cwId, async (cfg): Promise<CompleterVentilationResult> => {
    const form = await lireFormulaire(cfg, ecritureCwId);
    const avant = form.lignes.map((l) => apercuLigne(form, l));
    if (form.lignes.length > 0 && form.lignes.every(ventilationComplete)) {
      return {
        ok: false,
        dryRun,
        message: `La ventilation de l'écriture Comptaweb ${ecritureCwId} est déjà complète : rien à compléter, Baloo n'écrase pas une ventilation saisie. Si le miroir dit le contraire, lance resync_ecriture(ecriture_id='${tete.id}').`,
        lien,
        avant,
      };
    }
    if (!traduction) {
      return {
        ok: true,
        dryRun: true,
        message:
          "Ventilation actuelle (`avant`) lue dans Comptaweb, rien n'a été modifié. Donne `lignes` (nature, activité, unité et montant de chaque ventilation, une par ligne existante), en t'aidant de `proposition` s'il y en a une, pour obtenir l'aperçu et son jeton.",
        lien,
        avant,
        proposition,
      };
    }
    const plan = planifierVentilation(form, traduction.demandes, totalCents);
    if (!plan.ok) return { ok: false, dryRun, message: `${plan.message} Rien n'a été modifié.`, lien, avant, proposition };

    const apercu: ApercuCompletion = {
      ecriture_cw_id: ecritureCwId,
      ecriture_id: tete.id,
      titre: tete.description,
      date: tete.date_ecriture,
      montant: formatAmount(totalCents),
      exercice: exercice.code,
      avant,
      apres: plan.lignes.map((l) => apercuLigne(form, l)),
    };
    const jeton = jetonCompletion(groupId, apercu);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        message: `Aperçu OK : rien n'a été modifié. Montre cet aperçu à l'utilisateur ; s'il confirme, relance avec les mêmes lignes, dry_run=false et confirmation="${jeton}".`,
        lien,
        apercu,
        confirmation: jeton,
        proposition,
      };
    }
    if (opts.confirmation !== jeton) {
      return {
        ok: false,
        dryRun: false,
        message:
          "L'aperçu a changé (jeton de confirmation périmé, autres lignes, ou écriture modifiée dans Comptaweb entre-temps) : relance l'aperçu (dry_run=true) et fais-le valider à nouveau. Rien n'a été modifié.",
        lien,
        apercu,
      };
    }
    await envoyer(cfg, form, plan.lignes);
    const relue = await lireDetail(cfg, ecritureCwId);
    const complete =
      relue.ventilations.length === plan.lignes.length &&
      relue.ventilations.every((v) => v.nature && v.activite && v.brancheprojet);
    if (!complete) {
      return {
        ok: false,
        dryRun: false,
        message: `Comptaweb a accepté l'envoi mais affiche encore une ventilation incomplète ou différente pour l'écriture ${ecritureCwId}. Vérifie-la dans Comptaweb (${lien}) avant de relancer.`,
        lien,
        apercu,
      };
    }
    return { ok: true, dryRun: false, message: '', lien, apercu };
  });
  if (etape.dryRun || !etape.ok) return etape;

  try {
    const r = await resync(groupId, tete.id);
    return {
      ...etape,
      message: `Ventilation de l'écriture Comptaweb ${ecritureCwId} complétée dans Comptaweb, et miroir Baloo réaligné.`,
      resync: r,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ...etape,
      message: `Ventilation complétée dans Comptaweb, mais le réalignement du miroir a échoué (${msg}) : lance resync_ecriture(ecriture_id='${tete.id}').`,
    };
  }
}
