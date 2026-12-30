import { getDb, type DbWrapper } from '../db';

let ensured = false;

// Définition canonique de la table `ecritures` dans sa **forme courante**
// (post-Task 5 du pivot miroir strict + MCP-first).
//
// Différences vs version historique :
//   - PAS de CHECK SQL sur `status` (validation côté code, cf. ADR-019
//     et AGENTS.md "CHECK SQL en général : à éviter pour les workflows").
//   - DEFAULT 'draft' (nouveau enum) au lieu de 'brouillon' (ancien).
//
// Le nouveau enum :
//   - draft         : préparation locale, jamais envoyé à CW
//   - pending_cw    : en cours d'envoi vers CW
//   - pending_sync  : envoyé à CW avec succès, attend la sync
//   - mirror        : synced, miroir CW propre
//   - divergent     : sync a détecté un écart
//
// Mapping migration anciens → nouveaux (cf. migrateEcrituresStatus) :
//   brouillon → draft ; valide → pending_sync ; saisie_comptaweb → mirror.
const ECRITURES_COLUMNS_DDL = `
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  unite_id TEXT REFERENCES unites(id),
  date_ecriture TEXT NOT NULL,
  description TEXT NOT NULL,
  amount_cents INTEGER NOT NULL,
  type TEXT NOT NULL CHECK(type IN ('depense', 'recette', 'transfert_interne')),
  -- Transfert interne (#51) : mode de transaction Comptaweb du transfert
  -- ('depot_especes' / 'retrait_especes' / 'transfert_especes'). Null pour
  -- une dépense ou une recette. Validé côté code (MODES_TRANSFERT).
  mode_transfert TEXT,
  category_id TEXT REFERENCES categories(id),
  mode_paiement_id TEXT REFERENCES modes_paiement(id),
  activite_id TEXT REFERENCES activites(id),
  carte_id TEXT REFERENCES cartes(id),
  numero_piece TEXT,
  -- Task 7 pivot miroir strict : numéro de pièce renvoyé par Comptaweb
  -- après création réussie via le scraper (POST /recettedepense/nouveau).
  -- Sert d identifiant de matching pour la sync incrémentale (Phase 2)
  -- qui promouvra pending_sync vers mirror quand elle retrouvera
  -- l écriture côté CW. Distinct de numero_piece (saisi par le user /
  -- contenu dans l import CSV) -- peut être identique en pratique mais
  -- sémantiquement différent : l un est input/import, l autre est output
  -- direct du scraper. Index dédié : idx_ecritures_cw_numero_piece.
  cw_numero_piece TEXT,
  -- Réconciliation (spec 2026-06-01) : hash stable des champs liste CW
  -- (date, montant, type, intitulé, n°pièce, mode, catégorie tiers).
  -- Permet l'enrichissement détail INCRÉMENTAL : on ne relit la page
  -- détail CW (activité / branche) que si la signature a changé.
  -- Nullable, renseignée par le cycle de réconciliation.
  cw_signature TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  justif_attendu INTEGER NOT NULL DEFAULT 1,
  comptaweb_synced INTEGER NOT NULL DEFAULT 0,
  ligne_bancaire_id INTEGER,
  ligne_bancaire_sous_index INTEGER,
  comptaweb_ecriture_id INTEGER,
  -- Multi-ventilation (S0, 2026-07-08) : relie N lignes ecritures d'une
  -- même pièce AVANT que comptaweb_ecriture_id soit connu. Nullable
  -- (mono-catégorie = null). Cf. doc/specs/2026-07-08-ecriture-multi-ventilation-design.md
  ventilation_group_id TEXT,
  -- Libellé bancaire BRUT figé à la génération d'un brouillon depuis une
  -- ligne bancaire (= description initiale, jamais réécrit). Sert à (a)
  -- détecter qu'un titre n'a pas encore été personnalisé (description ==
  -- libelle_origine → « à renommer »), (b) référence de rapprochement. Null
  -- pour les écritures saisies manuellement.
  libelle_origine TEXT,
  -- Catégorie tiers envoyée à Comptaweb (#189) : libellés des options du
  -- formulaire Comptaweb (« Boutique (scoutik) », « Echelon National »…),
  -- résolus en id à l envoi. Null = pas de choix (proposition par libellé
  -- bancaire, sinon « Autre : pas structure SGDF »).
  tiers_categ TEXT,
  tiers_structure TEXT,
  -- Fusion de brouillons (ticket #49) : sur un brouillon absorbé (status
  -- 'fusionne'), id de l écriture qui l a absorbé. Null sinon.
  fusionne_dans_id TEXT,
  -- Écriture annoncée avant sa ligne bancaire (ticket #70, brouillon créé
  -- par le MCP) : 1 tant qu elle attend sa ligne. Le scan des lignes
  -- bancaires la rattache à la ligne au lieu de créer un second brouillon,
  -- puis repasse le drapeau à 0. Null sinon.
  attend_ligne_bancaire INTEGER,
  notes TEXT,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
`;

// Liste explicite des colonnes copiées par la migration (utilisée dans
// INSERT INTO ... SELECT ...). DOIT correspondre aux colonnes définies
// dans `ECRITURES_COLUMNS_DDL`. Si on ajoute une colonne au CREATE TABLE
// par ailleurs (via ALTER TABLE ailleurs), pense à l'ajouter ici ET à
// vérifier qu'elle existe sur l'ancienne table avant migration (sinon
// SELECT plante).
const ECRITURES_COLUMNS_FOR_COPY = [
  'id',
  'group_id',
  'unite_id',
  'date_ecriture',
  'description',
  'amount_cents',
  'type',
  'category_id',
  'mode_paiement_id',
  'activite_id',
  'carte_id',
  'numero_piece',
  // status géré séparément via CASE WHEN pour le remap des valeurs
  // NB: cw_numero_piece et cw_signature sont ajoutés par ALTER (ensure*)
  // donc absents de l'ancienne table au moment d'une migration de statut.
  'justif_attendu',
  'comptaweb_synced',
  'ligne_bancaire_id',
  'ligne_bancaire_sous_index',
  'comptaweb_ecriture_id',
  'notes',
  'created_at',
  'updated_at',
] as const;

const ECRITURES_INDEXES_DDL = `
  CREATE INDEX IF NOT EXISTS idx_ecritures_group ON ecritures(group_id);
  CREATE INDEX IF NOT EXISTS idx_ecritures_unite ON ecritures(unite_id);
  CREATE INDEX IF NOT EXISTS idx_ecritures_date ON ecritures(date_ecriture);
  CREATE INDEX IF NOT EXISTS idx_ecritures_type ON ecritures(type);
  CREATE INDEX IF NOT EXISTS idx_ecritures_status ON ecritures(status);
  CREATE INDEX IF NOT EXISTS idx_ecritures_ligne_bancaire ON ecritures(ligne_bancaire_id, ligne_bancaire_sous_index);
  CREATE INDEX IF NOT EXISTS idx_ecritures_carte ON ecritures(carte_id);
  -- NB: idx_ecritures_cw_numero_piece est créé par ensureEcrituresCwNumeroPiece()
  -- APRÈS l'ALTER TABLE ADD COLUMN. Le mettre ici provoque un crash sur
  -- BDD existante (le CREATE TABLE IF NOT EXISTS est no-op et la colonne
  -- n'a pas encore été ajoutée). Cf. piège documenté dans web/AGENTS.md
  -- "CREATE INDEX doit venir APRÈS l'ALTER TABLE qui crée la colonne".
`;

/**
 * Migre la table `ecritures` du vieil enum statut (`brouillon` / `valide` /
 * `saisie_comptaweb`) vers le nouveau (`draft` / `pending_cw` /
 * `pending_sync` / `mirror` / `divergent`) ET retire la CHECK SQL qui
 * bloquait l'introduction de nouveaux statuts.
 *
 * Idempotent : détecte la présence de la CHECK ancienne dans
 * `sqlite_master` ; si elle n'est plus là, no-op.
 *
 * Préservation des données : INSERT recopie TOUTES les colonnes et
 * TOUTES les lignes (cf. règle CLAUDE.md "JAMAIS de DELETE"). Le DROP
 * + RENAME ne porte que sur la redéfinition de schéma.
 *
 * Exporté pour les tests (cf. business-schema-status-migration.test.ts).
 */
export async function migrateEcrituresStatus(db: DbWrapper): Promise<void> {
  const def = await db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ecritures'")
    .get<{ sql: string }>();

  if (!def?.sql) {
    // La table n'existe pas encore : rien à migrer.
    return;
  }

  // Détection : ancienne CHECK qui contraint `status` à
  // `brouillon` / `valide` / `saisie_comptaweb`. Match laxiste sur
  // 'saisie_comptaweb' qui est le marqueur le plus discriminant.
  const hasOldCheck =
    /CHECK\s*\(\s*status\s+IN\s*\([^)]*'saisie_comptaweb'/i.test(def.sql);
  if (!hasOldCheck) {
    return;
  }

  const copyCols = ECRITURES_COLUMNS_FOR_COPY.join(', ');
  // Remap des valeurs anciennes → nouvelles. Le CASE est exhaustif sur
  // les 3 valeurs autorisées par la vieille CHECK ; l'ELSE laisse passer
  // une éventuelle valeur inattendue plutôt que de la perdre (par ex.
  // une BDD bricolée à la main).
  const statusCase = `
    CASE status
      WHEN 'brouillon' THEN 'draft'
      WHEN 'valide' THEN 'pending_sync'
      WHEN 'saisie_comptaweb' THEN 'mirror'
      ELSE status
    END
  `;

  // PRAGMA foreign_keys OFF le temps du DROP+RENAME (pattern auth/schema.ts) :
  // les tables qui référencent ecritures(id) — remboursements, depots_*,
  // mouvements_caisse, depots_justificatifs, justificatifs — bloqueraient
  // le DROP sinon. On lit l'état initial pour le restaurer en finally
  // (au cas où l'appelant ait délibérément FK OFF — typique d'un test
  // isolé qui n'a pas créé les tables référencées).
  const fkRow = await db.prepare('PRAGMA foreign_keys').get<{ foreign_keys: number }>();
  const fkWasOn = (fkRow?.foreign_keys ?? 0) === 1;
  await db.exec('PRAGMA foreign_keys = OFF');
  try {
    await db.exec('DROP TABLE IF EXISTS ecritures_new');
    await db.exec(`
      CREATE TABLE ecritures_new (
        ${ECRITURES_COLUMNS_DDL}
      );
      INSERT INTO ecritures_new (${copyCols}, status)
        SELECT ${copyCols}, ${statusCase} FROM ecritures;
      DROP TABLE ecritures;
      ALTER TABLE ecritures_new RENAME TO ecritures;
    `);
    await db.exec(ECRITURES_INDEXES_DDL);
  } finally {
    if (fkWasOn) {
      await db.exec('PRAGMA foreign_keys = ON');
    }
  }
}

/**
 * Transfert interne (#51) : élargit la CHECK SQL de `ecritures.type` à
 * 'transfert_interne' et ajoute la colonne `mode_transfert`.
 *
 * #55 — JAMAIS de reconstruction de `ecritures` (CREATE ecritures_new +
 * DROP TABLE ecritures + RENAME) : sur libSQL distant, `PRAGMA foreign_keys
 * = OFF` envoyé à part n'a aucun effet (chaque appel peut partir sur une autre
 * connexion) ; le DROP de la table peuplée est refusé par les clés étrangères
 * de remboursements / depots_* / justificatifs… (panne prod du 2026-11-21).
 *
 * À la place, on remplace la seule colonne `type`, par ALTER, sans toucher aux
 * lignes ni aux clés (`id` reste en place, aucune FK n'est vérifiée) :
 *   1. ADD COLUMN type_v51 avec la CHECK élargie ;
 *   2. UPDATE type_v51 = type (même ligne, rien d'autre ne bouge) ;
 *   3. DROP des index qui portent sur `type` (DROP COLUMN les refuse) ;
 *   4. DROP COLUMN type, puis RENAME COLUMN type_v51 TO type ;
 *   5. ADD COLUMN mode_transfert s'il manque ; recréation des index de l'étape 3.
 * Le tout part en UN SEUL `exec` encadré par BEGIN/COMMIT : une seule requête,
 * donc une seule connexion même en distant, et atomique — si une étape échoue,
 * la transaction est annulée (libsql local : ROLLBACK de `executeMultiple` ;
 * distant : fermeture du flux) et la table reste telle qu'avant.
 *
 * ADD COLUMN NOT NULL exige un DEFAULT : `type` y gagne DEFAULT 'depense',
 * inatteignable en pratique (tous les INSERT du code fournissent `type`).
 *
 * Une `ecritures_new` laissée par les tentatives échouées de l'ancienne
 * migration est d'abord retirée (cf. `retirerEcrituresNewOrpheline`).
 *
 * Idempotente : no-op si la CHECK accepte déjà 'transfert_interne' ; dans ce
 * cas, ajoute seulement `mode_transfert` par ALTER s'il manque.
 * Exportée pour les tests.
 */
export async function migrateEcrituresTransfertInterne(db: DbWrapper): Promise<void> {
  const def = await db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='ecritures'")
    .get<{ sql: string }>();
  if (!def?.sql) return; // table pas encore créée (BDD vierge : CREATE l'inclut)

  await retirerEcrituresNewOrpheline(db);

  const cols = await db.prepare('PRAGMA table_info(ecritures)').all<{ name: string }>();
  const ajoutModeTransfert = cols.some((c) => c.name === 'mode_transfert')
    ? ''
    : 'ALTER TABLE ecritures ADD COLUMN mode_transfert TEXT;';

  const checkSansTransfert =
    /CHECK\s*\(\s*type\s+IN\s*\(/i.test(def.sql) && !def.sql.includes("'transfert_interne'");
  if (!checkSansTransfert) {
    if (ajoutModeTransfert) await db.exec(ajoutModeTransfert);
    return;
  }

  // Index (explicites) qui portent sur `type` : à retirer avant DROP COLUMN,
  // recréés à l'identique (leur SQL d'origine) une fois la colonne renommée.
  const indexes = await db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='ecritures' AND sql IS NOT NULL")
    .all<{ name: string; sql: string }>();
  const surType: { name: string; sql: string }[] = [];
  for (const idx of indexes) {
    const info = await db.prepare(`PRAGMA index_info("${idx.name}")`).all<{ name: string | null }>();
    if (info.some((c) => c.name === 'type')) surType.push(idx);
  }
  // Index canoniques d'écritures (comme l'ancienne reconstruction les
  // reposait), en IF NOT EXISTS, pour ceux dont les colonnes existent.
  const presentes = new Set([...cols.map((c) => c.name), 'mode_transfert']);
  const canoniques = [
    ...`${ECRITURES_INDEXES_DDL}
      CREATE INDEX IF NOT EXISTS idx_ecritures_cw_numero_piece ON ecritures(cw_numero_piece);
      CREATE INDEX IF NOT EXISTS idx_ecritures_ventilation_group ON ecritures(ventilation_group_id);
    `.matchAll(/CREATE INDEX IF NOT EXISTS \w+ ON ecritures\(([^)]+)\);/g),
  ]
    .filter((m) => m[1].split(',').every((c) => presentes.has(c.trim())))
    .map((m) => m[0]);

  await db.exec(`
    BEGIN;
    ALTER TABLE ecritures ADD COLUMN type_v51 TEXT NOT NULL DEFAULT 'depense'
      CHECK(type_v51 IN ('depense', 'recette', 'transfert_interne'));
    UPDATE ecritures SET type_v51 = type;
    ${surType.map((i) => `DROP INDEX "${i.name}";`).join('\n')}
    ALTER TABLE ecritures DROP COLUMN type;
    ALTER TABLE ecritures RENAME COLUMN type_v51 TO type;
    ${ajoutModeTransfert}
    ${surType.map((i) => `${i.sql};`).join('\n')}
    ${canoniques.join('\n')}
    COMMIT;
  `);
}

/**
 * #55 — Les tentatives échouées de l'ancienne migration (reconstruction) ont
 * laissé une table `ecritures_new` en production. On la retire seulement si
 * c'est sans risque :
 *   - aucune table ne la référence par clé étrangère ;
 *   - chacune de ses lignes a son `id` dans `ecritures` (simple copie : rien
 *     qui n'existerait que là).
 * Sinon on la laisse en place (avertissement en log) : jamais de donnée perdue.
 */
async function retirerEcrituresNewOrpheline(db: DbWrapper): Promise<void> {
  const reste = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='ecritures_new'")
    .get<{ name: string }>();
  if (!reste) return;

  const tables = await db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
    .all<{ name: string }>();
  for (const { name } of tables) {
    const fks = await db.prepare(`PRAGMA foreign_key_list("${name}")`).all<{ table: string }>();
    if (fks.some((f) => f.table === 'ecritures_new')) {
      console.warn(`[business-schema] ecritures_new conservée : la table ${name} la référence.`);
      return;
    }
  }

  const colsNew = await db.prepare('PRAGMA table_info(ecritures_new)').all<{ name: string }>();
  const absentes = colsNew.some((c) => c.name === 'id')
    ? await db
        .prepare(
          'SELECT COUNT(*) AS n FROM ecritures_new n WHERE NOT EXISTS (SELECT 1 FROM ecritures e WHERE e.id = n.id)',
        )
        .get<{ n: number }>()
    : await db.prepare('SELECT COUNT(*) AS n FROM ecritures_new').get<{ n: number }>();
  if ((absentes?.n ?? 0) > 0) {
    console.warn(`[business-schema] ecritures_new conservée : ${absentes?.n} ligne(s) absente(s) de ecritures.`);
    return;
  }

  await db.exec('DROP TABLE ecritures_new');
}

// Schéma des tables métier (référentiels, annuaire, ecritures,
// remboursements, etc.) dans leur forme **courante** : on intègre
// directement les colonnes qui ont été ajoutées par ALTER TABLE au fil
// des chantiers, et on omet les CHECK qui ont été retirées (cf. ADR-019
// pour `users.role`, refonte rembs P2-workflows pour `remboursements.
// status`).
//
// Idempotent : tous les CREATE sont en `IF NOT EXISTS`. Sur la BDD
// prod existante, l'appel est un no-op. Sur une BDD vierge (premier
// déploiement, environnement de test, futur 2e groupe), c'est ce qui
// fait exister les tables — l'ancien `compta/src/schema.sql` a été
// supprimé au chantier 6 sans être ré-introduit côté web.
//
// Les tables d'auth (sessions, verification_tokens, signin_attempts,
// api_tokens) et les tables ajoutées tardivement (remboursement_lignes,
// signatures) restent gérées par `auth/schema.ts` — pour ne pas
// dupliquer ; cette fonction est appelée en amont.
export async function ensureBusinessSchema(): Promise<void> {
  if (ensured) return;
  const db = getDb();

  await db.exec(`
    -- ============ Référentiels =================================
    CREATE TABLE IF NOT EXISTS categories (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'les_deux' CHECK(type IN ('depense', 'recette', 'les_deux')),
      comptaweb_nature TEXT,
      comptaweb_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS modes_paiement (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      comptaweb_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- unites = vraies unités SGDF du groupe (1 ligne Comptaweb "branche/
    -- projet" = 1 unité). Plusieurs unités peuvent partager la même
    -- branche d'âge (ex: 2 groupes de Louveteaux LJ-1 et LJ-2 sont 2
    -- unités distinctes mais même branche LJ).
    -- La colonne 'branche' (FA / LJ / SG / PC / CO / AD / AJ) est ajoutée
    -- par auth/schema.ts via ALTER (le CREATE TABLE IF NOT EXISTS étant
    -- un no-op sur les BDDs déjà déployées).
    CREATE TABLE IF NOT EXISTS unites (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      code TEXT NOT NULL,
      name TEXT NOT NULL,
      comptaweb_id INTEGER,
      couleur TEXT,
      branche TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS activites (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      name TEXT NOT NULL,
      comptaweb_id INTEGER,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- IDs Comptaweb des unites et activites PAR EXERCICE (ADR-041) : Comptaweb
    -- les renumérote à chaque exercice. kind = 'unite' ou 'activite',
    -- exercice = '2026-2027'. C'est l'ID à envoyer pour une écriture de cet
    -- exercice ; unites.comptaweb_id n'est que le dernier ID vu.
    CREATE TABLE IF NOT EXISTS referentiels_cw_exercice (
      kind TEXT NOT NULL,
      local_id TEXT NOT NULL,
      exercice TEXT NOT NULL,
      group_id TEXT NOT NULL,
      comptaweb_id INTEGER NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (kind, local_id, exercice)
    );

    CREATE TABLE IF NOT EXISTS cartes (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('cb', 'procurement')),
      porteur TEXT NOT NULL,
      comptaweb_id INTEGER,
      code_externe TEXT,
      statut TEXT NOT NULL DEFAULT 'active' CHECK(statut IN ('active', 'ancienne')),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_cartes_group ON cartes(group_id);
    CREATE INDEX IF NOT EXISTS idx_cartes_comptaweb ON cartes(comptaweb_id);
    CREATE INDEX IF NOT EXISTS idx_cartes_code ON cartes(code_externe);

    -- ============ Annuaire ====================================
    CREATE TABLE IF NOT EXISTS groupes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      nom TEXT NOT NULL,
      territoire TEXT,
      adresse TEXT,
      email_contact TEXT,
      iban_principal TEXT,
      notes TEXT,
      dernier_exercice_clos TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS personnes (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      prenom TEXT NOT NULL,
      nom TEXT,
      email TEXT,
      telephone TEXT,
      role_groupe TEXT,
      unite_id TEXT REFERENCES unites(id),
      statut TEXT NOT NULL DEFAULT 'actif' CHECK(statut IN ('actif', 'ancien', 'inactif')),
      depuis TEXT,
      jusqu_a TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_personnes_group ON personnes(group_id);
    CREATE INDEX IF NOT EXISTS idx_personnes_unite ON personnes(unite_id);
    CREATE INDEX IF NOT EXISTS idx_personnes_role ON personnes(role_groupe);

    -- users : pas de CHECK sur \`role\` (cf. ADR-019, validation en code).
    -- email_verified inclus directement (était un ALTER post-MVP).
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      person_id TEXT REFERENCES personnes(id),
      email TEXT NOT NULL,
      nom_affichage TEXT,
      role TEXT NOT NULL,
      scope_unite_id TEXT REFERENCES unites(id),
      statut TEXT NOT NULL DEFAULT 'actif' CHECK(statut IN ('actif', 'suspendu', 'invite', 'ancien')),
      email_verified TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE(group_id, email)
    );
    CREATE INDEX IF NOT EXISTS idx_users_group ON users(group_id);
    CREATE INDEX IF NOT EXISTS idx_users_person ON users(person_id);

    -- user_unites : périmètre d'un chef, N unités par user (source de vérité
    -- du scope). Aucune ligne = vue globale (tresorier/RG). Remplace le
    -- mono-champ users.scope_unite_id (conservé, backfillé, mais plus lu pour
    -- le filtrage). Cf. auth/schema.ts pour la migration + backfill.
    CREATE TABLE IF NOT EXISTS user_unites (
      user_id TEXT NOT NULL REFERENCES users(id),
      unite_id TEXT NOT NULL REFERENCES unites(id),
      PRIMARY KEY (user_id, unite_id)
    );
    CREATE INDEX IF NOT EXISTS idx_user_unites_user ON user_unites(user_id);

    -- ============ Métier ======================================
    -- ecritures : colonnes étendues (justif_attendu, ligne_bancaire_*,
    -- comptaweb_ecriture_id, carte_id) intégrées en CREATE.
    --
    -- Task 5 du pivot miroir strict : pas de CHECK sur status (workflow
    -- validé côté code), enum draft/pending_cw/pending_sync/mirror/divergent.
    -- DDL canonique dans ECRITURES_COLUMNS_DDL (réutilisé par la
    -- migration). Pour les BDDs vierges, ce CREATE applique direct la
    -- forme courante ; pour les BDDs existantes (ancienne CHECK), c'est
    -- migrateEcrituresStatus() ci-dessous qui prend le relais.
    CREATE TABLE IF NOT EXISTS ecritures (
      ${ECRITURES_COLUMNS_DDL}
    );
    ${ECRITURES_INDEXES_DDL}

    -- remboursements : version moderne (P2-workflows 2-bis), pas de
    -- CHECK sur \`status\`, champs valdesous (prenom/nom/email/rib_*),
    -- total_cents, motif_refus, edit_token, validate_token,
    -- submitted_by_user_id.
    CREATE TABLE IF NOT EXISTS remboursements (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      demandeur TEXT NOT NULL,
      prenom TEXT,
      nom TEXT,
      email TEXT,
      rib_texte TEXT,
      rib_file_path TEXT,
      amount_cents INTEGER NOT NULL DEFAULT 0,
      total_cents INTEGER NOT NULL DEFAULT 0,
      date_depense TEXT,
      nature TEXT,
      unite_id TEXT REFERENCES unites(id),
      justificatif_status TEXT NOT NULL DEFAULT 'en_attente',
      status TEXT NOT NULL DEFAULT 'a_traiter',
      motif_refus TEXT,
      date_paiement TEXT,
      mode_paiement_id TEXT REFERENCES modes_paiement(id),
      comptaweb_synced INTEGER NOT NULL DEFAULT 0,
      ecriture_id TEXT REFERENCES ecritures(id),
      notes TEXT,
      submitted_by_user_id TEXT REFERENCES users(id),
      edit_token TEXT,
      validate_token TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_rbt_group ON remboursements(group_id);
    CREATE INDEX IF NOT EXISTS idx_rbt_status ON remboursements(status);
    CREATE INDEX IF NOT EXISTS idx_rbt_demandeur ON remboursements(demandeur);
    CREATE INDEX IF NOT EXISTS idx_rbt_edit_token ON remboursements(edit_token);
    CREATE INDEX IF NOT EXISTS idx_rbt_validate_token ON remboursements(validate_token);
    -- Historique d'un remboursement (#150) : refus (avec son motif) et
    -- resoumission. Jamais effacé : motif_refus ne garde que le dernier refus.
    CREATE TABLE IF NOT EXISTS remboursements_historique (
      id TEXT PRIMARY KEY,
      remboursement_id TEXT NOT NULL REFERENCES remboursements(id),
      evenement TEXT NOT NULL,
      motif TEXT,
      acteur_user_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_remboursements_historique_rbt ON remboursements_historique(remboursement_id);

    -- abandons_frais : avec submitted_by_user_id, status (workflow
    -- a_traiter / valide / envoye_national + refuse), motif_refus,
    -- prenom + nom + email pour identifier le donateur. Le champ
    -- donateur reste rempli pour rétrocompat.
    CREATE TABLE IF NOT EXISTS abandons_frais (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      donateur TEXT NOT NULL,
      prenom TEXT,
      nom TEXT,
      email TEXT,
      amount_cents INTEGER NOT NULL,
      date_depense TEXT NOT NULL,
      nature TEXT NOT NULL,
      unite_id TEXT REFERENCES unites(id),
      annee_fiscale TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'a_traiter',
      motif_refus TEXT,
      sent_to_national_at TEXT,
      cerfa_emis INTEGER NOT NULL DEFAULT 0,
      cerfa_emis_at TEXT,
      notes TEXT,
      submitted_by_user_id TEXT REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_abandons_group ON abandons_frais(group_id);
    CREATE INDEX IF NOT EXISTS idx_abandons_annee ON abandons_frais(annee_fiscale);
    -- Historique d'un abandon (#145) : refus (avec son motif), réouverture,
    -- resoumission. Jamais effacé : un abandon resoumis garde son refus.
    CREATE TABLE IF NOT EXISTS abandons_historique (
      id TEXT PRIMARY KEY,
      abandon_id TEXT NOT NULL REFERENCES abandons_frais(id),
      evenement TEXT NOT NULL,
      motif TEXT,
      acteur_user_id TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_abandons_historique_abandon ON abandons_historique(abandon_id);
    -- idx_abandons_status est créé dans auth/schema.ts APRÈS l ALTER
    -- TABLE qui ajoute la colonne status aux BDDs existantes : sinon
    -- ce CREATE INDEX plante sur les BDDs pré-migration (CREATE TABLE
    -- IF NOT EXISTS étant un no-op, la colonne n est pas encore là).

    -- mouvements_caisse : avec unite_id, activite_id, et workflow espèces
    -- intégré (type, numero_piece, status, depot_id pour les sorties qui
    -- sont des dépôts en banque). Pas de CHECK sur status (cf. AGENTS.md).
    CREATE TABLE IF NOT EXISTS mouvements_caisse (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      date_mouvement TEXT NOT NULL,
      description TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      type TEXT,
      numero_piece TEXT,
      status TEXT NOT NULL DEFAULT 'saisi',
      depot_id TEXT,
      airtable_id TEXT,
      comptaweb_ecriture_id INTEGER,
      archived_at TEXT,
      solde_apres_cents INTEGER,
      unite_id TEXT REFERENCES unites(id),
      activite_id TEXT REFERENCES activites(id),
      category_id TEXT REFERENCES categories(id),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_mvt_caisse_group ON mouvements_caisse(group_id);
    -- Les index sur status/depot_id/airtable_id sont créés dans
    -- auth/schema.ts APRÈS l'ALTER TABLE qui ajoute ces colonnes
    -- (cf. AGENTS.md : CREATE TABLE IF NOT EXISTS = no-op sur BDD
    -- existante, donc les nouvelles colonnes ne sont pas créées par ce
    -- bloc — le CREATE INDEX planterait sur "no such column").

    -- depots_especes : transfert d'espèces caisse → banque. Symétrique
    -- de depots_cheques. Lien vers l'écriture banque correspondante
    -- (rapprochement Comptaweb).
    CREATE TABLE IF NOT EXISTS depots_especes (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      date_depot TEXT NOT NULL,
      total_amount_cents INTEGER NOT NULL,
      detail_billets TEXT,
      ecriture_id TEXT REFERENCES ecritures(id),
      airtable_id TEXT,
      notes TEXT,
      archived_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_depots_especes_group ON depots_especes(group_id);
    CREATE INDEX IF NOT EXISTS idx_depots_especes_ecriture ON depots_especes(ecriture_id);
    CREATE INDEX IF NOT EXISTS idx_depots_especes_airtable ON depots_especes(airtable_id);

    CREATE TABLE IF NOT EXISTS depots_cheques (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      date_depot TEXT NOT NULL,
      type_depot TEXT NOT NULL CHECK(type_depot IN ('banque', 'ancv')),
      total_amount_cents INTEGER NOT NULL,
      nombre_cheques INTEGER NOT NULL DEFAULT 1,
      detail_cheques TEXT,
      confirmation_status TEXT NOT NULL DEFAULT 'en_attente' CHECK(confirmation_status IN ('en_attente', 'confirme')),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    -- depots_justificatifs : workflow chantier 1 (un user dépose un
    -- justif libre, le tresorier le rapproche d'une écriture).
    -- Statut sans CHECK SQL (workflow validé côté code, cf. ADR-019/022).
    -- Présence ici (et pas seulement en lazy-init dans services/depots.ts)
    -- pour que nextId('DEP') puisse interroger la table dès le boot.
    CREATE TABLE IF NOT EXISTS depots_justificatifs (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      submitted_by_user_id TEXT NOT NULL REFERENCES users(id),
      titre TEXT NOT NULL,
      description TEXT,
      category_id TEXT REFERENCES categories(id),
      unite_id TEXT REFERENCES unites(id),
      amount_cents INTEGER,
      date_estimee TEXT,
      carte_id TEXT REFERENCES cartes(id),
      statut TEXT NOT NULL DEFAULT 'a_traiter',
      ecriture_id TEXT REFERENCES ecritures(id),
      remboursement_id TEXT REFERENCES remboursements(id),
      motif_rejet TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_depots_group_statut ON depots_justificatifs(group_id, statut);
    CREATE INDEX IF NOT EXISTS idx_depots_submitter ON depots_justificatifs(submitted_by_user_id);

    -- Journal d'erreurs applicatives. Alimenté par logError() en
    -- fire-and-forget : si la BDD plante, l'erreur est juste loguée
    -- en console (pas de récursion). Page admin /admin/errors pour
    -- consulter sans avoir à passer par les logs Vercel.
    CREATE TABLE IF NOT EXISTS error_log (
      id TEXT PRIMARY KEY,
      mod TEXT NOT NULL,
      message TEXT NOT NULL,
      error_name TEXT,
      stack TEXT,
      data_json TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      resolved_at TEXT,
      resolved_by TEXT REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_error_log_created ON error_log(created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_error_log_unresolved ON error_log(resolved_at)
      WHERE resolved_at IS NULL;
    CREATE INDEX IF NOT EXISTS idx_error_log_mod ON error_log(mod);

    CREATE TABLE IF NOT EXISTS justificatifs (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      mime_type TEXT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      uploaded_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_just_entity ON justificatifs(entity_type, entity_id);

    -- justificatifs_televersements : fichiers envoyés directement du
    -- navigateur vers Vercel Blob (ticket #28), pas encore rattachés à une
    -- pièce. Inscrits par le callback onUploadCompleted en prod (fiable,
    -- non falsifiable par le client), par le serveur au submit hors prod.
    -- Le submit du formulaire rattache (justificatif_id) : un
    -- téléversement ne sert qu'une fois. entity_type / entity_id = cible
    -- du PREMIER rattachement, figée (la ligne justificatifs peut être
    -- re-pointée ensuite, ex. dépôt → écriture) : c'est l'équivalent du
    -- préfixe de chemin 'depot/<id>/' des fichiers envoyés par le serveur.
    -- Rien n'est supprimé : un téléversement jamais rattaché reste une trace.
    CREATE TABLE IF NOT EXISTS justificatifs_televersements (
      pathname TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      mime_type TEXT,
      size_bytes INTEGER,
      source TEXT NOT NULL,
      created_at TEXT NOT NULL,
      justificatif_id TEXT,
      claimed_at TEXT,
      entity_type TEXT,
      entity_id TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_just_televersements_group ON justificatifs_televersements(group_id, user_id);
    CREATE INDEX IF NOT EXISTS idx_just_televersements_entity ON justificatifs_televersements(entity_type, entity_id);

    -- ============ Mémoire ====================================
    CREATE TABLE IF NOT EXISTS notes (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      user_id TEXT REFERENCES users(id),
      topic TEXT NOT NULL,
      title TEXT,
      content_md TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_notes_group ON notes(group_id);
    CREATE INDEX IF NOT EXISTS idx_notes_topic ON notes(group_id, topic);

    CREATE TABLE IF NOT EXISTS todos (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      user_id TEXT REFERENCES users(id),
      title TEXT NOT NULL,
      description TEXT,
      status TEXT NOT NULL DEFAULT 'en_cours' CHECK(status IN ('en_cours', 'bientot', 'fait', 'annule', 'recurrent')),
      due_date TEXT,
      completed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_todos_group ON todos(group_id);
    CREATE INDEX IF NOT EXISTS idx_todos_status ON todos(status);
    CREATE INDEX IF NOT EXISTS idx_todos_due ON todos(due_date);

    -- ============ Comptes & budgets ==========================
    CREATE TABLE IF NOT EXISTS comptes_bancaires (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      code TEXT NOT NULL,
      nom TEXT NOT NULL,
      banque TEXT,
      iban TEXT,
      bic TEXT,
      type_compte TEXT CHECK(type_compte IN ('courant', 'livret', 'caisse', 'autre')),
      comptaweb_id INTEGER,
      statut TEXT NOT NULL DEFAULT 'actif' CHECK(statut IN ('actif', 'ferme')),
      ouvert_le TEXT,
      ferme_le TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_comptes_group ON comptes_bancaires(group_id);

    CREATE TABLE IF NOT EXISTS budgets (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      saison TEXT NOT NULL,
      statut TEXT NOT NULL DEFAULT 'projet' CHECK(statut IN ('projet', 'vote', 'cloture')),
      vote_le TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      UNIQUE(group_id, saison)
    );

    CREATE TABLE IF NOT EXISTS budget_lignes (
      id TEXT PRIMARY KEY,
      budget_id TEXT NOT NULL REFERENCES budgets(id),
      unite_id TEXT REFERENCES unites(id),
      category_id TEXT REFERENCES categories(id),
      activite_id TEXT REFERENCES activites(id),
      libelle TEXT NOT NULL,
      type TEXT NOT NULL CHECK(type IN ('depense', 'recette')),
      amount_cents INTEGER NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_budget_lignes_budget ON budget_lignes(budget_id);
    CREATE INDEX IF NOT EXISTS idx_budget_lignes_unite ON budget_lignes(unite_id);
    -- idx_budget_lignes_activite est créé dans auth/schema.ts APRÈS l'ALTER
    -- TABLE qui ajoute activite_id aux BDDs existantes (cf. AGENTS.md :
    -- CREATE TABLE IF NOT EXISTS = no-op sur BDD existante).

    -- ============ Répartitions entre unités (phase 3) ===========
    -- Mouvement Baloo-only qui déplace un montant d'une unité source
    -- vers une unité cible. NULL côté source ou cible = "Groupe"
    -- (pot commun). Pas de flux Comptaweb.
    -- Validation source != cible côté code (pas de CHECK SQL —
    -- cf. ADR-019 et convention 'workflow en code, pas en BDD').
    CREATE TABLE IF NOT EXISTS repartitions_unites (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      date_repartition TEXT NOT NULL,
      saison TEXT NOT NULL,
      montant_cents INTEGER NOT NULL,
      unite_source_id TEXT REFERENCES unites(id),
      unite_cible_id TEXT REFERENCES unites(id),
      libelle TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_repartitions_group_saison ON repartitions_unites(group_id, saison);
    CREATE INDEX IF NOT EXISTS idx_repartitions_source ON repartitions_unites(unite_source_id);
    CREATE INDEX IF NOT EXISTS idx_repartitions_cible ON repartitions_unites(unite_cible_id);

    -- ============ Comptaweb (import / rapprochement) =========
    CREATE TABLE IF NOT EXISTS comptaweb_imports (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      import_date TEXT NOT NULL,
      source_file TEXT NOT NULL,
      row_count INTEGER NOT NULL,
      total_depenses_cents INTEGER,
      total_recettes_cents INTEGER,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS comptaweb_lignes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      import_id TEXT NOT NULL REFERENCES comptaweb_imports(id),
      date_ecriture TEXT,
      intitule TEXT,
      depense_cents INTEGER,
      recette_cents INTEGER,
      mode_transaction TEXT,
      type_ligne TEXT,
      nature TEXT,
      activite TEXT,
      branche TEXT,
      numero_piece TEXT,
      raw_data TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cwl_import ON comptaweb_lignes(import_id);

    -- ============ OAuth 2.0 Authorization Server (RFC 6749 + PKCE) ==
    -- Spec de reference : doc/plans/2026-05-12-mcp-http-oauth-design.md
    -- Tokens stockes en hash SHA-256 en BDD (jamais en clair).
    -- Pas de CHECK SQL sur les colonnes de workflow (doctrine ADR-019).

    CREATE TABLE IF NOT EXISTS oauth_clients (
      id TEXT PRIMARY KEY,
      client_id TEXT NOT NULL UNIQUE,
      client_name TEXT NOT NULL,
      redirect_uris TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      last_used_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_clients_client_id ON oauth_clients(client_id);

    CREATE TABLE IF NOT EXISTS oauth_authorization_codes (
      code_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      code_challenge TEXT NOT NULL,
      code_challenge_method TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS oauth_access_tokens (
      token_hash TEXT PRIMARY KEY,
      client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      last_used_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_access_tokens_user ON oauth_access_tokens(user_id);

    -- Refresh tokens (#128) : rotatifs, un par échange. family_id relie toute
    -- la chaîne d'une connexion ; access_token_hash = l'access token émis avec.
    CREATE TABLE IF NOT EXISTS oauth_refresh_tokens (
      token_hash TEXT PRIMARY KEY,
      family_id TEXT NOT NULL,
      client_id TEXT NOT NULL REFERENCES oauth_clients(client_id),
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL,
      access_token_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used_at TEXT,
      revoked_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_family ON oauth_refresh_tokens(family_id);
    CREATE INDEX IF NOT EXISTS idx_oauth_refresh_tokens_access ON oauth_refresh_tokens(access_token_hash);
  `);

  // Task 1 Phase 2 : table d'audit `sync_runs` pour le sync incrémental
  // Comptaweb (cf. specs/2026-05-19-baloo-sync-incremental-design.md).
  // Extraite en fonction pour être testable isolément.
  await ensureSyncRunsSchema(db);

  // Task 5 pivot miroir strict : migration du statut `ecritures` vers
  // le nouvel enum (draft/pending_cw/pending_sync/mirror/divergent) et
  // suppression de la CHECK SQL. Idempotent : no-op si déjà migré.
  await migrateEcrituresStatus(db);

  // Transfert interne (#51) : CHECK `type` élargie + colonne mode_transfert.
  // APRÈS migrateEcrituresStatus (qui reconstruit la table avec la DDL
  // courante) ; idempotente.
  await migrateEcrituresTransfertInterne(db);

  // Task 7 pivot miroir strict : ajout de la colonne `cw_numero_piece`
  // pour stocker le numéro de pièce renvoyé par Comptaweb après création
  // réussie via le scraper. Idempotent.
  await ensureEcrituresCwNumeroPiece(db);

  // Réconciliation Comptaweb (spec 2026-06-01) : cw_signature, compteurs
  // sync_runs, table cw_link_suggestions, backfill comptaweb_ecriture_id.
  // APRÈS ensureSyncRunsSchema + ensureEcrituresCwNumeroPiece (dépend des
  // colonnes/table créées plus haut).
  await ensureReconcileSchema(db);

  // Solde d'ouverture des comptes (#153) : base du solde calculé par Baloo.
  await ensureComptesSoldeOuverture(db);

  // Justificatifs obsolètes (besoin terrain 2026-08-17) : retirer une pièce
  // remplacée sans la détruire. APRÈS la table justificatifs.
  await ensureJustificatifsObsolete(db);

  // Titres parlants (spec 2026-06-30) : colonne libelle_origine + backfill
  // ciblé des brouillons bancaires encore bruts. APRÈS la table ecritures.
  await ensureEcrituresLibelleOrigine(db);

  // Catégorie tiers choisie sur le brouillon (#189).
  await ensureEcrituresTiers(db);

  // Recettes sans justif attendu (demande terrain 2026-06-30) : une entrée
  // d'argent n'attend pas de justificatif.
  await ensureRecettesSansJustifAttendu(db);

  // Déclarations de paiements de familles à l'Intranet (#169).
  await ensureDeclarationsIntranetSchema(db);

  ensured = true;
}

/**
 * #169 — Corrections, écartements et statut des propositions de déclaration
 * à l'Intranet. Une ligne par élément Baloo (dépôt ou ligne bancaire) touché ;
 * les propositions elles-mêmes se recalculent à chaque appel. Rien de
 * l'Intranet n'est stocké : famille / montant / mode / date viennent de Baloo
 * ou de la correction du trésorier.
 */
export async function ensureDeclarationsIntranetSchema(db: DbWrapper): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS declarations_intranet (
      group_id TEXT NOT NULL,
      source TEXT NOT NULL,
      source_id TEXT NOT NULL,
      part INTEGER NOT NULL DEFAULT 0,
      statut TEXT NOT NULL DEFAULT 'proposed',
      famille TEXT,
      montant_centimes INTEGER,
      mode TEXT,
      date TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (group_id, source, source_id, part)
    );
  `);
}

/**
 * Une entrée d'argent (recette) n'attend pas de justificatif (demande terrain
 * 2026-06-30). Repasse `justif_attendu = 0` sur les recettes qui le portent
 * encore à 1, SAUF celles qui ont réellement un justif attaché (là, la pièce
 * existe → on n'y touche pas). Idempotente : ré-applique l'invariant à froid.
 */
export async function ensureRecettesSansJustifAttendu(db: DbWrapper): Promise<void> {
  const cols = await db.prepare('PRAGMA table_info(ecritures)').all<{ name: string }>();
  if (cols.length === 0) return;
  await db.exec(`
    UPDATE ecritures
    SET justif_attendu = 0
    WHERE type = 'recette'
      AND justif_attendu = 1
      AND NOT EXISTS (
        SELECT 1 FROM justificatifs j
        WHERE j.entity_type = 'ecriture' AND j.entity_id = ecritures.id
      )
  `);
}

/**
 * Titres parlants pour les écritures bancaires (spec
 * doc/superpowers/specs/2026-06-30-titres-ecritures-bancaires-design.md).
 * Idempotente. Sur BDD existante :
 *   - ajoute `ecritures.libelle_origine` (ALTER, nullable) ;
 *   - backfill CIBLÉ : pose `libelle_origine = description` sur les BROUILLONS
 *     bancaires (`status='draft'`, `ligne_bancaire_id` non nul) dont la
 *     description ressemble encore à un libellé bancaire brut. Conservateur :
 *     n'écrase jamais un libelle_origine déjà posé, épargne les titres déjà
 *     soignés et les écritures déjà dans CW (mirror — non renommables localement).
 *
 * Pattern AGENTS.md : ALTER ADD COLUMN après détection PRAGMA.
 * Exporté pour les tests.
 */
export async function ensureEcrituresLibelleOrigine(db: DbWrapper): Promise<void> {
  const cols = await db.prepare('PRAGMA table_info(ecritures)').all<{ name: string }>();
  if (cols.length === 0) return; // table pas encore créée (BDD vierge : CREATE l'inclut)
  if (!cols.some((c) => c.name === 'libelle_origine')) {
    await db.exec('ALTER TABLE ecritures ADD COLUMN libelle_origine TEXT');
  }
  // LIKE est insensible à la casse (ASCII) en SQLite : marqueurs bancaires
  // fréquents. On reste conservateur — mieux vaut rater un brut que marquer
  // « à renommer » un titre déjà personnalisé.
  await db.exec(`
    UPDATE ecritures
    SET libelle_origine = description
    WHERE libelle_origine IS NULL
      AND status = 'draft'
      AND ligne_bancaire_id IS NOT NULL
      AND (
        description LIKE '%PAIEMENT%'
        OR description LIKE '%C. PROC%'
        OR description LIKE '%FR FRANCE%'
        OR description LIKE 'VIR %'
        OR description LIKE '% VIR %'
      )
  `);
}

/**
 * #189 — Catégorie tiers envoyée à Comptaweb, choisie sur le brouillon :
 * `ecritures.tiers_categ` et `ecritures.tiers_structure`, LIBELLÉS des options
 * du formulaire Comptaweb (résolus en id au moment de l'envoi, aucun id figé).
 * Null = pas de choix : proposition d'après le libellé bancaire, sinon le
 * tiers par défaut. ALTER nullable après détection PRAGMA ; idempotente.
 * Exportée pour les tests.
 */
export async function ensureEcrituresTiers(db: DbWrapper): Promise<void> {
  const cols = await db.prepare('PRAGMA table_info(ecritures)').all<{ name: string }>();
  if (cols.length === 0) return; // table pas encore créée (BDD vierge : CREATE l'inclut)
  for (const col of ['tiers_categ', 'tiers_structure']) {
    if (!cols.some((c) => c.name === col)) {
      await db.exec(`ALTER TABLE ecritures ADD COLUMN ${col} TEXT`);
    }
  }
}

/**
 * Ajoute la colonne `cw_numero_piece` à `ecritures` si absente (BDDs déjà
 * migrées vers le nouvel enum statut mais antérieures à Task 7). Crée
 * aussi l'index `idx_ecritures_cw_numero_piece` utilisé par la sync
 * incrémentale (Phase 2) pour matcher `pending_sync` ↔ écriture CW.
 *
 * Pattern d'extension cf. AGENTS.md : `ALTER TABLE ADD COLUMN` après
 * détection via `PRAGMA table_info`, puis `CREATE INDEX IF NOT EXISTS`.
 * Nullable (pas de DEFAULT) : la valeur est renseignée par le service
 * `createEcritureAndPushToCw` au succès du scraping CW.
 *
 * Exporté pour les tests.
 */
export async function ensureEcrituresCwNumeroPiece(db: DbWrapper): Promise<void> {
  const cols = await db
    .prepare("PRAGMA table_info(ecritures)")
    .all<{ name: string }>();
  if (cols.length === 0) {
    // Table absente : on laisse ensureBusinessSchema la créer plus tard
    // avec la nouvelle colonne déjà au CREATE.
    return;
  }
  const has = (n: string) => cols.some((c) => c.name === n);
  if (!has('cw_numero_piece')) {
    await db.exec('ALTER TABLE ecritures ADD COLUMN cw_numero_piece TEXT');
  }
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_ecritures_cw_numero_piece ON ecritures(cw_numero_piece)',
  );
}

/**
 * Crée la table d'audit `sync_runs` + index (group_id, started_at DESC)
 * si absente. Une ligne par cycle de sync incrémental Comptaweb (trigger
 * 'client' header, 'mcp', ou 'manual'). Statuts portés en TS : 'running'
 * (expire à 60s), 'ok', 'failed', 'skipped' (throttled / already_running).
 * Pas de CHECK SQL (cf. AGENTS.md : validation côté code).
 *
 * Idempotent. Exporté pour les tests de schéma.
 */
export async function ensureSyncRunsSchema(db: DbWrapper): Promise<void> {
  await db.exec(`
    CREATE TABLE IF NOT EXISTS sync_runs (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL,
      trigger TEXT NOT NULL,
      promoted_to_mirror INTEGER NOT NULL DEFAULT 0,
      new_drafts INTEGER NOT NULL DEFAULT 0,
      updated_drafts INTEGER NOT NULL DEFAULT 0,
      divergent_detected INTEGER NOT NULL DEFAULT 0,
      -- Réconciliation (spec 2026-06-01) : compteurs du cycle miroir descendant.
      updated_mirror INTEGER NOT NULL DEFAULT 0,
      supprimee_cw_detected INTEGER NOT NULL DEFAULT 0,
      imported_from_cw INTEGER NOT NULL DEFAULT 0,
      link_suggestions_created INTEGER NOT NULL DEFAULT 0,
      detail_fetches INTEGER NOT NULL DEFAULT 0,
      remaining INTEGER,
      scope TEXT,
      exercices TEXT,
      -- Caisse (#61) : solde Comptaweb relevé par le cycle, ou l'erreur du
      -- pas caisse s'il a échoué.
      caisse_solde_cw_cents INTEGER,
      caisse_error TEXT,
      error_message TEXT,
      duration_ms INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sync_runs_group_started
      ON sync_runs(group_id, started_at DESC);
  `);
}

/**
 * Migration de réconciliation (spec doc/specs/2026-06-01-sync-reconciliation-design.md).
 * Idempotente. Sur BDD existante :
 *   - ajoute `ecritures.cw_signature` (ALTER, nullable) ;
 *   - ajoute les compteurs + `scope` à `sync_runs` (ALTER, DEFAULT 0/NULL) ;
 *   - crée la table `cw_link_suggestions` + index (group_id, status) ;
 *   - backfill `comptaweb_ecriture_id` depuis `cw_numero_piece` numérique
 *     (Phase 1 y stockait String(id)) — sans écraser un id déjà posé.
 *
 * Pattern AGENTS.md : ALTER ADD COLUMN après détection PRAGMA, CREATE INDEX
 * après l'ALTER. Doit tourner APRÈS ensureSyncRunsSchema + ensureEcrituresCwNumeroPiece.
 *
 * Exporté pour les tests.
 */
/**
 * `justificatifs.obsolete_at` (besoin terrain 2026-08-17).
 *
 * Permet de retirer des pièces actives un justif remplacé (mauvais fichier,
 * version corrigée) SANS DELETE : la ligne et le fichier restent, l'affichage
 * les ignore. Cf. `marquerJustificatifObsolete`.
 *
 * Nullable, aucun backfill : toutes les lignes existantes sont actives, ce qui
 * est exact. Pattern AGENTS.md : PRAGMA puis ALTER, index après l'ALTER.
 *
 * Exporté pour les tests.
 */
export async function ensureJustificatifsObsolete(db: DbWrapper): Promise<void> {
  const cols = await db.prepare('PRAGMA table_info(justificatifs)').all<{ name: string }>();
  if (cols.length > 0 && !cols.some((c) => c.name === 'obsolete_at')) {
    await db.exec('ALTER TABLE justificatifs ADD COLUMN obsolete_at TEXT');
  }
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_just_entity_actives ON justificatifs(entity_type, entity_id, obsolete_at)',
  );
}

// Solde d'ouverture d'un compte (#153) : montant en centimes à une date. Le
// solde Baloo = ce montant + les mouvements du compte à partir de cette date.
// Nullable, pas de backfill : sans solde d'ouverture, Baloo ne calcule rien.
export async function ensureComptesSoldeOuverture(db: DbWrapper): Promise<void> {
  const cols = await db.prepare('PRAGMA table_info(comptes_bancaires)').all<{ name: string }>();
  if (cols.length === 0) return;
  if (!cols.some((c) => c.name === 'solde_ouverture_cents')) {
    await db.exec('ALTER TABLE comptes_bancaires ADD COLUMN solde_ouverture_cents INTEGER');
  }
  if (!cols.some((c) => c.name === 'solde_ouverture_date')) {
    await db.exec('ALTER TABLE comptes_bancaires ADD COLUMN solde_ouverture_date TEXT');
  }
}

export async function ensureReconcileSchema(db: DbWrapper): Promise<void> {
  // 1. ecritures.cw_signature
  const ecoCols = await db.prepare('PRAGMA table_info(ecritures)').all<{ name: string }>();
  if (ecoCols.length > 0 && !ecoCols.some((c) => c.name === 'cw_signature')) {
    await db.exec('ALTER TABLE ecritures ADD COLUMN cw_signature TEXT');
  }
  if (ecoCols.length > 0 && !ecoCols.some((c) => c.name === 'cw_hors_journal')) {
    await db.exec('ALTER TABLE ecritures ADD COLUMN cw_hors_journal INTEGER');
  }

  // 2. nouvelles colonnes sync_runs (la table existe : ensureSyncRunsSchema avant)
  const srCols = await db.prepare('PRAGMA table_info(sync_runs)').all<{ name: string }>();
  if (srCols.length > 0) {
    const srHas = (n: string) => srCols.some((c) => c.name === n);
    const intCols = [
      'updated_mirror',
      'supprimee_cw_detected',
      'imported_from_cw',
      'link_suggestions_created',
      'detail_fetches',
    ];
    for (const col of intCols) {
      if (!srHas(col)) {
        // Nullable + backfill plutôt que NOT NULL DEFAULT (cf. AGENTS.md
        // libsql remote refuse parfois NOT NULL DEFAULT en ALTER).
        await db.exec(`ALTER TABLE sync_runs ADD COLUMN ${col} INTEGER DEFAULT 0`);
        await db.exec(`UPDATE sync_runs SET ${col} = 0 WHERE ${col} IS NULL`);
      }
    }
    if (!srHas('scope')) {
      await db.exec('ALTER TABLE sync_runs ADD COLUMN scope TEXT');
    }
    // remaining : reste-à-traiter du dernier cycle (spec 2026-07-15). Nullable
    // volontairement (vieux runs = NULL = inconnu, PAS 0). Pas de backfill.
    if (!srHas('remaining')) {
      await db.exec('ALTER TABLE sync_runs ADD COLUMN remaining INTEGER');
    }
    // exercices : codes couverts par le run, séparés par des virgules
    // (ex. '2026-2027,2025-2026'). Nullable, pas de backfill : les runs
    // antérieurs à ADR-039 ne couvraient qu'un exercice, lequel est inconnu.
    if (!srHas('exercices')) {
      await db.exec('ALTER TABLE sync_runs ADD COLUMN exercices TEXT');
    }
    // Caisse (#61) : le cycle synchronise aussi la caisse. Nullable, pas de
    // backfill : les runs antérieurs ne la relevaient pas.
    if (!srHas('caisse_solde_cw_cents')) {
      await db.exec('ALTER TABLE sync_runs ADD COLUMN caisse_solde_cw_cents INTEGER');
    }
    if (!srHas('caisse_error')) {
      await db.exec('ALTER TABLE sync_runs ADD COLUMN caisse_error TEXT');
    }
  }

  // 3. table cw_link_suggestions + index
  await db.exec(`
    CREATE TABLE IF NOT EXISTS cw_link_suggestions (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      ecriture_id TEXT NOT NULL,
      cw_ecriture_id INTEGER NOT NULL,
      cw_numero_piece TEXT,
      cw_montant_cents INTEGER,
      cw_date TEXT,
      cw_intitule TEXT,
      status TEXT NOT NULL DEFAULT 'a_confirmer',
      created_at TEXT NOT NULL,
      resolved_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_cw_link_suggestions_group_status
      ON cw_link_suggestions(group_id, status);
  `);

  // 4. backfill comptaweb_ecriture_id depuis cw_numero_piece numérique.
  // GLOB '[0-9]*' = commence par un chiffre ; NOT GLOB '*[^0-9]*' = que des
  // chiffres. COALESCE implicite via WHERE comptaweb_ecriture_id IS NULL :
  // on ne touche jamais un id déjà renseigné.
  if (ecoCols.length > 0) {
    await db.exec(`
      UPDATE ecritures
      SET comptaweb_ecriture_id = CAST(cw_numero_piece AS INTEGER)
      WHERE comptaweb_ecriture_id IS NULL
        AND cw_numero_piece IS NOT NULL
        AND cw_numero_piece GLOB '[0-9]*'
        AND NOT cw_numero_piece GLOB '*[^0-9]*'
    `);
  }
}
