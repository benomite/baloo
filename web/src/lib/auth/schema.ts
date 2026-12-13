// Schéma auth + migrations idempotentes des tables historiques.
//
// Ce module fait deux choses :
//
//  1. **Crée les tables d'auth** (`sessions`, `verification_tokens`,
//     `signin_attempts`, `api_tokens`) en `IF NOT EXISTS`.
//
//  2. **Migre les tables historiques** dont le `CHECK` SQL d'origine
//     bloquait des évolutions :
//     - `users.role` (CHECK ancienne enum cotresorier/chef_unite/etc.)
//       → recréée sans CHECK, valeurs validées en code (cf. ADR-019).
//     - `remboursements.status` (CHECK ancienne enum demande/valide/
//       paye/refuse) → recréée avec les nouveaux statuts P2-workflows
//       2-bis et schéma multi-lignes.
//     - Plus quelques ALTER TABLE ADD COLUMN idempotents pour les
//       colonnes ajoutées au fil des chantiers (`email_verified`,
//       `scope_unite_id`, `submitted_by_user_id`, etc.).
//
// Crée aussi les tables `remboursement_lignes` et `signatures` qui ont
// été ajoutées après business-schema.ts.
//
// Idempotence :
//  - Sur BDD vierge, `ensureBusinessSchema` (appelé en amont) a déjà
//    créé les tables métier dans leur forme courante. Les blocs de
//    migration ci-dessous détectent qu'il n'y a rien à faire (tests
//    sur la présence de l'ancienne CHECK dans `sqlite_master`).
//  - Sur BDD existante, business-schema est un no-op (les tables
//    existent déjà avec un schéma plus ancien) et les migrations
//    ci-dessous évoluent la BDD vers la forme courante.

import { getDb, type DbWrapper } from '../db';
import { ensureBusinessSchema } from '../db/business-schema';
import { inferBrancheSGDF } from '../branches-sgdf';
import { fusionnerDoublonsReferentiels } from '../comptaweb/sync-referentiels-logic';

let ensured = false;
// Fusion des rôles applicatifs equipier + parent → membre (spec 2026-06-17).
// Idempotent. Pas de DELETE. La validation des valeurs reste côté code.
export async function migrateLegacyRolesToMembre(db: DbWrapper): Promise<void> {
  await db.exec("UPDATE users SET role = 'membre' WHERE role IN ('equipier', 'parent')");
}

// Frais kilométriques (spec 2026-06-17). Idempotent. Colonnes nullable +
// backfill (pas de NOT NULL DEFAULT — cf. piège Turso). Pas de CHECK SQL.
export async function migrateKmColumns(db: DbWrapper): Promise<void> {
  const ligneCols = await db.prepare('PRAGMA table_info(remboursement_lignes)').all<{ name: string }>();
  const hasLigne = (n: string) => ligneCols.some((c) => c.name === n);
  if (!hasLigne('type')) {
    await db.exec("ALTER TABLE remboursement_lignes ADD COLUMN type TEXT DEFAULT 'depense'");
    await db.exec("UPDATE remboursement_lignes SET type = 'depense' WHERE type IS NULL");
  }
  if (!hasLigne('distance_km_dixiemes')) {
    await db.exec('ALTER TABLE remboursement_lignes ADD COLUMN distance_km_dixiemes INTEGER');
  }
  if (!hasLigne('taux_km_millicents')) {
    await db.exec('ALTER TABLE remboursement_lignes ADD COLUMN taux_km_millicents INTEGER');
  }

  const groupeCols = await db.prepare('PRAGMA table_info(groupes)').all<{ name: string }>();
  if (!groupeCols.some((c) => c.name === 'taux_km_millicents')) {
    await db.exec('ALTER TABLE groupes ADD COLUMN taux_km_millicents INTEGER DEFAULT 354');
    await db.exec('UPDATE groupes SET taux_km_millicents = 354 WHERE taux_km_millicents IS NULL');
  }
  if (!groupeCols.some((c) => c.name === 'dernier_exercice_clos')) {
    // Nullable, sans backfill : aucun exercice n'est déclaré clos au départ.
    await db.exec('ALTER TABLE groupes ADD COLUMN dernier_exercice_clos TEXT');
  }
}

// Signatures rendues caduques par une édition du document (spec 2026-08-17).
// Idempotent. Colonne nullable, pas de NOT NULL DEFAULT (piège Turso), pas de
// backfill : les signatures existantes sont toutes actives, ce qui est exact.
// Remplace le DELETE que faisait l'édition d'un remboursement — une chaîne de
// signatures est une preuve, elle se périme, elle ne se détruit pas.
export async function migrateSignaturesSuperseded(db: DbWrapper): Promise<void> {
  const cols = await db.prepare('PRAGMA table_info(signatures)').all<{ name: string }>();
  if (!cols.some((c) => c.name === 'superseded_at')) {
    await db.exec('ALTER TABLE signatures ADD COLUMN superseded_at TEXT');
  }
  // CREATE INDEX après l'ALTER (piège Turso).
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_signatures_doc_actives ON signatures(document_type, document_id, superseded_at)',
  );
}

// Catégorie (nature) d'un mouvement de caisse, enrichie via MCP (#62).
// Idempotent. Colonne nullable, sans backfill.
export async function migrateCaisseCategoryColumn(db: DbWrapper): Promise<void> {
  const cols = await db.prepare('PRAGMA table_info(mouvements_caisse)').all<{ name: string }>();
  if (!cols.some((c) => c.name === 'category_id')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN category_id TEXT REFERENCES categories(id)');
  }
}

// Lazy-init appelé depuis l'adapter NextAuth (cf. adapter.ts) au
// premier accès. Garde le flag `ensured` pour ne tourner qu'une fois
// par process.
export async function ensureAuthSchema(): Promise<void> {
  if (ensured) return;
  await ensureBusinessSchema();
  const db = getDb();

  await db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      session_token TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      expires TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires);

    CREATE TABLE IF NOT EXISTS verification_tokens (
      identifier TEXT NOT NULL,
      token TEXT NOT NULL,
      expires TEXT NOT NULL,
      PRIMARY KEY (identifier, token)
    );

    CREATE TABLE IF NOT EXISTS signin_attempts (
      identifier TEXT NOT NULL,
      attempted_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_signin_attempts_id ON signin_attempts(identifier, attempted_at);

    CREATE TABLE IF NOT EXISTS api_tokens (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      name TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      last_used_at TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON api_tokens(user_id);
    CREATE INDEX IF NOT EXISTS idx_api_tokens_hash ON api_tokens(token_hash);

    CREATE TABLE IF NOT EXISTS invite_links (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL REFERENCES groupes(id),
      user_id TEXT NOT NULL REFERENCES users(id),
      token_hash TEXT NOT NULL UNIQUE,
      callback_url TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_by TEXT REFERENCES users(id),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      revoked_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_invite_links_hash ON invite_links(token_hash);
    CREATE INDEX IF NOT EXISTS idx_invite_links_user ON invite_links(user_id);

    -- Codes de connexion à usage unique (OTP), complément du magic link
    -- pour les PWA installées. Code stocké hashé. Cf. login-codes.ts.
    CREATE TABLE IF NOT EXISTS login_codes (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      consumed_at TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_login_codes_email ON login_codes(email, consumed_at);
  `);

  // Migrations idempotentes sur la table `users`.
  const cols = await db.prepare("PRAGMA table_info(users)").all<{ name: string }>();
  const has = (name: string) => cols.some((c) => c.name === name);
  if (!has('email_verified')) {
    await db.exec('ALTER TABLE users ADD COLUMN email_verified TEXT');
  }
  // Chantier 5 : scope unitaire d'un chef d'unité ou d'un parent. NULL
  // pour tresorier/RG (vue globale). Le rôle vit dans la colonne `role`
  // (texte libre, valeurs documentées dans `UserRole` de `lib/context.ts`).
  if (!has('scope_unite_id')) {
    await db.exec('ALTER TABLE users ADD COLUMN scope_unite_id TEXT REFERENCES unites(id)');
  }

  // Multi-unités par chef : la table `user_unites` (créée dans business-schema)
  // devient la source de vérité du scope. Backfill idempotent depuis l'ancien
  // mono-champ `scope_unite_id` — aucun chef existant ne perd son unité.
  await db.exec(
    "INSERT OR IGNORE INTO user_unites (user_id, unite_id) SELECT id, scope_unite_id FROM users WHERE scope_unite_id IS NOT NULL",
  );

  // ADR-019 : migration des rôles applicatifs vers la hiérarchie V2.
  //
  // L'ancien schéma `users` (hérité de compta/src/schema.sql, supprimé au
  // chantier 6) impose une CHECK contraignant `role` à
  // `('tresorier', 'cotresorier', 'chef_unite', 'parent', 'membre_autre_groupe')`.
  // Cette enum SQL bloque les nouveaux rôles `RG`, `chef`, `equipier`.
  // SQLite ne supporte pas DROP CONSTRAINT — on recrée la table sans la
  // CHECK sur `role`. La validation des valeurs vit désormais côté code
  // (`UserRole` dans `lib/context.ts`). La CHECK sur `statut` reste.
  //
  // Idempotent : ne tourne que si la CHECK ancienne est encore présente.
  const usersDef = await db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='users'")
    .get<{ sql: string }>();

  if (usersDef?.sql && /CHECK\s*\(\s*role\s+IN\s*\([^)]*'cotresorier'/i.test(usersDef.sql)) {
    // Désactivation des FK le temps de la migration : les tables qui
    // référencent users(id) (sessions, api_tokens) bloqueraient le DROP
    // sinon. Réactivé en finally même en cas d'erreur.
    await db.exec('PRAGMA foreign_keys = OFF');
    try {
      // Cleanup d'une éventuelle tentative précédente avortée.
      await db.exec('DROP TABLE IF EXISTS users_new');
      await db.exec(`
        CREATE TABLE users_new (
          id TEXT PRIMARY KEY,
          group_id TEXT NOT NULL REFERENCES groupes(id),
          person_id TEXT REFERENCES personnes(id),
          email TEXT NOT NULL,
          nom_affichage TEXT,
          role TEXT NOT NULL,
          scope_unite_id TEXT REFERENCES unites(id),
          statut TEXT NOT NULL DEFAULT 'actif' CHECK(statut IN ('actif', 'suspendu', 'invite', 'ancien')),
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
          email_verified TEXT,
          UNIQUE(group_id, email)
        );
        INSERT INTO users_new (id, group_id, person_id, email, nom_affichage, role, scope_unite_id, statut, created_at, updated_at, email_verified)
          SELECT id, group_id, person_id, email, nom_affichage, role, scope_unite_id, statut, created_at, updated_at, email_verified FROM users;
        DROP TABLE users;
        ALTER TABLE users_new RENAME TO users;
        CREATE INDEX IF NOT EXISTS idx_users_group ON users(group_id);
        CREATE INDEX IF NOT EXISTS idx_users_person ON users(person_id);
      `);
    } finally {
      await db.exec('PRAGMA foreign_keys = ON');
    }
  }

  // Migration des valeurs de rôle. Idempotent. Doit tourner APRÈS la
  // suppression de la CHECK car les anciennes valeurs cibles (`chef`)
  // n'étaient pas autorisées par la CHECK.
  await db.exec("UPDATE users SET role = 'tresorier' WHERE role = 'cotresorier'");
  await db.exec("UPDATE users SET role = 'chef' WHERE role = 'chef_unite'");
  await migrateLegacyRolesToMembre(db);

  // Chantier 2 P2-workflows : lien remboursement ↔ user demandeur
  // (pour scoper "ses propres demandes" côté equipier/chef et envoyer
  // les notifs email).
  const remboursementCols = await db
    .prepare("PRAGMA table_info(remboursements)")
    .all<{ name: string }>();
  if (!remboursementCols.some((c) => c.name === 'submitted_by_user_id')) {
    await db.exec(
      'ALTER TABLE remboursements ADD COLUMN submitted_by_user_id TEXT REFERENCES users(id)',
    );
  }

  // Chantier 3 P2-workflows : idem côté abandons.
  const abandonCols = await db
    .prepare("PRAGMA table_info(abandons_frais)")
    .all<{ name: string }>();
  if (!abandonCols.some((c) => c.name === 'submitted_by_user_id')) {
    await db.exec(
      'ALTER TABLE abandons_frais ADD COLUMN submitted_by_user_id TEXT REFERENCES users(id)',
    );
  }

  // Chantier 4 P2-workflows : lier les mouvements de caisse à une
  // unité et / ou une activité (caisse de camp, de WE, etc.).
  const caisseCols = await db
    .prepare("PRAGMA table_info(mouvements_caisse)")
    .all<{ name: string }>();
  if (!caisseCols.some((c) => c.name === 'unite_id')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN unite_id TEXT REFERENCES unites(id)');
  }
  if (!caisseCols.some((c) => c.name === 'activite_id')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN activite_id TEXT REFERENCES activites(id)');
  }

  // Chantier "récup caisse Airtable" 2026-05 : workflow espèces avec
  // type (entree/sortie/depot), status (saisi/depose/rapproche),
  // numero_piece (ESP-XXXX/DEP-XXXX hérité Airtable), depot_id (lien
  // vers le dépôt en banque qui a vidé la caisse), airtable_id
  // (idempotence import). Pas de CHECK sur status (cf. AGENTS.md).
  const caisseCols2 = await db
    .prepare("PRAGMA table_info(mouvements_caisse)")
    .all<{ name: string }>();
  const hasCaisseCol = (n: string) => caisseCols2.some((c) => c.name === n);
  if (!hasCaisseCol('type')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN type TEXT');
  }
  if (!hasCaisseCol('numero_piece')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN numero_piece TEXT');
  }
  if (!hasCaisseCol('status')) {
    // Nullable + backfill (cf. piège Turso ALTER NOT NULL DEFAULT).
    await db.exec("ALTER TABLE mouvements_caisse ADD COLUMN status TEXT DEFAULT 'saisi'");
    await db.exec("UPDATE mouvements_caisse SET status = 'saisi' WHERE status IS NULL");
  }
  if (!hasCaisseCol('depot_id')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN depot_id TEXT');
  }
  if (!hasCaisseCol('airtable_id')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN airtable_id TEXT');
  }
  if (!hasCaisseCol('comptaweb_ecriture_id')) {
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN comptaweb_ecriture_id INTEGER');
  }
  if (!hasCaisseCol('archived_at')) {
    // Soft-delete : utilisé pour archiver les lignes orphelines
    // (import legacy non rapproché à Comptaweb) sans casser les liens.
    await db.exec('ALTER TABLE mouvements_caisse ADD COLUMN archived_at TEXT');
  }
  await migrateCaisseCategoryColumn(db);
  await db.exec('CREATE INDEX IF NOT EXISTS idx_mvt_caisse_group ON mouvements_caisse(group_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_mvt_caisse_status ON mouvements_caisse(status)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_mvt_caisse_depot ON mouvements_caisse(depot_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_mvt_caisse_airtable ON mouvements_caisse(airtable_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_mvt_caisse_cw_ecriture ON mouvements_caisse(comptaweb_ecriture_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_mvt_caisse_archived ON mouvements_caisse(archived_at) WHERE archived_at IS NULL');

  const depotsEspecesCols = await db
    .prepare("PRAGMA table_info(depots_especes)")
    .all<{ name: string }>();
  if (depotsEspecesCols.length > 0 && !depotsEspecesCols.some((c) => c.name === 'archived_at')) {
    await db.exec('ALTER TABLE depots_especes ADD COLUMN archived_at TEXT');
  }

  // depots_especes : table créée tardivement, lazy-init côté
  // business-schema.ts mais on garantit ici qu'elle existe sur les BDDs
  // pré-existantes (le CREATE TABLE IF NOT EXISTS de business-schema
  // est un no-op si une autre table portant ce nom existe déjà — ici
  // elle n'existait pas, donc le CREATE le crée bien, mais on duplique
  // par sécurité).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS depots_especes (
      id TEXT PRIMARY KEY,
      group_id TEXT NOT NULL,
      date_depot TEXT NOT NULL,
      total_amount_cents INTEGER NOT NULL,
      detail_billets TEXT,
      ecriture_id TEXT REFERENCES ecritures(id),
      airtable_id TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
  `);
  await db.exec('CREATE INDEX IF NOT EXISTS idx_depots_especes_group ON depots_especes(group_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_depots_especes_ecriture ON depots_especes(ecriture_id)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_depots_especes_airtable ON depots_especes(airtable_id)');

  // Chantier 2-bis P2-workflows : refonte du modèle remboursement vers
  // un modèle "1 demande = N lignes de dépense" (cf. workflow valdesous,
  // doc à venir). Recréation de la table pour :
  //  - retirer la CHECK SQL sur `status` (qui bloque les nouveaux statuts
  //    `valide_tresorier`, `valide_rg`, `virement_effectue`, `termine`)
  //  - ajouter les champs valdesous (prenom, nom, email, rib, tokens...)
  //  - ajouter total_cents (recalculé depuis les lignes)
  //  - ajouter motif_refus (auparavant fourré dans notes)
  //
  // SQLite ne supporte pas DROP CONSTRAINT → recréation. Idempotent :
  // détecté via la présence de l'ancienne CHECK 'demande' dans
  // sqlite_master.
  const remboursementsDef = await db
    .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='remboursements'")
    .get<{ sql: string }>();

  if (remboursementsDef?.sql && /CHECK\s*\(\s*status\s+IN\s*\([^)]*'demande'/i.test(remboursementsDef.sql)) {
    await db.exec('PRAGMA foreign_keys = OFF');
    try {
      await db.exec('DROP TABLE IF EXISTS remboursements_new');
      await db.exec(`
        CREATE TABLE remboursements_new (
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
        INSERT INTO remboursements_new (
          id, group_id, demandeur, amount_cents, total_cents, date_depense, nature,
          unite_id, justificatif_status, status, date_paiement, mode_paiement_id,
          comptaweb_synced, ecriture_id, notes, submitted_by_user_id, created_at, updated_at
        )
        SELECT
          id, group_id, demandeur, amount_cents, amount_cents AS total_cents,
          date_depense, nature, unite_id, justificatif_status,
          CASE status
            WHEN 'demande' THEN 'a_traiter'
            WHEN 'valide' THEN 'valide_tresorier'
            WHEN 'paye' THEN 'virement_effectue'
            WHEN 'refuse' THEN 'refuse'
            ELSE status
          END AS status,
          date_paiement, mode_paiement_id, comptaweb_synced, ecriture_id, notes,
          submitted_by_user_id, created_at, updated_at
        FROM remboursements;
        DROP TABLE remboursements;
        ALTER TABLE remboursements_new RENAME TO remboursements;
        CREATE INDEX IF NOT EXISTS idx_rbt_group ON remboursements(group_id);
        CREATE INDEX IF NOT EXISTS idx_rbt_status ON remboursements(status);
        CREATE INDEX IF NOT EXISTS idx_rbt_demandeur ON remboursements(demandeur);
        CREATE INDEX IF NOT EXISTS idx_rbt_edit_token ON remboursements(edit_token);
        CREATE INDEX IF NOT EXISTS idx_rbt_validate_token ON remboursements(validate_token);
      `);
    } finally {
      await db.exec('PRAGMA foreign_keys = ON');
    }
  }

  // Table des lignes de dépense (chantier 2-bis). Une demande de
  // remboursement contient N lignes (1 ligne = 1 ticket / facture).
  await db.exec(`
    CREATE TABLE IF NOT EXISTS remboursement_lignes (
      id TEXT PRIMARY KEY,
      remboursement_id TEXT NOT NULL REFERENCES remboursements(id),
      date_depense TEXT NOT NULL,
      amount_cents INTEGER NOT NULL,
      nature TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_rbt_ligne_rbt ON remboursement_lignes(remboursement_id);
  `);

  // Rattachement justif ↔ ligne de détail (spec 2026-07-20). Un justif
  // (déposé sur la demande, entity_type='remboursement') peut couvrir
  // plusieurs lignes ; une ligne peut avoir plusieurs justifs. Liaison
  // plusieurs-à-plusieurs, sans CHECK. Les paires sont supprimées quand
  // la ligne est retirée (réconciliation) ou réaffectées par le trésorier.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS remboursement_ligne_justificatifs (
      ligne_id        TEXT NOT NULL REFERENCES remboursement_lignes(id),
      justificatif_id TEXT NOT NULL REFERENCES justificatifs(id),
      created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now')),
      PRIMARY KEY (ligne_id, justificatif_id)
    );
    CREATE INDEX IF NOT EXISTS idx_rlj_ligne ON remboursement_ligne_justificatifs(ligne_id);
    CREATE INDEX IF NOT EXISTS idx_rlj_justif ON remboursement_ligne_justificatifs(justificatif_id);
  `);

  // Migration des anciennes demandes mono-ligne vers le modèle
  // multi-lignes : pour chaque rbt qui n'a aucune ligne, on crée une
  // ligne reprenant les anciens champs. Idempotent.
  await db.exec(`
    INSERT INTO remboursement_lignes (id, remboursement_id, date_depense, amount_cents, nature, created_at)
    SELECT
      'rbtl-' || r.id AS id,
      r.id,
      COALESCE(r.date_depense, DATE('now')),
      COALESCE(r.amount_cents, 0),
      COALESCE(r.nature, '(migré sans détail)'),
      r.created_at
    FROM remboursements r
    WHERE NOT EXISTS (
      SELECT 1 FROM remboursement_lignes l WHERE l.remboursement_id = r.id
    )
  `);

  // Chantier 2-ter (ADR-023) : signatures électroniques simples avec
  // chaînage interne (mini-audit-trail immuable). Une ligne par
  // signature individuelle ; un document peut en avoir N (demandeur,
  // trésorier, RG...). `tsa_response` reste NULL au MVP — champ prêt
  // pour un timestamping RFC 3161 ultérieur sans migration.
  await db.exec(`
    CREATE TABLE IF NOT EXISTS signatures (
      id TEXT PRIMARY KEY,
      document_type TEXT NOT NULL,
      document_id TEXT NOT NULL,
      signer_role TEXT NOT NULL,
      signer_user_id TEXT REFERENCES users(id),
      signer_email TEXT NOT NULL,
      signer_name TEXT,
      data_hash TEXT NOT NULL,
      previous_signature_id TEXT REFERENCES signatures(id),
      chain_hash TEXT NOT NULL,
      ip TEXT,
      user_agent TEXT,
      server_timestamp TEXT NOT NULL,
      tsa_response TEXT,
      tsa_timestamp TEXT,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%SZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_signatures_doc ON signatures(document_type, document_id);
    CREATE INDEX IF NOT EXISTS idx_signatures_signer ON signatures(signer_user_id);
  `);

  // Chantier "abandons workflow" : ajout d'un workflow de validation
  // sur les abandons (a_traiter → valide → envoye_national, refuse).
  // Le flag `cerfa_emis` reste séparé (il dépend du retour async du
  // national). Champs prenom / nom / email ajoutés pour le CERFA
  // (l'ancien `donateur` reste rempli pour rétrocompat).
  const abandonCols2 = await db
    .prepare("PRAGMA table_info(abandons_frais)")
    .all<{ name: string }>();
  const hasAbandonCol = (n: string) => abandonCols2.some((c) => c.name === n);
  if (!hasAbandonCol('status')) {
    // Turso / libsql remote refuse `ADD COLUMN ... NOT NULL DEFAULT`
    // (l'erreur fait planter ensureSchema en boucle et casse l'auth).
    // On ajoute la colonne nullable ; le NOT NULL existe au CREATE
    // TABLE pour les BDDs vierges, et l'applicatif (createAbandon /
    // transitionAbandonStatus) garantit qu'on n'écrit jamais de NULL.
    await db.exec("ALTER TABLE abandons_frais ADD COLUMN status TEXT DEFAULT 'a_traiter'");
    // Backfill pour les lignes pré-existantes qui n'ont pas reçu le
    // DEFAULT (selon la version de libsql, le DEFAULT n'est pas
    // toujours appliqué aux lignes existantes via ALTER).
    await db.exec("UPDATE abandons_frais SET status = 'a_traiter' WHERE status IS NULL");
  }
  if (!hasAbandonCol('motif_refus')) {
    await db.exec('ALTER TABLE abandons_frais ADD COLUMN motif_refus TEXT');
  }
  if (!hasAbandonCol('sent_to_national_at')) {
    await db.exec('ALTER TABLE abandons_frais ADD COLUMN sent_to_national_at TEXT');
  }
  if (!hasAbandonCol('cerfa_emis_at')) {
    await db.exec('ALTER TABLE abandons_frais ADD COLUMN cerfa_emis_at TEXT');
  }
  if (!hasAbandonCol('prenom')) {
    await db.exec('ALTER TABLE abandons_frais ADD COLUMN prenom TEXT');
  }
  if (!hasAbandonCol('nom')) {
    await db.exec('ALTER TABLE abandons_frais ADD COLUMN nom TEXT');
  }
  if (!hasAbandonCol('email')) {
    await db.exec('ALTER TABLE abandons_frais ADD COLUMN email TEXT');
  }
  await db.exec('CREATE INDEX IF NOT EXISTS idx_abandons_status ON abandons_frais(status)');
  await db.exec('CREATE INDEX IF NOT EXISTS idx_abandons_annee ON abandons_frais(annee_fiscale)');

  // depots_justificatifs.remboursement_id : un dépôt peut désormais être
  // rattaché soit à une écriture (existant) soit à une demande de
  // remboursement. Colonne nullable, pas de CHECK SQL : la cohérence
  // (exactement un des deux est rempli quand statut='rattache') est
  // garantie côté code.
  const depotCols = await db
    .prepare("PRAGMA table_info(depots_justificatifs)")
    .all<{ name: string }>();
  if (depotCols.length > 0 && !depotCols.some((c) => c.name === 'remboursement_id')) {
    await db.exec(
      'ALTER TABLE depots_justificatifs ADD COLUMN remboursement_id TEXT REFERENCES remboursements(id)',
    );
  }

  // === Refacto unités SGDF (revu 2026-05-04) ===
  //
  // Phase 1 (déployée puis revue) : on avait créé une table unites_terrain
  // pour modéliser un parent qui n'existe pas. En réalité, 1 ligne
  // Comptaweb "branche/projet" = 1 unité SGDF directement, et plusieurs
  // unités peuvent partager la même branche d'âge (ex: 2 LJ).
  //
  // Phase 1bis : on retire unites_terrain + unite_terrain_id, on ajoute
  // une simple colonne `branche` sur unites pour le regroupement SGDF.
  const uniteCols = await db
    .prepare("PRAGMA table_info(unites)")
    .all<{ name: string }>();
  if (uniteCols.length > 0 && !uniteCols.some((c) => c.name === 'branche')) {
    await db.exec('ALTER TABLE unites ADD COLUMN branche TEXT');
  }
  await db.exec('CREATE INDEX IF NOT EXISTS idx_unites_branche ON unites(branche)');

  // Cleanup phase 1 : drop la colonne unite_terrain_id et la table
  // unites_terrain. SQLite/libsql 3.35+ supportent DROP COLUMN. Si jamais
  // ça plante (vieille version), on tolère et la colonne reste orpheline.
  if (uniteCols.some((c) => c.name === 'unite_terrain_id')) {
    try {
      await db.exec('DROP INDEX IF EXISTS idx_unites_unite_terrain');
      await db.exec('ALTER TABLE unites DROP COLUMN unite_terrain_id');
    } catch {
      // Garder la colonne orpheline est OK : on ne l'utilise plus.
    }
  }
  await db.exec('DROP TABLE IF EXISTS unites_terrain');

  // Backfill : pour chaque unité, recalcule la catégorie SGDF + force
  // la couleur officielle de la charte. Idempotent : ne UPDATE que si
  // les valeurs stockées diffèrent. Rattrape automatiquement :
  //   - les anciennes valeurs erronées de phase 1/1bis (branche='AJ'
  //     ou 'AD' ou 'IM' qui n'existent plus côté code)
  //   - les couleurs personnalisées en hex qui ne matchent pas la charte
  //   - les unités créées avant l ajout de la colonne branche
  // Tourne 1× par cold start.
  const allUnites = await db
    .prepare("SELECT id, name, couleur, branche FROM unites")
    .all<{ id: string; name: string; couleur: string | null; branche: string | null }>();
  for (const u of allUnites) {
    const spec = inferBrancheSGDF(u.name);
    if (!spec) continue;
    if (u.branche === spec.code && u.couleur === spec.couleur) continue;
    await db
      .prepare('UPDATE unites SET branche = ?, couleur = ? WHERE id = ?')
      .run(spec.code, spec.couleur, u.id);
  }

  // Backfill : rétro-mapping des écritures importées CSV sans unite_id.
  // Le mapping initial (BRANCHE_TO_CODE hardcodé sur 7 labels) ne couvrait
  // pas "Groupe", "AJUSTEMENTS" et les variantes de label. Maintenant
  // qu'on matche par unites.name normalisé, on peut rétro-fixer en
  // extrayant la branche depuis les notes : `Import Comptaweb XXX — Branche`.
  // Idempotent : ne touche que les rows avec unite_id IS NULL.
  //
  // Statut cible post-Task 5/6 : `mirror` (ancien `saisie_comptaweb` → mirror).
  const orphanEcritures = await db
    .prepare(
      `SELECT id, group_id, notes
       FROM ecritures
       WHERE unite_id IS NULL
         AND status = 'mirror'
         AND notes LIKE 'Import Comptaweb %—%'`,
    )
    .all<{ id: string; group_id: string; notes: string | null }>();
  if (orphanEcritures.length > 0) {
    // Cache unite name → id par groupe pour éviter N requêtes.
    const unitesAll = await db
      .prepare('SELECT id, group_id, name FROM unites')
      .all<{ id: string; group_id: string; name: string }>();
    const norm = (s: string) =>
      s.toLowerCase().trim().replace(/\s+/g, ' ');
    const unitesByGroupAndName = new Map<string, string>();
    for (const u of unitesAll) {
      unitesByGroupAndName.set(`${u.group_id}|${norm(u.name)}`, u.id);
    }
    for (const ecr of orphanEcritures) {
      const m = ecr.notes?.match(/—\s*(.+)$/);
      if (!m) continue;
      const branche = m[1].trim();
      const candidates = [
        norm(branche),
        norm(branche).replace(/[-/]/g, ' '),
        norm(branche).replace(/-/g, '/'),
        norm(branche).replace(/\//g, '-'),
      ];
      let uniteId: string | undefined;
      for (const c of candidates) {
        uniteId = unitesByGroupAndName.get(`${ecr.group_id}|${c}`);
        if (uniteId) break;
      }
      if (!uniteId) continue;
      await db
        .prepare('UPDATE ecritures SET unite_id = ? WHERE id = ?')
        .run(uniteId, ecr.id);
    }
  }

  // Phase 2 budgets : ajout du lien activité sur les lignes budget pour
  // la réconciliation prévu vs réel. Idempotent.
  const bdgCols = await db
    .prepare('PRAGMA table_info(budget_lignes)')
    .all<{ name: string }>();
  const hasBdg = (name: string) => bdgCols.some((c) => c.name === name);
  if (!hasBdg('activite_id')) {
    await db.exec('ALTER TABLE budget_lignes ADD COLUMN activite_id TEXT REFERENCES activites(id)');
  }
  // CREATE INDEX après l'ALTER.
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_budget_lignes_activite ON budget_lignes(activite_id)',
  );

  await migrateKmColumns(db);
  await migrateSignaturesSuperseded(db);

  // Doublons d'unités/activités créés par l'ancienne sync des référentiels au
  // passage d'exercice (ADR-041, constat 2026-10-15). Idempotent : sans
  // doublon, ne fait que lire.
  await fusionnerDoublonsReferentiels(db);

  // Multi-ventilation (S0, 2026-07-08) : relie N lignes ecritures d'une
  // même pièce AVANT que comptaweb_ecriture_id soit connu. Nullable
  // (mono-catégorie = null). Cf. doc/specs/2026-07-08-ecriture-multi-ventilation-design.md
  const ecrCols = await db
    .prepare('PRAGMA table_info(ecritures)')
    .all<{ name: string }>();
  const hasEcr = (name: string) => ecrCols.some((c) => c.name === name);
  if (!hasEcr('ventilation_group_id')) {
    await db.exec('ALTER TABLE ecritures ADD COLUMN ventilation_group_id TEXT');
  }
  // CREATE INDEX après l'ALTER.
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_ecritures_ventilation_group ON ecritures(ventilation_group_id)',
  );

  // Fusion de brouillons (ticket #49) : un brouillon absorbé pointe
  // l'écriture qui l'a absorbé. Nullable, aucun backfill.
  if (!hasEcr('fusionne_dans_id')) {
    await db.exec('ALTER TABLE ecritures ADD COLUMN fusionne_dans_id TEXT');
  }
  await db.exec(
    'CREATE INDEX IF NOT EXISTS idx_ecritures_fusionne_dans ON ecritures(fusionne_dans_id)',
  );

  // Écriture annoncée avant sa ligne bancaire (ticket #70) : le scan la
  // rattache à la ligne qui arrive. Nullable, aucun backfill.
  if (!hasEcr('attend_ligne_bancaire')) {
    await db.exec('ALTER TABLE ecritures ADD COLUMN attend_ligne_bancaire INTEGER');
  }

  ensured = true;
}
