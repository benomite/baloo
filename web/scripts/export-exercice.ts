// Dossier d'archive d'un exercice, lisible sans Baloo.
//
//   pnpm export:exercice 2025-2026
//   pnpm export:exercice 2025-2026 /chemin/de/sortie
//
// Destiné au Drive du groupe : le contenu est CAVIARDÉ (ni RIB, ni tokens
// d'accès). Cf. ADR-040.
import { mkdir, writeFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { getDb, type DbWrapper } from '../src/lib/db';
import { getStorage } from '../src/lib/storage';
import { buildCsv, formatAmountCsv } from '../src/lib/csv';
import { formatAmount } from '../src/lib/format';
import { getGroupe } from '../src/lib/services/groupes';
import { bornesPourExercice, type BornesExercice } from '../src/lib/services/export/bornes';
import {
  rapportControles, formatRapportTexte, controleBlobsManquants, type Controle, type LigneControle,
} from '../src/lib/services/export/controles';
import { collecterTable } from '../src/lib/services/export/collecte';
import { TABLES_INCLUSES } from '../src/lib/services/export/tables';
import { dossierEcriture, dossierRemboursement, slug } from '../src/lib/services/export/arborescence';
import { feuilleArchiveMasquee, origineFeuille, type OrigineFeuille } from '../src/lib/services/export/feuilles';
import { genererIndexHtml, type SectionIndex, type BlocTableau } from '../src/lib/services/export/index-html';
import { toBuffer, ecrireAtomique } from './lib/blob-io';
import { getCliContext } from './cli-context';

type Storage = ReturnType<typeof getStorage>;

interface JustificatifRow {
  id: string;
  file_path: string;
  original_filename: string | null;
  obsolete_at?: string | null;
}

// Écrit un blob à son emplacement final, avec les deux mêmes garanties que
// `export:dump` (cf. `blob-io.ts`, partagé entre les deux scripts) :
// écriture atomique (donc reprise fiable) et lecture du corps de réponse
// quel que soit le backend de stockage. Un blob absent du store
// (`storage.fetch` rend `null`) n'interrompt pas l'export : il est
// consigné dans `blobsManquants` — qui alimente à la fois un
// `console.warn` en fin de run ET un `Controle` inséré dans le README
// (l'archive doit porter la trace de ce qui lui manque, pas seulement le
// terminal qui l'a produite) — et l'appelant continue.
const blobsManquants: Array<{ id: string; file_path: string; original_filename: string | null }> = [];
// Total de blobs traités (présents, téléchargés ou manquants) : sert à
// juger la PROPORTION de `blobsManquants` — cf. avertissement de panne de
// store plus bas, même logique que `export:dump`.
let blobsTraites = 0;

// Feuilles de remboursement qu'on n'a pas pu régénérer (cf.
// `telechargerRemboursements`) : même traitement que `blobsManquants`.
const feuillesEnEchec: LigneControle[] = [];
const feuillesReconstitueesHorsEmpreinte: LigneControle[] = [];

const LIBELLE_ORIGINE_FEUILLE: Record<OrigineFeuille, string> = {
  enregistree: 'enregistrée',
  reconstituee: 'reconstituée à l’export',
  jamais_signee: 'jamais signée',
};

async function ecrireBlobVersFichier(
  j: { id: string; file_path: string; original_filename: string | null },
  cible: string,
  storage: Storage,
): Promise<void> {
  blobsTraites += 1;
  try {
    await stat(cible); // présent sous son nom final => forcément complet (reprise)
    return;
  } catch {
    // pas encore téléchargé
  }
  const res = await storage.fetch(j.file_path);
  if (!res) {
    blobsManquants.push({ id: j.id, file_path: j.file_path, original_filename: j.original_filename });
    return;
  }
  const buf = await toBuffer(res.body);
  await ecrireAtomique(cible, buf);
}

// Écrit un justificatif dans `dossier`. Piège traité ici : collision de
// noms — deux tickets photographiés s'appellent souvent tous les deux
// « IMG_4821.jpg ». On suffixe par l'id plutôt que d'écraser en silence —
// une pièce perdue à l'archivage ne se voit pas. La reprise et le blob
// manquant sont gérés par `ecrireBlobVersFichier`.
const nomsUtilises = new Map<string, Set<string>>();

async function ecrireJustificatif(j: JustificatifRow, dossier: string, storage: Storage): Promise<void> {
  const nomBrut = j.original_filename ?? `${j.id}.bin`;
  const ext = (nomBrut.match(/\.[a-z0-9]+$/i) ?? [''])[0];
  let nom = `${slug(nomBrut.slice(0, nomBrut.length - ext.length))}${ext}`;

  const pris = nomsUtilises.get(dossier) ?? new Set<string>();
  if (pris.has(nom)) nom = `${slug(nomBrut.slice(0, nomBrut.length - ext.length))}-${j.id}${ext}`;
  pris.add(nom);
  nomsUtilises.set(dossier, pris);

  await ecrireBlobVersFichier(j, join(dossier, nom), storage);
}

// Dossier de justificatifs d'une écriture : `dossierEcriture(e)` (date +
// pièce + slug(description)) collisionne SOUVENT — plusieurs ventilations
// d'une même écriture Comptaweb partagent exactement ces trois valeurs et
// ne se distinguent que par leur catégorie (cf. AGENTS.md « Import CSV
// Comptaweb »). Sans traitement, les justificatifs de plusieurs
// ventilations atterriraient mélangés dans le même dossier — perte
// d'information silencieuse. Registre des noms déjà attribués : à la
// première collision, on suffixe par l'id de l'écriture (unique).
const dossiersEcritureAttribues = new Map<string, string>();

function dossierEcritureUnique(e: Parameters<typeof dossierEcriture>[0]): string {
  const base = dossierEcriture(e);
  const detenteur = dossiersEcritureAttribues.get(base);
  if (detenteur === undefined || detenteur === e.id) {
    dossiersEcritureAttribues.set(base, e.id);
    return base;
  }
  return `${base}-${e.id}`;
}

// Chemin (relatif à `racine`, toujours en `/` quel que soit l'OS de la
// machine qui lance l'export — c'est ce qu'attend un `href` HTML) du
// dossier de pièces d'une écriture, une fois `dossierEcritureUnique`
// tranché pendant `telechargerJustificatifsEcritures`. Alimente `index.html`
// (tâche 14) SANS recalculer le nom de dossier d'un autre côté — sinon un
// nom recalculé isolément pourrait diverger du registre anti-collision.
const dossierParEcriture = new Map<string, string>();

// Un chemin candidat ne devient un lien dans `index.html` que si le dossier
// existe VRAIMENT sur disque (ex. tous les blobs d'une écriture peuvent être
// `blob_manquant` — le dossier n'est alors jamais créé). Vérité disque
// plutôt qu'un calcul déclaratif : évite un lien mort dans une archive
// relue des années plus tard, sans réseau pour vérifier.
async function dossierRelatifSiExiste(racine: string, relatif: string | undefined): Promise<string | null> {
  if (!relatif) return null;
  try {
    await stat(join(racine, relatif));
    return relatif;
  } catch {
    return null;
  }
}

const REFERENTIELS = [
  'unites', 'categories', 'activites', 'modes_paiement',
  'comptes_bancaires', 'cartes', 'camps', 'personnes',
];

// Mention du caviardage : source unique, reprise telle quelle dans le
// README.md ET dans l'en-tête d'index.html — pour ne jamais laisser les
// deux formulations diverger (cf. brief tâche 14 : « reprends la
// formulation déjà présente, ne la réinvente pas »).
const CAVIARDAGE_PARAGRAPHES = [
  'Les RIB, les liens d’accès direct aux remboursements, les IBAN et BIC des comptes bancaires, ' +
    'l’IBAN du groupe et les numéros de téléphone ont été retirés de cette archive.',
  'Les abandons de frais ne font pas l’objet d’une signature électronique dans Baloo : seules ' +
    'les demandes de remboursement le sont (cf. `02-remboursements/signatures.csv`).',
  'Chaque demande signée a sa feuille de remboursement dans son dossier ' +
    '(`02-remboursements/<dossier du remboursement>/feuille.pdf`), avec le même contenu et les ' +
    'mêmes signatures, mais les coordonnées bancaires du demandeur (IBAN / BIC) y sont masquées. ' +
    'La colonne `feuille` de `02-remboursements/remboursements.csv` distingue trois cas : ' +
    '`enregistree` (la feuille enregistrée dans Baloo à la signature, régénérée à sa date), ' +
    '`reconstituee` (demande signée dont le PDF n’a jamais été enregistré : la feuille est ' +
    'produite à l’export depuis la demande et ses signatures d’origine, datée de la dernière ' +
    'signature) et `jamais_signee` (demande sans signature dans Baloo, par exemple importée ' +
    'd’Airtable : pas de `feuille.pdf`, rien n’a été signé). `02-remboursements/signatures.csv` ' +
    'porte la chaîne de signature qui en fait la valeur probante ; une feuille reconstituée dont ' +
    'la demande ne correspond plus à l’empreinte signée est signalée dans les contrôles ci-dessous.',
];

async function main() {
  const exercice = process.argv[2];
  if (!exercice) throw new Error('Usage : pnpm export:exercice <exercice> [sortie]\nEx. : pnpm export:exercice 2025-2026');
  const bornes = bornesPourExercice(exercice);
  const racine = process.argv[3] ?? `./exercice-${exercice}`;
  const { groupId } = await getCliContext();
  const db = getDb();
  const storage = getStorage();
  const groupe = await getGroupe({ groupId });
  const groupeNom = groupe?.nom ?? groupId;

  for (const d of [
    '01-ecritures', '02-remboursements', '03-abandons', '04-caisse',
    '05-depots-orphelins', '06-referentiels', '07-memoire',
  ]) {
    await mkdir(join(racine, d), { recursive: true });
  }

  // 1. Les contrôles d'abord : ils ouvrent le README, c'est ce qu'on lit en
  //    premier en rouvrant l'archive dans trois ans.
  const controles = await rapportControles(db, groupId, bornes);

  // 2. Les référentiels : sans eux, les CSV ne contiennent que des ids.
  const referentielsResume: { nom: string; lignes: number }[] = [];
  for (const nom of REFERENTIELS) {
    const t = TABLES_INCLUSES.find((x) => x.nom === nom);
    if (!t) throw new Error(`Référentiel ${nom} absent de TABLES_INCLUSES`);
    const rows = await collecterTable(db, groupId, t, { caviarder: true });
    const headers = rows.length > 0 ? Object.keys(rows[0]) : ['id'];
    await writeFile(
      join(racine, '06-referentiels', `${nom}.csv`),
      buildCsv(headers, rows.map((r) => headers.map((h) => r[h]))),
      'utf-8',
    );
    referentielsResume.push({ nom, lignes: rows.length });
  }

  // 3. Les CSV de chaque section, bornés à l'exercice.
  const ecrituresRows = await ecrireEcritures(db, groupId, bornes, racine);
  const remboursementsRows = await ecrireRemboursements(db, groupId, bornes, racine);
  const abandonsRows = await ecrireAbandons(db, groupId, bornes, racine);
  const caisse = await ecrireCaisse(db, groupId, bornes, racine);
  const avancesCampRows = await ecrireAvancesCamp(db, groupId, bornes, racine);
  const memoire = await ecrireMemoire(db, groupId, racine);

  // 3bis. Les fichiers eux-mêmes, dans l'arborescence construite ci-dessus.
  await telechargerJustificatifsEcritures(db, groupId, bornes, racine, storage);
  await telechargerRemboursements(db, groupId, remboursementsRows, racine, storage);
  await telechargerAbandons(db, groupId, bornes, racine, storage);
  await telechargerDepotsOrphelins(db, controles, racine, groupId, storage);

  // `blobsManquants` a été constitué à partir d'un `storage.fetch` déjà
  // résolu à `null` pendant les téléchargements ci-dessus : pas de second
  // accès réseau ici, `existe` répond juste ce qu'on sait déjà. Inséré dans
  // `controles` AVANT l'écriture du README, pas seulement en `console.warn` :
  // sinon l'archive elle-même ne porte aucune trace de ce qu'il lui manque,
  // et un lecteur qui la rouvre dans trois ans n'a aucun moyen de le savoir.
  if (blobsManquants.length > 0) {
    console.warn(`\n⚠️  ${blobsManquants.length} fichier(s) référencé(s) en base introuvable(s) dans le store.`);
  }
  controles.push(await controleBlobsManquants(blobsManquants, async () => false));
  // Même logique pour une feuille qu'on n'a pas pu reproduire : l'archive
  // doit dire qu'elle lui manque, pas seulement le terminal.
  if (feuillesEnEchec.length > 0) {
    console.warn(`\n⚠️  ${feuillesEnEchec.length} feuille(s) de remboursement non reproduite(s) dans l'archive.`);
  }
  controles.push({
    cle: 'feuille_non_reproduite',
    titre: 'Feuilles de remboursement non reproduites dans l’archive',
    lignes: feuillesEnEchec,
  });
  controles.push({
    cle: 'feuille_reconstituee_hors_empreinte',
    titre: 'Feuilles reconstituées à l’export dont la demande ne correspond plus à l’empreinte signée (non conformes)',
    lignes: feuillesReconstitueesHorsEmpreinte,
  });
  controles.push({
    cle: 'remb_jamais_signe',
    titre: 'Demandes jamais signées dans Baloo (pas de feuille.pdf)',
    lignes: remboursementsRows
      .filter((r) => r.feuille === 'jamais_signee')
      .map((r) => ligneControleRemboursement(r, `statut ${String(r.status)}`)),
  });

  // `storage.fetch` ne distingue pas un fichier réellement absent d'une
  // erreur de lecture (réseau, auth, timeout) : les deux renvoient null. Une
  // proportion massive de "manquants" ressemble donc bien plus à une panne
  // d'accès au store qu'à une perte réelle de fichiers (même logique que
  // `export:dump`). Le signaler SEULEMENT au terminal ne suffit pas : un
  // lecteur qui rouvre cette archive dans trois ans ne verra que "fichiers
  // introuvables" dans le README, sans savoir que c'était une panne d'accès
  // au moment de l'export — d'où le paragraphe dédié plus bas.
  let avertissementStore: string | null = null;
  if (blobsTraites > 0 && blobsManquants.length > blobsTraites / 2) {
    avertissementStore =
      `${blobsManquants.length} fichier(s) sur ${blobsTraites} sont ressortis « manquants » — une telle ` +
      `proportion indique plus probablement un problème d’accès au store (réseau, authentification) ` +
      `qu’une perte réelle de fichiers. Vérifie l’accès au store et relance l’export avant de conclure ` +
      `à des pièces perdues.`;
    console.warn(`\n⚠️  ${avertissementStore}`);
  }

  // 4. Le README, avec les contrôles en tête.
  await writeFile(
    join(racine, 'README.md'),
    [
      `# Archive de l'exercice ${exercice}`,
      '',
      `Groupe : ${groupeNom} · Période : ${bornes.debut} → ${bornes.fin}`,
      `Export généré le ${new Date().toISOString().slice(0, 10)} par \`pnpm export:exercice\`.`,
      '',
      ...(avertissementStore ? [`⚠️ **${avertissementStore}**`, ''] : []),
      CAVIARDAGE_PARAGRAPHES[0],
      '',
      CAVIARDAGE_PARAGRAPHES[1],
      '',
      CAVIARDAGE_PARAGRAPHES[2],
      '',
      '## Fichiers',
      '',
      '- `01-ecritures/justificatifs/<dossier de l’écriture>/` — pièces jointes à une écriture. ' +
        'Un sous-dossier `_obsoletes/` regroupe les pièces remplacées (traçabilité, à ne pas lire ' +
        'comme des pièces valides).',
      '- `02-remboursements/<dossier du remboursement>/` — feuille de remboursement ' +
        '(`feuille.pdf`, coordonnées bancaires masquées : cf. le paragraphe ci-dessus) et ' +
        'justificatifs des lignes de la demande.',
      '- `03-abandons/<id>/` — justificatifs d’un abandon de frais.',
      '- `05-depots-orphelins/<id>-<titre>/` — fichiers d’un dépôt rattaché à rien (ni écriture, ni ' +
        'remboursement).',
      '',
      'Pas de dossier dédié au rapprochement avec Comptaweb : le numéro de pièce, l’identifiant ' +
        'Comptaweb et le statut de miroir figurent déjà sur chaque ligne de ' +
        '`01-ecritures/ecritures.csv`, et les écarts éventuels sont listés dans les contrôles de ' +
        'cohérence ci-dessous.',
      '',
      '## Contrôles de cohérence',
      '',
      '```',
      formatRapportTexte(controles, bornes),
      '```',
      '',
    ].join('\n'),
    'utf-8',
  );

  // 5. index.html : page navigable hors-ligne, résumant tout ce qui
  //    précède. Générée en dernier — elle a besoin des dossiers de pièces
  //    (créés par les `telecharger*` ci-dessus) pour savoir lesquels lier.
  const sections: SectionIndex[] = await construireSectionsIndex({
    racine,
    ecrituresRows,
    remboursementsRows,
    abandonsRows,
    caisse,
    avancesCampRows,
    memoire,
    referentielsResume,
    controles,
  });
  await writeFile(
    join(racine, 'index.html'),
    genererIndexHtml({
      entete: {
        groupeNom,
        exercice,
        debut: bornes.debut,
        fin: bornes.fin,
        genereLe: new Date().toISOString().slice(0, 10),
        caviardage: CAVIARDAGE_PARAGRAPHES,
        avertissement: avertissementStore,
      },
      bornes,
      controles,
      sections,
    }),
    'utf-8',
  );

  console.log(`Dossier écrit dans ${racine}.`);
}

interface DonneesSectionsIndex {
  racine: string;
  ecrituresRows: Record<string, unknown>[];
  remboursementsRows: Record<string, unknown>[];
  abandonsRows: Record<string, unknown>[];
  caisse: DonneesCaisse;
  avancesCampRows: Record<string, unknown>[];
  memoire: DonneesMemoire;
  referentielsResume: { nom: string; lignes: number }[];
  controles: Controle[];
}

// Construit les données des sections d'index.html à partir de ce qui a
// déjà été écrit sur disque — aucune nouvelle requête BDD ici (les rows
// viennent des `ecrire*` déjà exécutés). Les liens vers un dossier de
// pièces sont validés par `dossierRelatifSiExiste` (vérité disque, pas
// déclarative) : un blob manquant peut faire qu'un dossier attendu n'a
// jamais été créé.
async function construireSectionsIndex(d: DonneesSectionsIndex): Promise<SectionIndex[]> {
  const blocEcritures: BlocTableau = {
    headers: [
      { label: 'Date' }, { label: 'Description' }, { label: 'Montant', align: 'right' },
      { label: 'Unité' }, { label: 'Catégorie' }, { label: 'Statut' },
    ],
    lignes: await Promise.all(d.ecrituresRows.map(async (r) => ({
      cellules: [
        String(r.date_ecriture ?? ''),
        String(r.description ?? ''),
        formatAmount(Number(r.amount_cents ?? 0)),
        String(r.unite ?? ''),
        String(r.categorie ?? ''),
        String(r.status ?? ''),
      ],
      dossierRelatif: await dossierRelatifSiExiste(d.racine, dossierParEcriture.get(String(r.id))),
    }))),
    videTexte: 'Aucune écriture pour cet exercice.',
  };

  const blocRemboursements: BlocTableau = {
    headers: [
      { label: 'Date' }, { label: 'Demandeur' }, { label: 'Montant', align: 'right' },
      { label: 'Statut' }, { label: 'Feuille' },
    ],
    lignes: await Promise.all(d.remboursementsRows.map(async (r) => {
      const relatif = `02-remboursements/${dossierRemboursement({
        id: String(r.id), demandeur: (r.demandeur as string | null) ?? null,
      })}`;
      return {
        cellules: [
          String(r.date_depense ?? (r.created_at ? String(r.created_at).slice(0, 10) : '')),
          String(r.demandeur ?? ''),
          formatAmount(Number(r.total_cents ?? 0)),
          String(r.status ?? ''),
          LIBELLE_ORIGINE_FEUILLE[r.feuille as OrigineFeuille],
        ],
        dossierRelatif: await dossierRelatifSiExiste(d.racine, relatif),
      };
    })),
    videTexte: 'Aucun remboursement pour cet exercice.',
  };

  const blocAbandons: BlocTableau = {
    headers: [
      { label: 'Date' }, { label: 'Donateur' }, { label: 'Montant', align: 'right' }, { label: 'Statut' },
    ],
    lignes: await Promise.all(d.abandonsRows.map(async (r) => ({
      cellules: [
        String(r.date_depense ?? ''),
        String(r.donateur ?? ''),
        formatAmount(Number(r.amount_cents ?? 0)),
        String(r.status ?? ''),
      ],
      dossierRelatif: await dossierRelatifSiExiste(d.racine, `03-abandons/${String(r.id)}`),
    }))),
    videTexte: 'Aucun abandon de frais pour cet exercice.',
  };

  const blocMouvements: BlocTableau = {
    titre: 'Mouvements de caisse',
    headers: [
      { label: 'Date' }, { label: 'Description' }, { label: 'Montant', align: 'right' },
      { label: 'Type' }, { label: 'Statut' },
    ],
    lignes: d.caisse.mouvements.map((r) => ({
      cellules: [
        String(r.date_mouvement ?? ''), String(r.description ?? ''),
        formatAmount(Number(r.amount_cents ?? 0)), String(r.type ?? ''), String(r.status ?? ''),
      ],
    })),
    videTexte: 'Aucun mouvement de caisse pour cet exercice.',
  };
  const blocDepotsEspeces: BlocTableau = {
    titre: 'Dépôts espèces',
    headers: [{ label: 'Date' }, { label: 'Montant', align: 'right' }, { label: 'Écriture liée' }],
    lignes: d.caisse.depotsEspeces.map((r) => ({
      cellules: [
        String(r.date_depot ?? ''), formatAmount(Number(r.total_amount_cents ?? 0)), String(r.ecriture_id ?? ''),
      ],
    })),
    videTexte: 'Aucun dépôt espèces pour cet exercice.',
  };
  const blocDepotsCheques: BlocTableau = {
    titre: 'Dépôts chèques',
    headers: [
      { label: 'Date' }, { label: 'Type' }, { label: 'Montant', align: 'right' }, { label: 'Statut confirmation' },
    ],
    lignes: d.caisse.depotsCheques.map((r) => ({
      cellules: [
        String(r.date_depot ?? ''), String(r.type_depot ?? ''),
        formatAmount(Number(r.total_amount_cents ?? 0)), String(r.confirmation_status ?? ''),
      ],
    })),
    videTexte: 'Aucun dépôt chèques pour cet exercice.',
  };
  const blocAvancesCamp: BlocTableau = {
    titre: 'Avances de camp',
    headers: [
      { label: 'Camp' }, { label: 'Bénéficiaire' }, { label: 'Versé', align: 'right' },
      { label: 'Rendu', align: 'right' }, { label: 'Statut' },
    ],
    lignes: d.avancesCampRows.map((r) => ({
      cellules: [
        String(r.camp ?? ''), String(r.beneficiaire ?? ''),
        formatAmount(Number(r.montant_cents ?? 0)),
        r.montant_rendu_cents != null ? formatAmount(Number(r.montant_rendu_cents)) : '',
        String(r.statut ?? ''),
      ],
    })),
    videTexte: 'Aucune avance de camp pour cet exercice.',
  };

  const orphelinsControle = d.controles.find((c) => c.cle === 'depot_orphelin');
  const blocOrphelins: BlocTableau = {
    headers: [{ label: 'Date' }, { label: 'Libellé' }, { label: 'Montant', align: 'right' }, { label: 'Statut' }],
    lignes: await Promise.all((orphelinsControle?.lignes ?? []).map(async (l) => ({
      cellules: [l.date ?? '', l.libelle, formatAmount(l.montantCents), l.detail ?? ''],
      dossierRelatif: await dossierRelatifSiExiste(d.racine, `05-depots-orphelins/${l.id}-${slug(l.libelle)}`),
    }))),
    videTexte: 'Aucun dépôt orphelin pour cet exercice.',
  };

  const blocReferentiels: BlocTableau = {
    headers: [{ label: 'Référentiel' }, { label: 'Lignes', align: 'right' }],
    lignes: d.referentielsResume.map((r) => ({ cellules: [r.nom, String(r.lignes)] })),
  };

  const blocNotes: BlocTableau = {
    titre: 'Notes',
    headers: [{ label: 'Topic' }, { label: 'Titre' }, { label: 'Créée le' }],
    lignes: d.memoire.notes.map((n) => ({
      cellules: [n.topic, n.title ?? '(sans titre)', n.created_at.slice(0, 10)],
    })),
    videTexte: 'Aucune note.',
  };
  const blocTodos: BlocTableau = {
    titre: 'Todos',
    headers: [{ label: 'Statut' }, { label: 'Titre' }, { label: 'Échéance' }],
    lignes: d.memoire.todos.map((t) => ({
      cellules: [t.status, t.title, t.due_date ?? ''],
    })),
    videTexte: 'Aucune todo.',
  };

  return [
    {
      id: '01-ecritures', titre: 'Écritures',
      fichiers: [{ nom: 'ecritures.csv', relatif: '01-ecritures/ecritures.csv' }],
      blocs: [blocEcritures],
    },
    {
      id: '02-remboursements', titre: 'Remboursements',
      fichiers: [
        { nom: 'remboursements.csv', relatif: '02-remboursements/remboursements.csv' },
        { nom: 'signatures.csv', relatif: '02-remboursements/signatures.csv' },
      ],
      blocs: [blocRemboursements],
    },
    {
      id: '03-abandons', titre: 'Abandons de frais',
      fichiers: [{ nom: 'abandons.csv', relatif: '03-abandons/abandons.csv' }],
      blocs: [blocAbandons],
    },
    {
      id: '04-caisse', titre: 'Caisse',
      fichiers: [
        { nom: 'mouvements.csv', relatif: '04-caisse/mouvements.csv' },
        { nom: 'depots-especes.csv', relatif: '04-caisse/depots-especes.csv' },
        { nom: 'depots-cheques.csv', relatif: '04-caisse/depots-cheques.csv' },
        { nom: 'avances-camp.csv', relatif: 'avances-camp.csv' },
      ],
      blocs: [blocMouvements, blocDepotsEspeces, blocDepotsCheques, blocAvancesCamp],
    },
    {
      id: '05-depots-orphelins', titre: 'Dépôts rattachés à rien',
      blocs: [blocOrphelins],
    },
    {
      id: '06-referentiels', titre: 'Référentiels',
      fichiers: d.referentielsResume.map((r) => ({ nom: `${r.nom}.csv`, relatif: `06-referentiels/${r.nom}.csv` })),
      blocs: [blocReferentiels],
    },
    {
      id: '07-memoire', titre: 'Mémoire (notes & todos)',
      fichiers: [
        { nom: 'notes.md', relatif: '07-memoire/notes.md' },
        { nom: 'todos.md', relatif: '07-memoire/todos.md' },
      ],
      blocs: [blocNotes, blocTodos],
    },
  ];
}

// Le `status` est une colonne à part entière du CSV : c'est ce qui permet à
// un lecteur de voir qu'une écriture n'était pas matérialisée dans Comptaweb
// au moment de l'archivage.
async function ecrireEcritures(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
  racine: string,
): Promise<Record<string, unknown>[]> {
  const rows = await db
    .prepare(
      `SELECT e.id, e.date_ecriture, e.type, e.description, e.amount_cents,
              u.code AS unite, c.name AS categorie, m.name AS mode_paiement,
              a.name AS activite, e.status, e.numero_piece,
              e.comptaweb_ecriture_id, e.justif_attendu, e.notes
         FROM ecritures e
         LEFT JOIN unites u ON u.id = e.unite_id
         LEFT JOIN categories c ON c.id = e.category_id
         LEFT JOIN modes_paiement m ON m.id = e.mode_paiement_id
         LEFT JOIN activites a ON a.id = e.activite_id
        WHERE e.group_id = ? AND e.date_ecriture >= ? AND e.date_ecriture <= ?
        ORDER BY e.date_ecriture, e.id`,
    )
    .all<Record<string, unknown>>(groupId, bornes.debut, bornes.fin);

  const headers = [
    'id', 'date', 'type', 'description', 'montant', 'unite', 'categorie',
    'mode_paiement', 'activite', 'statut', 'numero_piece', 'comptaweb_id',
    'justif_attendu', 'notes',
  ];
  await writeFile(
    join(racine, '01-ecritures', 'ecritures.csv'),
    buildCsv(headers, rows.map((r) => [
      r.id, r.date_ecriture, r.type, r.description,
      formatAmountCsv(Number(r.amount_cents ?? 0)),
      r.unite ?? '', r.categorie ?? '', r.mode_paiement ?? '', r.activite ?? '',
      r.status, r.numero_piece ?? '', r.comptaweb_ecriture_id ?? '',
      r.justif_attendu ? 'oui' : 'non', r.notes ?? '',
    ])),
    'utf-8',
  );

  return rows;
}

// Jamais `rib_texte`, `rib_file_path`, `edit_token`, `validate_token` : ce
// sont les colonnes que `caviardage.ts` retire des tables collectées via
// `collecterTable`, mais cette requête est écrite à la main et ne passe pas
// par ce filtre — elle ne doit donc jamais les sélectionner.
async function ecrireRemboursements(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
  racine: string,
): Promise<Record<string, unknown>[]> {
  const rows = await db
    .prepare(
      `SELECT r.id, r.demandeur, r.email, r.total_cents, r.date_depense, r.created_at,
              r.nature, u.code AS unite, r.status, r.date_paiement, r.ecriture_id
         FROM remboursements r
         LEFT JOIN unites u ON u.id = r.unite_id
        WHERE r.group_id = ?
          AND COALESCE(r.date_depense, r.created_at) >= ?
          AND COALESCE(r.date_depense, r.created_at) <= ?
        ORDER BY COALESCE(r.date_depense, r.created_at), r.id`,
    )
    .all<Record<string, unknown>>(groupId, bornes.debut, bornes.finInclusiveTs);
  for (const r of rows) r.feuille = await origineFeuille(groupId, String(r.id));

  const headers = [
    'id', 'demandeur', 'email', 'montant', 'date', 'nature', 'unite',
    'statut', 'date_paiement', 'ecriture_liee', 'feuille',
  ];
  await writeFile(
    join(racine, '02-remboursements', 'remboursements.csv'),
    buildCsv(headers, rows.map((r) => [
      r.id, r.demandeur, r.email ?? '',
      formatAmountCsv(Number(r.total_cents ?? 0)),
      r.date_depense ?? (r.created_at ? String(r.created_at).slice(0, 10) : ''),
      r.nature ?? '', r.unite ?? '', r.status, r.date_paiement ?? '',
      r.ecriture_id ?? '', r.feuille,
    ])),
    'utf-8',
  );

  await ecrireSignatures(db, groupId, 'remboursement', '02-remboursements', racine);

  return rows;
}

async function ecrireAbandons(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
  racine: string,
): Promise<Record<string, unknown>[]> {
  const rows = await db
    .prepare(
      `SELECT a.id, a.donateur, a.email, a.amount_cents, a.date_depense, a.nature,
              u.code AS unite, a.annee_fiscale, a.status, a.motif_refus,
              a.cerfa_emis, a.cerfa_emis_at, a.notes
         FROM abandons_frais a
         LEFT JOIN unites u ON u.id = a.unite_id
        WHERE a.group_id = ? AND a.date_depense >= ? AND a.date_depense <= ?
        ORDER BY a.date_depense, a.id`,
    )
    .all<Record<string, unknown>>(groupId, bornes.debut, bornes.fin);

  const headers = [
    'id', 'donateur', 'email', 'montant', 'date', 'nature', 'unite',
    'annee_fiscale', 'statut', 'motif_refus', 'cerfa_emis', 'cerfa_emis_le', 'notes',
  ];
  await writeFile(
    join(racine, '03-abandons', 'abandons.csv'),
    buildCsv(headers, rows.map((r) => [
      r.id, r.donateur, r.email ?? '',
      formatAmountCsv(Number(r.amount_cents ?? 0)),
      r.date_depense, r.nature, r.unite ?? '', r.annee_fiscale, r.status,
      r.motif_refus ?? '', r.cerfa_emis ? 'oui' : 'non', r.cerfa_emis_at ?? '', r.notes ?? '',
    ])),
    'utf-8',
  );

  // Pas de signatures.csv ici : aucun abandon n'est jamais signé
  // électroniquement dans Baloo (seule `document_type = 'remboursement'`
  // existe en base). Un fichier vide laisserait croire à des preuves
  // manquantes plutôt qu'à un process sans signature.

  return rows;
}

interface DonneesCaisse {
  mouvements: Record<string, unknown>[];
  depotsEspeces: Record<string, unknown>[];
  depotsCheques: Record<string, unknown>[];
}

async function ecrireCaisse(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
  racine: string,
): Promise<DonneesCaisse> {
  const mouvements = await db
    .prepare(
      `SELECT m.id, m.date_mouvement, m.description, m.amount_cents, m.type,
              m.numero_piece, m.status, u.code AS unite, a.name AS activite, m.notes
         FROM mouvements_caisse m
         LEFT JOIN unites u ON u.id = m.unite_id
         LEFT JOIN activites a ON a.id = m.activite_id
        WHERE m.group_id = ? AND m.date_mouvement >= ? AND m.date_mouvement <= ?
        ORDER BY m.date_mouvement, m.id`,
    )
    .all<Record<string, unknown>>(groupId, bornes.debut, bornes.fin);
  await writeFile(
    join(racine, '04-caisse', 'mouvements.csv'),
    buildCsv(
      ['id', 'date', 'description', 'montant', 'type', 'numero_piece', 'statut', 'unite', 'activite', 'notes'],
      mouvements.map((r) => [
        r.id, r.date_mouvement, r.description,
        formatAmountCsv(Number(r.amount_cents ?? 0)),
        r.type ?? '', r.numero_piece ?? '', r.status, r.unite ?? '', r.activite ?? '', r.notes ?? '',
      ]),
    ),
    'utf-8',
  );

  const depotsEspeces = await db
    .prepare(
      `SELECT id, date_depot, total_amount_cents, detail_billets, ecriture_id, notes
         FROM depots_especes
        WHERE group_id = ? AND date_depot >= ? AND date_depot <= ?
        ORDER BY date_depot, id`,
    )
    .all<Record<string, unknown>>(groupId, bornes.debut, bornes.fin);
  await writeFile(
    join(racine, '04-caisse', 'depots-especes.csv'),
    buildCsv(
      ['id', 'date', 'montant', 'detail_billets', 'ecriture_liee', 'notes'],
      depotsEspeces.map((r) => [
        r.id, r.date_depot, formatAmountCsv(Number(r.total_amount_cents ?? 0)),
        r.detail_billets ?? '', r.ecriture_id ?? '', r.notes ?? '',
      ]),
    ),
    'utf-8',
  );

  const depotsCheques = await db
    .prepare(
      `SELECT id, date_depot, type_depot, total_amount_cents, nombre_cheques,
              detail_cheques, confirmation_status, notes
         FROM depots_cheques
        WHERE group_id = ? AND date_depot >= ? AND date_depot <= ?
        ORDER BY date_depot, id`,
    )
    .all<Record<string, unknown>>(groupId, bornes.debut, bornes.fin);
  await writeFile(
    join(racine, '04-caisse', 'depots-cheques.csv'),
    buildCsv(
      ['id', 'date', 'type_depot', 'montant', 'nombre_cheques', 'detail_cheques', 'statut_confirmation', 'notes'],
      depotsCheques.map((r) => [
        r.id, r.date_depot, r.type_depot, formatAmountCsv(Number(r.total_amount_cents ?? 0)),
        r.nombre_cheques, r.detail_cheques ?? '', r.confirmation_status, r.notes ?? '',
      ]),
    ),
    'utf-8',
  );

  return { mouvements, depotsEspeces, depotsCheques };
}

// avances_camp porte sa propre colonne group_id (cf. camp-avances.ts) : la
// jointure vers camps ne sert qu'à afficher le nom du camp, pas à borner.
async function ecrireAvancesCamp(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
  racine: string,
): Promise<Record<string, unknown>[]> {
  const rows = await db
    .prepare(
      `SELECT av.id, c.name AS camp, av.beneficiaire, av.montant_cents,
              av.montant_rendu_cents, av.mode, av.statut, av.ecriture_id, av.notes
         FROM avances_camp av
         LEFT JOIN camps c ON c.id = av.camp_id
        WHERE av.group_id = ?
          AND COALESCE(av.date_versement, av.created_at) >= ?
          AND COALESCE(av.date_versement, av.created_at) <= ?
        ORDER BY COALESCE(av.date_versement, av.created_at), av.id`,
    )
    .all<Record<string, unknown>>(groupId, bornes.debut, bornes.finInclusiveTs);

  const headers = [
    'id', 'camp', 'beneficiaire', 'montant_verse', 'montant_rendu',
    'mode', 'statut', 'ecriture_liee', 'notes',
  ];
  await writeFile(
    join(racine, 'avances-camp.csv'),
    buildCsv(headers, rows.map((r) => [
      r.id, r.camp ?? '', r.beneficiaire,
      formatAmountCsv(Number(r.montant_cents ?? 0)),
      r.montant_rendu_cents != null ? formatAmountCsv(Number(r.montant_rendu_cents)) : '',
      r.mode, r.statut, r.ecriture_id ?? '', r.notes ?? '',
    ])),
    'utf-8',
  );

  return rows;
}

// La chaîne de signature est la valeur probante : sans elle, un PDF signé
// n'est qu'un PDF. Elle est donc exportée à côté des documents, pas
// seulement imprimée dans l'encart du PDF. `signer_email`, `ip` et
// `user_agent` sont exportées explicitement parce que ce sont elles qui
// rendent une signature électronique attribuable à quelqu'un — donc ce qui
// fait sa valeur probante, pas un détail technique accessoire. Une
// signature `superseded_at` non nulle est périmée (la demande a été éditée
// après validation) mais reste exportée comme trace d'audit — la colonne
// le dit explicitement.
async function ecrireSignatures(
  db: DbWrapper, groupId: string,
  documentType: 'remboursement' | 'abandon', dossier: string, racine: string,
) {
  const rows = await db
    .prepare(
      `SELECT s.* FROM signatures s
         JOIN ${documentType === 'remboursement' ? 'remboursements' : 'abandons_frais'} d
           ON d.id = s.document_id
        WHERE s.document_type = ? AND d.group_id = ?
        ORDER BY s.document_id, s.server_timestamp`,
    )
    .all<Record<string, unknown>>(documentType, groupId);
  const headers = rows.length > 0 ? Object.keys(rows[0]) : ['document_id'];
  await writeFile(
    join(racine, dossier, 'signatures.csv'),
    buildCsv(headers, rows.map((r) => headers.map((h) => r[h]))),
    'utf-8',
  );
}

interface DonneesMemoire {
  notes: { topic: string; title: string | null; content_md: string; created_at: string }[];
  todos: { title: string; description: string | null; status: string; due_date: string | null }[];
}

async function ecrireMemoire(db: DbWrapper, groupId: string, racine: string): Promise<DonneesMemoire> {
  const notes = await db
    .prepare(
      `SELECT topic, title, content_md, created_at
         FROM notes
        WHERE group_id = ?
        ORDER BY topic, created_at`,
    )
    .all<{ topic: string; title: string | null; content_md: string; created_at: string }>(groupId);
  const notesMd = [
    '# Notes',
    '',
    ...notes.flatMap((n) => [
      `## ${n.title ?? '(sans titre)'}`,
      '',
      `_${n.created_at.slice(0, 10)} · ${n.topic}_`,
      '',
      n.content_md,
      '',
    ]),
  ];
  if (notes.length === 0) notesMd.push('Aucune note.');
  await writeFile(join(racine, '07-memoire', 'notes.md'), notesMd.join('\n'), 'utf-8');

  const todos = await db
    .prepare(
      `SELECT title, description, status, due_date
         FROM todos
        WHERE group_id = ?
        ORDER BY status, due_date`,
    )
    .all<{ title: string; description: string | null; status: string; due_date: string | null }>(groupId);
  const todosMd = [
    '# Todos',
    '',
    ...todos.map((t) => {
      const coche = t.status === 'fait' ? 'x' : ' ';
      const echeance = t.due_date ? ` (échéance ${t.due_date})` : '';
      const description = t.description ? ` — ${t.description}` : '';
      return `- [${coche}] ${t.title}${echeance}${description}`;
    }),
  ];
  if (todos.length === 0) todosMd.push('Aucune todo.');
  await writeFile(join(racine, '07-memoire', 'todos.md'), todosMd.join('\n'), 'utf-8');

  return { notes, todos };
}

// Une requête jointe (écritures + justificatifs) plutôt qu'une requête par
// écriture : évite un aller-retour libsql remote par écriture, et l'ordre
// (date, id d'écriture, upload) suffit à rendre `dossierEcritureUnique`
// déterministe d'un run à l'autre (même exercice => même ordre => mêmes
// suffixes de collision).
async function telechargerJustificatifsEcritures(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
  racine: string,
  storage: Storage,
) {
  const rows = await db
    .prepare(
      `SELECT e.id AS ecriture_id, e.date_ecriture, e.numero_piece, e.description,
              j.id AS justif_id, j.file_path, j.original_filename, j.obsolete_at
         FROM ecritures e
         JOIN justificatifs j ON j.entity_type = 'ecriture' AND j.entity_id = e.id
        WHERE e.group_id = ? AND e.date_ecriture >= ? AND e.date_ecriture <= ?
        ORDER BY e.date_ecriture, e.id, j.uploaded_at`,
    )
    .all<{
      ecriture_id: string;
      date_ecriture: string | null;
      numero_piece: string | null;
      description: string | null;
      justif_id: string;
      file_path: string;
      original_filename: string | null;
      obsolete_at: string | null;
    }>(groupId, bornes.debut, bornes.fin);

  for (const r of rows) {
    const nomDossier = dossierEcritureUnique({
      id: r.ecriture_id, date_ecriture: r.date_ecriture,
      numero_piece: r.numero_piece, description: r.description,
    });
    const relatif = `01-ecritures/justificatifs/${nomDossier}`;
    dossierParEcriture.set(r.ecriture_id, relatif);
    const base = join(racine, relatif);
    const dossier = r.obsolete_at ? join(base, '_obsoletes') : base;
    await ecrireJustificatif(
      { id: r.justif_id, file_path: r.file_path, original_filename: r.original_filename },
      dossier, storage,
    );
  }
}

// Une pièce obsolète (`obsolete_at`) reste de la traçabilité, pas une pièce
// valide : même traitement `_obsoletes/` que pour les écritures, pour ne
// pas polluer la lecture courante d'un dossier de remboursement.
async function telechargerRemboursements(
  db: DbWrapper,
  groupId: string,
  remboursementsRows: Record<string, unknown>[],
  racine: string,
  storage: Storage,
) {
  for (const row of remboursementsRows) {
    const r = { id: String(row.id), demandeur: (row.demandeur as string | null) ?? null };
    const dossier = join(racine, '02-remboursements', dossierRemboursement(r));

    // La feuille stockée imprime en clair l'IBAN du demandeur, et l'archive
    // part vers un Drive partagé : on n'en copie jamais le blob. On écrit à
    // sa place la même feuille régénérée, coordonnées bancaires masquées
    // (`export/feuilles.ts`, tickets #43 et #208). Demande jamais signée =>
    // pas de `feuille.pdf`. Son nom est réservé AVANT les justificatifs : un
    // ticket uploadé sous le nom « feuille.pdf » sera suffixé, pas écrasé.
    try {
      const feuille = await feuilleArchiveMasquee(groupId, r.id);
      if (feuille) {
        nomsUtilises.set(dossier, new Set([...(nomsUtilises.get(dossier) ?? []), 'feuille.pdf']));
        await ecrireAtomique(join(dossier, 'feuille.pdf'), feuille.pdf);
        if (feuille.origine === 'reconstituee' && !feuille.empreinteConforme) {
          feuillesReconstitueesHorsEmpreinte.push(ligneControleRemboursement(
            row, 'le contenu actuel de la demande diffère de l’empreinte (data_hash) de ses signatures',
          ));
        }
      }
    } catch (err) {
      // Une feuille qui ne se régénère pas ne fait pas tomber l'export : elle
      // est consignée dans les contrôles du README (cf. `main`).
      feuillesEnEchec.push(ligneControleRemboursement(row, err instanceof Error ? err.message : String(err)));
    }

    const lignes = await db
      .prepare(
        `SELECT id, file_path, original_filename, obsolete_at
           FROM justificatifs
          WHERE group_id = ? AND entity_type = 'remboursement' AND entity_id = ?
          ORDER BY uploaded_at`,
      )
      .all<JustificatifRow>(groupId, r.id);
    for (const j of lignes) {
      await ecrireJustificatif(j, j.obsolete_at ? join(dossier, '_obsoletes') : dossier, storage);
    }
  }
}

async function telechargerAbandons(
  db: DbWrapper,
  groupId: string,
  bornes: BornesExercice,
  racine: string,
  storage: Storage,
) {
  const abandons = await db
    .prepare(
      `SELECT id FROM abandons_frais
        WHERE group_id = ? AND date_depense >= ? AND date_depense <= ?
        ORDER BY date_depense, id`,
    )
    .all<{ id: string }>(groupId, bornes.debut, bornes.fin);

  for (const a of abandons) {
    const dossier = join(racine, '03-abandons', a.id);
    const justifs = await db
      .prepare(
        `SELECT id, file_path, original_filename, obsolete_at
           FROM justificatifs
          WHERE group_id = ? AND entity_type = 'abandon' AND entity_id = ?
          ORDER BY uploaded_at`,
      )
      .all<JustificatifRow>(groupId, a.id);
    for (const j of justifs) {
      await ecrireJustificatif(j, j.obsolete_at ? join(dossier, '_obsoletes') : dossier, storage);
    }
  }
}

// Réutilise la liste déjà calculée par `controleDepotsOrphelins` (via
// `rapportControles`) plutôt que de refaire la même requête : `libelle`
// porte déjà le `titre` du dépôt.
async function telechargerDepotsOrphelins(
  db: DbWrapper,
  controles: Controle[],
  racine: string,
  groupId: string,
  storage: Storage,
) {
  const orphelins = controles.find((c) => c.cle === 'depot_orphelin');
  if (!orphelins) return;

  for (const o of orphelins.lignes) {
    const dossier = join(racine, '05-depots-orphelins', `${o.id}-${slug(o.libelle)}`);
    const fichiers = await db
      .prepare(
        `SELECT id, file_path, original_filename, obsolete_at
           FROM justificatifs
          WHERE group_id = ? AND entity_type = 'depot' AND entity_id = ?
          ORDER BY uploaded_at`,
      )
      .all<JustificatifRow>(groupId, o.id);
    for (const j of fichiers) {
      await ecrireJustificatif(j, j.obsolete_at ? join(dossier, '_obsoletes') : dossier, storage);
    }
  }
}

function ligneControleRemboursement(r: Record<string, unknown>, detail: string): LigneControle {
  return {
    id: String(r.id),
    date: (r.date_depense as string | null) ?? (r.created_at ? String(r.created_at).slice(0, 10) : null),
    libelle: String(r.demandeur ?? ''),
    montantCents: Number(r.total_cents ?? 0),
    detail,
  };
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
