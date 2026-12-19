// Création d'une activité Comptaweb depuis Baloo (#180), sur le modèle de
// push_brouillon_comptaweb : un aperçu, puis un envoi réel sur confirmation.
//
//   1. Aperçu (dry_run, défaut) : ouvre la session de l'exercice visé (le plus
//      récent des exercices actifs, sauf choix explicite), trouve le
//      formulaire Administration > Activités > Ajouter, refuse si une activité
//      du même libellé existe déjà dans Comptaweb pour cet exercice, résout la
//      catégorie parmi celles du formulaire, et rend l'aperçu + un jeton.
//   2. Envoi réel : exige ce jeton (empreinte de l'aperçu). Les contrôles sont
//      refaits dans la même session juste avant le POST : jamais de doublon,
//      même si l'activité a été créée à la main entre-temps.
//   3. Preuve : l'activité doit apparaître dans Comptaweb après l'envoi.
//   4. Resync des référentiels : l'activité est tout de suite utilisable dans
//      les brouillons et ventilations (son id Baloo est rendu).
import { createHash } from 'node:crypto';
import { getDb } from '../db';
import {
  activiteExiste,
  envoyerActivite,
  fetchReferentielsCreer,
  lireFormulaireActivite,
  normaliserLibelle,
  withComptaweb,
  type ComptawebConfig,
  type FormulaireActivite,
  type RefOption,
} from '../comptaweb';
import { decouvrirExercices } from './sync-cycle';
import { syncReferentielsTousExercices } from './referentiels-sync';
import type { ExerciceActif } from './exercices-actifs';

export interface CreerActiviteInput {
  libelle: string;
  categorie: string;
  /** Code d'exercice ('2026-2027') ; défaut : le plus récent des actifs. */
  exercice?: string;
}

export interface ApercuActivite {
  libelle: string;
  categorie: string;
  exercice: string;
}

export interface CreerActiviteResult {
  ok: boolean;
  dryRun: boolean;
  message: string;
  apercu?: ApercuActivite;
  /** Jeton à renvoyer (avec dry_run=false) pour confirmer la création. */
  confirmation?: string;
  categories_disponibles?: string[];
  /** Activité Baloo correspondante, après resync (utilisable dans les brouillons). */
  activite?: { id: string; name: string } | null;
  comptaweb_id?: string;
}

export interface CreerActiviteDeps {
  exercices?: (groupId: string) => Promise<ExerciceActif[]>;
  session?: <T>(cwId: number, fn: (cfg: ComptawebConfig) => Promise<T>) => Promise<T>;
  lireFormulaire?: (cfg: ComptawebConfig) => Promise<FormulaireActivite>;
  activitesCw?: (cfg: ComptawebConfig) => Promise<RefOption[]>;
  envoyer?: (cfg: ComptawebConfig, form: FormulaireActivite, libelle: string, categorieValue: string) => Promise<void>;
  sync?: (groupId: string) => Promise<unknown>;
}

export function jetonActivite(groupId: string, apercu: ApercuActivite): string {
  return createHash('sha256').update(JSON.stringify({ groupId, ...apercu })).digest('hex').slice(0, 12);
}

type Controle =
  | { ok: true; form: FormulaireActivite; categorie: RefOption; apercu: ApercuActivite }
  | { ok: false; result: CreerActiviteResult };

// Contrôles faits dans la session de l'exercice, à l'aperçu ET juste avant l'envoi.
async function controler(
  cfg: ComptawebConfig,
  libelle: string,
  input: CreerActiviteInput,
  exercice: ExerciceActif,
  dryRun: boolean,
  deps: Required<Pick<CreerActiviteDeps, 'lireFormulaire' | 'activitesCw'>>,
): Promise<Controle> {
  const existante = activiteExiste(await deps.activitesCw(cfg), libelle);
  if (existante) {
    return {
      ok: false,
      result: {
        ok: false,
        dryRun,
        message: `L'activité « ${existante.label} » existe déjà dans Comptaweb (exercice ${exercice.code}) : rien à créer, pas de doublon. Si elle manque dans list_activites, lance cw_sync_referentiels.`,
        comptaweb_id: existante.value,
      },
    };
  }
  const form = await deps.lireFormulaire(cfg);
  const cible = normaliserLibelle(input.categorie);
  const categorie = form.categories.find((c) => normaliserLibelle(c.label) === cible);
  if (!categorie) {
    return {
      ok: false,
      result: {
        ok: false,
        dryRun,
        message: `Catégorie « ${input.categorie} » inconnue dans Comptaweb. Choisis-en une parmi categories_disponibles, puis relance l'aperçu. Rien n'a été créé.`,
        categories_disponibles: form.categories.map((c) => c.label),
      },
    };
  }
  return { ok: true, form, categorie, apercu: { libelle, categorie: categorie.label, exercice: exercice.code } };
}

async function activiteLocale(groupId: string, libelle: string): Promise<{ id: string; name: string } | null> {
  const rows = await getDb()
    .prepare('SELECT id, name FROM activites WHERE group_id = ?')
    .all<{ id: string; name: string }>(groupId);
  const cible = normaliserLibelle(libelle);
  return rows.find((r) => normaliserLibelle(r.name) === cible) ?? null;
}

export async function creerActiviteComptaweb(
  groupId: string,
  input: CreerActiviteInput,
  opts: { dryRun?: boolean; confirmation?: string; deps?: CreerActiviteDeps } = {},
): Promise<CreerActiviteResult> {
  const dryRun = opts.dryRun !== false;
  const deps = opts.deps ?? {};
  const exercices = deps.exercices ?? decouvrirExercices;
  const session = deps.session ?? withComptaweb;
  const lecture = {
    lireFormulaire: deps.lireFormulaire ?? ((cfg: ComptawebConfig) => lireFormulaireActivite(cfg)),
    activitesCw: deps.activitesCw ?? (async (cfg: ComptawebConfig) => (await fetchReferentielsCreer(cfg)).activite),
  };
  const envoyer = deps.envoyer ?? ((cfg, form, libelle, value) => envoyerActivite(cfg, form, libelle, value));
  const sync = deps.sync ?? syncReferentielsTousExercices;

  const libelle = input.libelle.replace(/\s+/g, ' ').trim();
  if (!libelle) return { ok: false, dryRun, message: 'Libellé vide : donne le nom de l’activité.' };
  if (!input.categorie.trim()) return { ok: false, dryRun, message: 'Catégorie vide : donne la catégorie de l’activité.' };
  if (!dryRun && !opts.confirmation) {
    return {
      ok: false,
      dryRun,
      message:
        "Confirmation requise : lance d'abord l'aperçu (dry_run=true), fais-le valider par l'utilisateur, puis relance avec dry_run=false et le jeton `confirmation` de l'aperçu. Rien n'a été créé.",
    };
  }

  const actifs = await exercices(groupId);
  if (actifs.length === 0) return { ok: false, dryRun, message: 'Aucun exercice actif trouvé dans Comptaweb.' };
  const exercice = input.exercice ? actifs.find((e) => e.code === input.exercice) : actifs[0];
  if (!exercice) {
    return {
      ok: false,
      dryRun,
      message: `Exercice ${input.exercice} non actif. Exercices actifs : ${actifs.map((e) => e.code).join(', ')}.`,
    };
  }

  const etape = await session(exercice.cwId, async (cfg) => {
    const c = await controler(cfg, libelle, input, exercice, dryRun, lecture);
    if (!c.ok) return c.result;
    const jeton = jetonActivite(groupId, c.apercu);
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        message: `Aperçu OK : rien n'a été créé. Montre cet aperçu à l'utilisateur ; s'il confirme, relance avec dry_run=false et confirmation="${jeton}".`,
        apercu: c.apercu,
        confirmation: jeton,
      } satisfies CreerActiviteResult;
    }
    if (opts.confirmation !== jeton) {
      return {
        ok: false,
        dryRun: false,
        message:
          "L'aperçu a changé (jeton de confirmation périmé ou d'une autre activité) : relance l'aperçu (dry_run=true) et fais-le valider à nouveau. Rien n'a été créé.",
        apercu: c.apercu,
      } satisfies CreerActiviteResult;
    }
    await envoyer(cfg, c.form, libelle, c.categorie.value);
    return { ok: true, dryRun: false, message: '', apercu: c.apercu } satisfies CreerActiviteResult;
  });
  if (dryRun || !etape.ok) return etape;

  // Preuve de la création : l'activité est listée par Comptaweb.
  const creee = activiteExiste(await session(exercice.cwId, lecture.activitesCw), libelle);
  if (!creee) {
    return {
      ok: false,
      dryRun: false,
      message: `Création non confirmée : Comptaweb a accepté l'envoi mais ne liste pas « ${libelle} » sur l'exercice ${exercice.code}. Vérifie dans Comptaweb (Administration > Activités) avant de relancer, pour ne pas la créer deux fois.`,
      apercu: etape.apercu,
    };
  }

  try {
    await sync(groupId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      ok: true,
      dryRun: false,
      message: `Activité « ${creee.label} » créée dans Comptaweb (id ${creee.value}), mais la resynchronisation des référentiels a échoué (${msg}) : lance cw_sync_referentiels avant de l'utiliser dans un brouillon.`,
      apercu: etape.apercu,
      comptaweb_id: creee.value,
      activite: await activiteLocale(groupId, libelle),
    };
  }
  const activite = await activiteLocale(groupId, libelle);
  return {
    ok: true,
    dryRun: false,
    message: `Activité « ${creee.label} » créée dans Comptaweb (id ${creee.value}) et référentiels resynchronisés${activite ? ` : utilisable tout de suite (activite_id ${activite.id})` : ''}.`,
    apercu: etape.apercu,
    comptaweb_id: creee.value,
    activite,
  };
}
