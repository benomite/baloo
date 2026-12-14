<!-- BEGIN:nextjs-agent-rules -->
# This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` before writing any code. Heed deprecation notices.
<!-- END:nextjs-agent-rules -->

---

# Pièges techniques rencontrés en prod

Mémo des bugs subtils qui ont planté la prod et la façon de les éviter. À jour : 2026-05-04.

## Next 16

### `'use server'` ≠ helpers serveur
Tout export d'un fichier marqué `'use server'` est traité comme une **server action serializable** exposée au client. Les helpers de lecture côté serveur (genre `isWelcomeBannerDismissed()`) ne doivent **pas** vivre dans un fichier `'use server'`, sinon Next plante au runtime prod (le dev / build local sont plus permissifs).

- ✅ `lib/actions/foo.ts` (`'use server'`) → server actions appelées depuis `<form action={...}>`.
- ✅ `lib/foo-helpers.ts` (sans `'use server'`) → helpers de lecture, importés par les server components.
- ❌ Mélanger les deux dans le même fichier.

Vu le bug : commit `80aeae4` (fix `isWelcomeBannerDismissed` qui plantait la home).

### `force-dynamic` quand la page utilise cookies / headers / auth
Par défaut, Next 16 tente de **prérendre statiquement** les pages. Si la page utilise `cookies()`, `headers()`, ou `auth()` (NextAuth), ça plante au build avec `Dynamic server usage: Route X couldn't be rendered statically because it used 'headers'`. La trace pète **silencieusement** au build et la prod retourne un 500.

Pour les pages dynamiques par nature (auth, lecture cookie), ajouter au top du fichier :

```ts
export const dynamic = 'force-dynamic';
```

Vu le bug : commit `58c448a` (home).

## Vercel

### Filesystem read-only sauf `/tmp`
`/var/task` (le code déployé) est **lecture seule** sur Vercel. Toute écriture côté serveur doit aller dans `/tmp` — qui est **éphémère** par invocation lambda (perdu au cold start, mais conservé tant que la lambda reste chaude).

Conséquence : pas de cache filesystem persistant côté serveur. Pour persister inter-cold-start, passer par la BDD ou un blob store.

Vu le bug : commit `ee67804` (cache session Comptaweb dans `/tmp`).

### Détection
Variable `process.env.VERCEL` est définie automatiquement sur Vercel (valeur `'1'`). Utile pour switcher des paths.

```ts
const DATA_DIR = process.env.VERCEL ? '/tmp' : resolve(__dirname, '../../data');
```

### Plafond edge du body serverless (~4,5 Mo)
L'edge Vercel rejette tout body de requête au-delà d'environ 4,5 Mo, **avant** la fonction, avec un 413 opaque. `serverActions.bodySizeLimit` (côté Next) n'y change rien, et la server action ne peut renvoyer aucun message clair. Ne jamais faire transiter un fichier utilisateur par une server action ou un route handler.

Les justificatifs partent donc **directement du navigateur vers Vercel Blob** (ADR-042) : `useJustifUploads` + `<UploadedJustifInputs>` côté client (`FileMultiUploader`, `FileDrop`, `JustifMultiCapture` les utilisent), puis `resolveTeleversementsFromForm` + `attachTeleversement` dans la server action, qui ne reçoit que des références. Pour un nouveau formulaire avec pièces, réutiliser ces briques plutôt qu'un `<input type="file" name>`.

Le callback `onUploadCompleted` ne part jamais en dev local, car il exige une URL publique. Le repli serveur (inscription au submit) n'existe que hors prod.

Vu le bug : PDF de 12,8 Mo refusé le 2026-08-17 (ticket #28).

### Logs CLI quasi inutilisable
`vercel logs <url>` ne retourne que les **nouveaux** logs en streaming, jamais l'historique. Pour debugger un crash passé, le mieux est d'avoir un journal d'erreurs interne (cf. `/admin/errors` + `logError()` dans `lib/log.ts`).

## libsql / Turso

### `ALTER TABLE ADD COLUMN ... NOT NULL DEFAULT` parfois refusé
Selon la version de libsql remote, `ALTER TABLE foo ADD COLUMN status TEXT NOT NULL DEFAULT 'a_traiter'` peut planter. **Convention** : ajouter la colonne nullable + backfill explicite, garder le `NOT NULL` au `CREATE TABLE` initial pour les BDDs vierges.

```sql
-- ✅ idempotent
ALTER TABLE foo ADD COLUMN status TEXT DEFAULT 'a_traiter';
UPDATE foo SET status = 'a_traiter' WHERE status IS NULL;
```

Vu le bug : commit `408d6b9` (workflow abandons).

### `CREATE INDEX` doit venir APRÈS l'`ALTER TABLE` qui crée la colonne
Dans `business-schema.ts`, le `CREATE TABLE IF NOT EXISTS` est un **no-op** sur les BDDs existantes. Donc une nouvelle colonne ajoutée au schéma déclaratif ne sera pas créée par cette voie. Si un `CREATE INDEX` qui suit immédiatement référence cette nouvelle colonne, il plante avec `no such column: X`.

Convention :
- Définition complète au `CREATE TABLE` dans `business-schema.ts`.
- Migration `ALTER TABLE ADD COLUMN` dans `auth/schema.ts` (qui tourne après).
- `CREATE INDEX` sur la nouvelle colonne **dans `auth/schema.ts` après l'ALTER**, **pas** dans `business-schema.ts`.

Vu le bug : commit `408d6b9` (CREATE INDEX `idx_abandons_status` qui plantait `ensureBusinessSchema` → cassait l'auth en boucle).

### Tables lazy-init via service
Certaines tables (`depots_justificatifs`) ne sont **pas** dans `business-schema.ts` mais créées par leur service en lazy-init :

```ts
// lib/services/depots.ts
let schemaEnsured = false;
export async function ensureDepotsSchema(): Promise<void> {
  if (schemaEnsured) return;
  // CREATE TABLE IF NOT EXISTS depots_justificatifs ...
  schemaEnsured = true;
}
```

Si tu fais une query directe sur la table sans passer par le service (par ex. depuis une page qui ne fait que `getAdminCounts`), il faut **appeler `ensureXSchema()` toi-même** sinon la table peut ne pas exister. Toujours exporter ces helpers.

Vu le bug : commit `58c448a` (home `getAdminCounts` qui tapait `depots_justificatifs` sans ensure).

### CHECK SQL `users.statut`
La table `users` a une CHECK existante :

```sql
statut TEXT NOT NULL DEFAULT 'actif' CHECK(statut IN ('actif', 'suspendu', 'invite', 'ancien'))
```

Pas de valeur `'inactif'` autorisée — utiliser `'ancien'` pour désactiver un membre qui a quitté le groupe. Convention validée car `personnes` utilise déjà cette valeur.

Vu le bug : commit `6953b31` (gestion membres qui tentait `'inactif'`).

### CHECK SQL en général : à éviter pour les workflows
Pour les nouvelles tables avec des champs `status` / workflow, **ne PAS** mettre de CHECK SQL. La validation des valeurs et des transitions vit côté code (cf. ADR-019, ADR-022). Sinon ajouter un nouveau status nécessite une migration de table (DROP CHECK n'existe pas en SQLite, recréation complète obligatoire).

### Backticks dans commentaires SQL d'un template literal TS
Le bloc SQL de `business-schema.ts` est un template literal :

```ts
await db.exec(`
  -- abandons_frais : avec submitted_by_user_id intégré, status...
  CREATE TABLE IF NOT EXISTS abandons_frais (...)
`);
```

Si un commentaire SQL contient un backtick (par exemple en mettant un nom de colonne entre `` ` ``), le template literal TS se ferme prématurément et le code ne compile plus. Utiliser apostrophes ou guillemets simples dans les commentaires SQL.

Vu le bug : commit `1253841` (commentaire avec `` `donateur` `` qui cassait TS).

## Import CSV Comptaweb

Tout le pipeline d'import (`lib/services/comptaweb-import.ts`) a un piège
fondamental : le CSV peut produire **plusieurs ventilations distinctes
au même tuple** `(date, amount, type, piece, description)` qui ne se
différencient que par la **catégorie**. Tout matching qui ignore `cat`
fusionne ces ventilations et perd des données. Tout matching qui
ignore une autre dimension (description, piece) idem.

### Matching cascade UPSERT
L'ordre des lookups dans `upsertEcriture` est critique :

```ts
const existing =
  (await findExact.get(...)) ||              // tout égal y compris cat
  (args.piece ? findByPieceCat(...) : null) || // piece+cat (piece NON null)
  (args.piece ? findByPiece(...) : null);     // piece seul (piece NON null)
```

- `findExact` doit comparer **toutes** les colonnes d'identité :
  `date+amount+type+piece+description+category_id` (avec COALESCE pour
  les nullables).
- `findByPieceCat` et `findByPiece` doivent être **conditionnés à
  `piece` non vide** : sinon `COALESCE(piece, '') = ''` matche n'importe
  quelle écriture sans piece, fusionnant des ventilations distinctes.
- **Pas de `findByCat` sans piece** : confond 2 ventilations à mêmes
  date/amount/type/cat (ex. LeRest 24€ Cotisations Impeesa vs Ruseva
  24€ Cotisations Impeesa, mêmes 20/12/2025).

Vu les bugs : commits `9e3475e`, `eeaf030`, `434e6fe`.

### Mapping nature CSV → category_id : utiliser `comptaweb_nature`

La table `categories` a un champ `comptaweb_nature` qui contient le
**libellé exact** que Comptaweb met dans la colonne `Nature` du CSV
(ex. `"Participation au Fct du Mouvement"`). Le champ `name` est le
libellé "humain" plus long (ex. `"Participation au fonctionnement du
mouvement"`).

Matching à faire dans cet ordre :
1. **Exact sur `comptaweb_nature`** (priorité : 100% fiable)
2. Exact sur `name` (fallback)
3. Fuzzy sur `name` (startsWith/includes — dernier recours)

Le fuzzy seul échoue sur les abréviations ("Fct" ≠ "fonctionnement").
Quand le mapping rate, la ventilation se retrouve avec `category_id =
null` ; au re-import suivant `findExact` ne match plus l'écriture
précédente (qui avait cat correct via une chance fuzzy passée), et un
**doublon** est créé.

Vu le bug : commit `36cf6da`.

### Dédup et cleanup orphelins : critère = identité complète

`dedup-ecritures.ts` groupe par `(date, amount, type, piece, description,
category_id)` — les 6 champs d'identité d'une écriture. Un critère plus
laxiste fusionne des ventilations distinctes (ex. mestre 568€
Participation piece=10 vs chabrol 568€ Cotisations piece=6).

Le cleanup orphelins (`findOrphansWithoutCategory`) cherche pour chaque
écriture cat=null une "twin" cat-définie avec mêmes
`(date, amount, type, piece, description)`. **Garde-fou** : il ne
propose la suppression que si exactement 2 écritures partagent
`(date, piece, description)` toutes catégories confondues. Si > 2,
c'est un regroupement multi-ventilations (ex. ESP-2501 27/09 a 7
ventilations dont Cotisations 20€ ET Dons 20€) — l'orphelin pourrait
être l'une d'elles, suppression dangereuse.

Vu le bug : commit `7989125` (cleanup avait supprimé Dons 20€ ESP-2501
en la prenant pour un doublon de Cotisations 20€ ESP-2501).

### `numero_piece` : l'import CSV l'upper-case, la sync garde la casse CW

`groupRows` (`comptaweb-import.ts`) majuscule le n° de pièce pour grouper
les lignes d'une même écriture — et cette valeur upper-casée finit
**stockée** dans `ecritures.numero_piece`. La sync miroir, elle, écrit la
casse réelle lue sur CW. Donc la même pièce existe sous deux casses selon
la porte d'entrée, et toute comparaison brute (`numero_piece = ?`) rate
l'appariement.

Comparer les pièces **uniquement** via `normalizePieceKey`
(`ecritures-sync-reconcile.ts`) : lower + désaccentuation + espaces. Le
repli doit se faire en **JS, pas en SQL** — `lower()` SQLite ne replie que
l'ASCII, donc `PC25- 01 À 05` ≠ `pc25- 01 à 05` survivrait à un `lower()`
en SQL. Corollaire de perf : filtrer en SQL sur le montant (sélectif) et
appliquer le discriminant pièce en JS.

Vu le bug : 2026-07-28, 12 paires de doublons en prod (import CSV du
2026-04-19 + première sync miroir du 2026-06-01) — lignes en double dans
la vue Année et totaux par unité double-comptés. Les deux comparaisons
fautives étaient dans `loadVentCandidates` et la détection des
« ventilations détachées » de `sync-cycle.ts`.

### Encoding CSV : Windows-1252

L'export Comptaweb est en **Windows-1252** (Excel français), pas UTF-8.
Lecture obligatoire via :
```ts
const content = new TextDecoder('windows-1252').decode(buffer);
```
Sinon les colonnes "Dépense" / "Dépôt" deviennent illisibles → totaux
à zéro et lignes mal classées comme transferts internes.

Vu le bug : commit `4a19d70`.

### Outils de debug

`web/scripts/audit-csv-totals.ts` : calcule les totaux dépenses/recettes
attendus en parsant le CSV en local (sans toucher la BDD). Sert à
vérifier que `solde Baloo synced ≈ solde compte de résultat Comptaweb`.

`web/scripts/audit-csv-matching.ts` : trace les groupes du CSV pour
diagnostic du parser sans appel BDD.

```bash
pnpm tsx scripts/audit-csv-totals.ts <chemin-csv>
```

## Réconciliation Comptaweb (sync miroir descendant, ADR-035)

Pièges rencontrés au dogfood prod du 2026-06-01 (la sync descendante : CW
écrase, suppressions, imports, enrichissement détail). Voir
`lib/services/sync-cycle.ts` + `lib/comptaweb/ecriture-detail-scrape.ts`.

### `categories` est un référentiel NATIONAL — pas de `group_id`

Contrairement à `unites` / `activites` (par groupe, avec `group_id`), la
table `categories` est partagée entre tous les groupes : **elle n'a pas de
colonne `group_id`**. Toute requête `SELECT ... FROM categories WHERE
group_id = ?` lève `LibsqlError: no such column: group_id`.

Mapping nature CW → catégorie : `WHERE comptaweb_nature = ? OR name = ?`
(sans group_id). Cf. aussi la cascade de matching `comptaweb_nature` >
`name` documentée plus haut (« Import CSV »).

Vu le bug : le résolveur catégorie de la sync filtrait sur `group_id` → SQL
error → le throw remontait et **effaçait toute l'imputation** (activité +
unité comprises) de l'écriture. D'où la règle suivante.

### Enrichissement multi-référentiels : résoudre chaque champ indépendamment

Quand on résout plusieurs ids depuis un scrape (activité, unité, catégorie),
**isoler chaque résolution dans son propre try/catch**. Sinon l'échec d'un
seul référentiel (colonne absente, table vide) fait perdre **tous** les
autres champs déjà résolus. Pattern dans `fetchDetailIds` (`sync-cycle.ts`).

### `comptaweb_synced` est un flag SÉPARÉ de `status`

Le badge UI « Local » / « Synchro CW » (`EcritureStatePair`,
`comptaweb_synced === 1`) ne lit **pas** `status`. Une écriture peut être
`status='mirror'` ET `comptaweb_synced=0` → affichée « Local » à tort. Toute
transition vers l'état miroir doit poser **les deux** (`status='mirror'` +
`comptaweb_synced=1`). Idem `deleteDraft`/promotion existants.

### Page détail CW `/recettedepense/<id>/afficher` : ventilation en colonnes

L'imputation (nature / activité / branche-pôle) n'est PAS une liste de
paires libellé/valeur : c'est un **tableau de ventilation** avec un `<thead>`
colonnes `Montant | Nature | Activité | Branche / Pôle` et une (ou plusieurs)
ligne(s) `<tbody><tr><td>` de valeurs. Parser = repérer la table dont le
thead contient « Nature » ET « Activité », mémoriser l'index de colonne, lire
la 1ʳᵉ ligne de données. (`parseEcritureDetailHtml`.)

La page **`/modifier`** renvoie une **500** (`Variable
"ecritures_comptables_enfants" does not exist`) pour certaines écritures →
ne pas s'y fier, rester sur `/afficher`.

### Grain canonique d'une écriture Baloo = la VENTILATION

Une écriture Comptaweb peut avoir **plusieurs ventilations** (regroupement :
491 € = 481 Formation/LJ + 10 Cotisations/PC). L'import CSV crée **une
écriture Baloo par ventilation** (catégories/unités distinctes → indispensable
aux budgets). Toute synchro doit respecter ce grain : **ne jamais créer
d'écriture agrégée** au niveau « écriture CW » (sinon doublon = double
comptage). La liste `?m=1` ne montre que le total → il faut lire le **détail**
(`parseEcritureDetailHtml` renvoie toutes les ventilations) et réconcilier au
grain ventilation (`reconcileVentilations` / `processCwEcriture` dans
`sync-cycle.ts`). L'appariement ventilation ↔ écriture Baloo se fait par
**montant** (+ absorption des écritures CSV non reliées via date+type+montant).

### Scrape CW server-side : `fetchHtml` lève `ComptawebSessionExpiredError`

`fetchHtml` (redirect manuel) **throw** `ComptawebSessionExpiredError` sur une
redirection vers login/Keycloak. Pour un scrape qui doit survivre à une
session stockée expirée, wrapper dans `withAutoReLogin` (re-login auto via
`COMPTAWEB_USERNAME/PASSWORD`). Diagnostic : un scrape qui « ne ramène rien »
sans erreur évidente → vérifier `/admin/errors` (le type d'erreur, ex.
`LibsqlError` vs `ComptawebSessionExpiredError`, oriente vite la cause).

### Un timeout Vercel laisse le run bloqué en `status='running'` (pas `failed`)

`runSyncCycle` n'écrit `status='failed'` + `error_message` que dans son
`catch`. Si la **lambda est tuée par le timeout** (`maxDuration = 60 s` sur
`/api/sync/run`, cold start inclus), le `catch` ne tourne jamais : la ligne
`sync_runs` reste `status='running'` sans message. Après 60 s
(`RUNNING_LOCK_MS`), `getSyncStatus` renvoie `is_running=false` mais
`last_run.status='running'` → l'UI tombait alors en « stale », **pas** en
échec. C'est une part des « échecs » mystérieux côté terrain.

Signalé et expliqué depuis 2026-07-04 : `SyncStatusButton` détecte
`last_run.status==='running' && is_running===false` comme état **« interrompue »**
et le passe à `describeSyncError({status:'running'})`. Ce module
(`components/sync/describe-sync-error.ts`, pur/testable) traduit aussi les
`err.message` bruts en messages parlants + action (session expirée / creds
absents / Keycloak-MFA / structure CW changée / 5xx), avec fallback qui
préserve toujours le message brut. Le libellé « Échec » ouvre désormais une
**popover** de diagnostic au clic au lieu de relancer aveuglément.

### L'exercice CW est un contexte de SESSION, les ids CW entrelacent les exercices

Constaté en live le 2026-09-11. Dans Comptaweb, l'exercice (01/09 → 31/08) n'est
pas un filtre d'URL : c'est le **contexte de la session PHP** (menu « Changement
de contexte → Exercice », form `POST /exercice/upd?id=<exo courant>` avec
`exercice_change[identifiants_exercices]` + CSRF `exercice_change[_token]`).
Chaque session a le sien : un navigateur basculé sur 26/27 ne change rien à la
session serveur de Baloo, restée sur 25/26. Un login frais arrive (observé
2026-09-11) sur l'exercice pas encore clôturé.

Tout ce qu'on scrape est découpé par ce contexte :

- `/recettedepense` = **tout l'exercice du contexte** ; `?m=1` n'est qu'un
  marqueur de menu (les scopes `recent` et `exercice` de la sync lisent la même
  chose).
- `/rapprochementbancaire` : les lignes bancaires sont aussi réparties par date
  d'opération (en 25/26 : rien après le 31/08 ; en 26/27 : rien avant le 01/09).
- Une création datée hors de l'exercice du contexte est **refusée en silence**
  (302 ailleurs que sur la fiche, cf. `createEcriture`).

Piège pour la réconciliation : les ids d'écriture CW forment **une seule
séquence** pour tous les exercices. Pendant la clôture (septembre), on saisit
l'ancien ET le nouveau exercice, donc leurs ids s'entrelacent. Une plage
`[min(cwId), max(cwId)]` du snapshot contient alors des écritures de l'autre
exercice, jamais listées → faussement `supprimee_cw`. `reconcile` borne donc
la détection des suppressions aux **dates de l'exercice couvert par le
snapshot** en plus de la plage d'ids. Ne jamais revenir à un critère id seul.

### Unités et activités : Comptaweb les renumérote à chaque exercice

« Groupe » vaut 904730 en 2025-2026 et 1001727 en 2026-2027 ; même chose pour
les activités. Les natures (référentiel national) et les modes de paiement,
eux, gardent leur ID. Conséquences :

- **Ne jamais envoyer `unites.comptaweb_id` / `activites.comptaweb_id`** à
  Comptaweb : c'est le dernier ID vu, potentiellement celui d'un autre
  exercice. L'ID à envoyer se lit dans `referentiels_cw_exercice` pour
  l'exercice de la date de l'écriture (`lookupReferentielCwId`).
- **Ne jamais identifier une unité / activité locale par son ID CW seul** :
  c'est le nom qui fait l'identité (ADR-041).

Vu le bug : 2026-10-15, toutes les unités et activités recréées en double
(GR / GR2…) par la sync des référentiels au passage à 2026-2027.

### Sous-lignes DSP2 : montants en VALEUR ABSOLUE, le signe est sur le parent

Le détail DSP2 d'une ligne bancaire (« PAIEMENT C. PROC … », un paiement carte
regroupant plusieurs commerçants) affiche les montants des sous-lignes en
**valeur absolue** (`47,94`, `96,75`…), alors que le sens dépense/recette ne
vit que sur la **ligne parent** (`-186,44`). Invariant à préserver :
**`montantCentimes` est signé partout**. `parseEcritureBancaire`
(`ecritures-bancaires.ts`) reporte donc le signe du parent sur chaque
sous-ligne (`sign * Math.abs(sl)`). Sans ça, `type = montant < 0 ? depense :
recette` classe toutes les sous-lignes d'un paiement carte en **recette** →
faux drafts positifs, faux affichage vert en rapprochement, mauvais sens envoyé
au MCP.

Vu le bug : 2026-07-02 (paiement C. PROC dont les 6 sous-lignes remontaient en
recette). Fix à la **source** (parsing) → répare d'un coup les drafts,
`ecritures-from-bancaire`, l'affichage `rapprochement/page.tsx` et le MCP.

**Mais le signe du parent n'est qu'un défaut** : un paiement C. PROC débiteur
peut regrouper un **remboursement commerçant**. Seul le total parent le trahit
(somme des sous-lignes ≠ parent). `signerSousLignes` inverse alors le jeu de
sous-lignes qui équilibre **exactement** le parent, s'il est **unique** ; un
écart sans combinaison exacte (erreur de relevé) ou ambigu garde le signe du
parent. Vu le bug : 2026-09-13, Getaround +9,23 € dans une ligne à -340,98 €
(ligne 19182303), passé en dépense puis validé tel quel dans CW.

### Corriger des drafts déjà mal orientés : self-heal en place, pas de delete

Un draft bancaire déjà créé à tort (ex. sous-ligne DSP2 en recette avant le fix
ci-dessus) est **reconnu « existant »** au scan suivant (clé
`ligne_bancaire_id + sous_index`) et n'est donc jamais recréé — il ne se
corrige pas tout seul par la simple régénération. `scanDraftsFromComptaweb`
embarque un **self-heal** : quand le `type` d'un draft ne colle plus au sens du
candidat recalculé, il recale **sur place** `type` + `justif_attendu`
(compteur `corriges`), en tournant à chaque `sync_run` (via `sync-cycle.ts`).

Pourquoi en place et pas delete+recreate : le `type` d'une écriture bancaire
est **100% généré** (absent de `INLINE_FIELDS_*`, jamais éditable à la main),
et la correction ne touche **que** `type` + `justif_attendu`. Tout le reste —
imputation, **lien dépôt (`depots_justificatifs.ecriture_id`)**, justifs, notes,
montant absolu, id de l'écriture — reste intact. Donc **rien à réassocier**
côté dépôts. Seule barrière : ne jamais toucher une écriture déjà matérialisée
dans Comptaweb (`status ≠ 'draft'` ou `comptaweb_ecriture_id` non nul) — cf.
garde-fou `corrigeable` dans `drafts.ts`.

### Le détail DSP2 arrive APRÈS coup : l'agrégat déjà justifié devient un doublon invisible

La banque ne publie le détail commerçant d'un « PAIEMENT C. PROC » qu'à la
**clôture du relevé mensuel** (constat 2026-08-17 : détail présent jusqu'au
31/07, absent pour tout août). Séquence typique, donc **récurrente chaque
début de mois** :

1. la ligne est scrapée sans sous-ligne → un draft « ligne entière » est créé ;
2. le trésorier l'impute et y rattache ses justifs / son dépôt ;
3. des semaines plus tard le détail apparaît → un draft par sous-ligne s'ajoute
   (clé `(ligne, sous_index)` → aucune collision) ;
4. `planStaleLineDrafts` veut retirer l'agrégat… mais la garde `hasAttachment`
   l'en empêche : **il reste en doublon, pour toujours et en silence**.

Le doublon est invisible pour `dedup-ecritures` : il groupe par description +
catégorie identiques, or l'agrégat est enrichi et le détail est brut ; et dès
N > 1 les montants diffèrent aussi. Ne pas compter dessus pour rattraper le
coup — cas réel ECR-2026-472 (agrégat, 2 justifs + 1 dépôt) vs ECR-2026-524
(sous-ligne nue), ligne 19130340, détecté seulement à la main.

`planLineHeal` traite les deux cas :

- **une seule sous-ligne** → l'identité est forcée : l'agrégat est **promu** à
  ce `sous_index` (heal en place, comme pour le `type`). Il garde son id, donc
  ses justifs, son dépôt et son imputation — rien à re-saisir, aucune FK cassée
  — et le jumeau nu créé entre-temps est supprimé. Penser à mettre à jour
  `libelle_origine` **et l'objet en mémoire** : sans ça l'étape de création ne
  reconnaît plus l'écriture (clé `sous_index + libelle_origine`) et recrée le
  doublon qu'on vient de résorber.
- **plusieurs sous-lignes** → le grain agrégé doit être reventilé à la main :
  on ne devine pas. L'agrégat est laissé intact et **signalé** (`supplantes`
  dans le résultat de scan, bandeau `/inbox` via `listAgregatsSupplantes`).

`description` ne suit le nouveau libellé brut que si le trésorier ne l'a jamais
renommée, et `notes` que si elle est encore celle générée à la création :
jamais d'écrasement d'une saisie.

### Clé de reconnaissance d'un draft bancaire : `sous_index + libelle_origine`, JAMAIS le montant ni l'id CW seul

`scanDraftsFromComptaweb` doit reconnaître qu'une sous-ligne bancaire est
« déjà représentée » par un draft. Deux pièges appris à la dure sur cette clé :

1. **`ligne_bancaire_id` seul ne suffit pas** : les ids de lignes bancaires CW
   sont **recyclés** entre transactions. Une écriture d'une autre transaction
   (souvent déjà validée) sous le même id bloquait la création du bon draft
   (bug DEGOMME 2026-07-03 : id 19105752 réutilisé, GABORIAUD masquait DEGOMME).

2. **Le montant ne doit PAS entrer dans la clé** : le montant d'un draft
   bancaire est **éditable** par l'utilisateur, justement pour corriger les
   erreurs de relevé (cas LECLERCGENAY 2026-07-04 : banque -217,10, dépense
   réelle -217,12 prouvée par le justif, relevé sous-comptant de 2 cts). Si le
   montant est dans la clé, dès qu'on le corrige le match échoue et un
   **doublon** au montant bancaire est recréé au scan suivant.

Clé retenue : **`sous_index` + `libelle_origine`** (libellé bancaire brut figé
à la création, stable, survit au renommage « titre parlant »). C'est le seul
discriminant fiable entre deux transactions sous un id recyclé, et il est
immunisé contre l'édition du montant. Le montant, lui, n'est jamais écrasé sur
un draft existant (self-heal `type` uniquement). Note : les erreurs de relevé
bancaire (somme des sous-lignes ≠ total ligne) restent un **arbitrage manuel**
assumé — Baloo ne « corrige » pas la banque.

### Supprimer un draft : toutes les FK vers `ecritures`, pas seulement celles du garde-fou

Le garde-fou « ne pas détruire une écriture qui porte une pièce »
(`planStaleLineDrafts`, `deleteDraftEcriture`) regarde `justificatifs`,
`depots_justificatifs` et `remboursements`. Mais **cinq** tables portent une FK
vers `ecritures(id)` : s'ajoutent `depots_especes`, `avances_camp` et
`inbox_suggestion_rejets`. Une écriture jugée « nue » par le garde-fou peut donc
être référencée quand même → `SQLITE_CONSTRAINT: FOREIGN KEY constraint failed`
au DELETE.

Deux règles qui en découlent :

- **Un rejet de suggestion inbox se purge avec son écriture.** Il porte sur la
  PAIRE (écriture, dépôt/remboursement) : sans l'écriture il ne filtre plus rien
  et ne fait que bloquer. D'où `purgeRejetsPourEcriture` (`inbox-rejets.ts`),
  appelée avant chaque DELETE de draft. C'est le seul de ces liens qui soit une
  préférence d'affichage — `depots_especes` / `avances_camp` sont des liens
  métier : eux doivent faire **échouer** la suppression, pas être sacrifiés.
- **Le scan de drafts est un balayage, pas une transaction.** Chaque ligne
  bancaire est traitée dans son propre try/catch (`lignes_en_erreur` + `logError`) :
  une ligne qui casse ne doit pas emporter les suivantes.

Vu le bug : 2026-09-05. Le trésorier avait rejeté une suggestion inbox sur
ECR-2026-538 (agrégat « PAIEMENT C. PROC » du 06/08, ligne 19166233). Quand le
détail DSP2 de cette ligne a été publié, la suppression de l'agrégat stale a
levé — et comme le `try` englobait la boucle entière, **les 20 lignes bancaires
suivantes n'ont plus jamais été traitées** : plus une seule ligne agrégée
éclatée en sous-lignes pendant trois semaines. Invisible de bout en bout :
`scanDraftsFromComptaweb` avale l'erreur, et `runSyncCycle` ignorait
`draftsResult.erreur` → `sync_runs` restait « ok / new_drafts 0 ». Ces erreurs
remontent désormais dans `sync_runs.error_message` + `/admin/errors`.

Piège de test associé : les fixtures de `drafts-*.test.ts` tournent en
`PRAGMA foreign_keys = OFF` — aucune n'aurait pu attraper ça. Toute régression
sur la suppression d'écriture se teste **FK ON** (cf. `drafts-stale-fk.test.ts`).

## Remboursements

### Éditer une demande validée : le statut doit redescendre avec les signatures

Une édition de fond (`updateMyRemboursement`) change ce sur quoi les validations
ont porté : les signatures deviennent caduques. Elles sont donc marquées
périmées (`signatures.superseded_at`) — **jamais supprimées**, c'est une preuve
d'audit — et le statut redescend à `a_traiter` via `planEditImpact`.

Sans ce reset (bug RBT-2026-030, 2026-08-17), la demande gardait un statut
`valide_tresorier` que plus aucune signature n'attestait : l'étape s'affichait
« (sautée) » dans le stepper, et surtout la demande était **définitivement
coincée** — aucune transition de `REMBOURSEMENTS_TRANSITIONS` ne redescend vers
`a_traiter`, donc le trésorier ne pouvait plus re-valider pour régénérer la
signature manquante.

Après `virement_effectue` / `termine`, l'édition de fond est refusée : l'argent
est parti, rouvrir la demande mentirait. L'édition limitée notes/RIB
(`patchNotesAndRib`) reste disponible.

Corollaire pour `signatures` : `listSignatures` / `verifyChain` / le chaînage de
`signDocument` ne voient que la chaîne COURANTE (`superseded_at IS NULL`). Sinon
une nouvelle signature hériterait d'un maillon qui ne correspond plus au contenu.

### Justificatif obsolète : `obsolete_at`, jamais de DELETE

Retirer une pièce remplacée passe par `marquerJustificatifObsolete`
(`justificatifs.obsolete_at`) : la ligne et le blob restent, l'affichage les
ignore. Le marquage n'est exposé que sur les justifs de **remboursement**
(bouton fiche demande, admin only), et le filtre `obsolete_at IS NULL` est posé
sur les chemins correspondants : `listJustificatifs`, les justifs vus depuis une
écriture (`viaRemboursement`), la conversion remb → dépôt, l'assignation
justif ↔ ligne.

⚠️ Les ~15 autres requêtes `FROM justificatifs` (dedup, sync readiness,
auto-match, overview, clôture) ne filtrent **pas** encore. C'est sans effet tant
que seuls les justifs de remboursement peuvent devenir obsolètes — mais si on
expose le marquage pour `entity_type='ecriture'`, il faut les traiter, sinon une
écriture comptera comme justifiée par une pièce retirée.

Piège tests : ajouter une colonne à `justificatifs` casse les `INSERT INTO
justificatifs VALUES (...)` positionnels des schémas de test. Nommer les
colonnes.

## Git / déploiement

### Pas de push sans accord explicite
Vercel auto-deploy sur push to main. Le user veut valider chaque déploiement → **jamais** `git push origin main` sans confirmation explicite ("push", "vasy push", "ok push"). Commit local OK, push à demander.

### Pas de preview Vercel pour `cook/*` et `epic/*`
`web/vercel.json` met `git.deploymentEnabled` à `false` pour `cook/*` et `epic/*` : un push ou une PR sur ces branches ne crée plus de déploiement. `main` (production) reste déployée.

Pourquoi : le 2026-12-14, Vercel a signalé le Function Storage (10 Go, plan gratuit) plein à 100 % à cause des previews de la cuisine ; il supprime alors les vieux déploiements, ce qui menace l'Instant Rollback (utilisé pendant la panne #53).

**Ne pas retirer cette règle.** Le test `src/lib/__tests__/vercel-config.test.ts` la garde (règles présentes, `main` non désactivée). Les previews déjà créées se purgent à la main dans le dashboard.

### Pattern `*.csv` du `.gitignore` ignore les **dossiers**
Si un segment d'URL contient un `.csv` (ex. `/api/ecritures/export.csv/route.ts`), git **ignore le dossier entier** à cause du pattern global `*.csv` et n'y descend pas pour appliquer une exception. Il n'y a pas de moyen propre de désignorer un dossier dont le nom matche le pattern.

Solution : renommer le segment d'URL (`/api/ecritures/export/` au lieu de `/api/ecritures/export.csv/`). Le `Content-Disposition: attachment; filename="..."` au runtime impose le bon nom au download de toute façon.

Vu le cas : commit `28fa2bd`.

### Branches feature, pas de commits direct sur main… sauf hot-fix prod cassée
Workflow standard : feature branch → push → merge ff sur main → push main → cleanup. Pour un hot-fix urgent quand la prod est cassée, commit direct sur main est OK avec accord du user.

## Service Worker PWA

Le SW peut servir un cache pourri pendant qu'un nouveau déploiement est en cours. Un `Cmd+Shift+R` (hard reload) bypasse le SW. À mentionner à l'utilisateur en cas de "ça plante toujours" alors que les curls anonymes répondent OK.

---

# Patterns mis en place

## Journal d'erreurs interne — `/admin/errors`

`logError(mod, message, err, data)` dans `lib/log.ts` :
- Émet en console (visible dans Vercel logs).
- **Persiste en BDD** dans `error_log` en fire-and-forget (table créée par `business-schema.ts`).
- Page `/admin/errors` (admin only) liste les non-résolues + toutes, avec stack et data en details, bouton "Marquer résolue" / "Ré-ouvrir".

Quand on instrumente une page qui plante en prod sans logs accessibles, wrapper les `await` :

```ts
async function trace<T>(mod: string, p: Promise<T>): Promise<T> {
  try { return await p; } catch (err) {
    logError(`home/${mod}`, 'await failed', err);
    throw err;
  }
}
```

Puis aller voir `/admin/errors` après la prochaine erreur. Convention : le `mod` doit pointer la fonction précise. **À retirer** une fois le bug identifié.

## Error boundary `(app)/error.tsx`

Sans `error.tsx` au niveau du group route, Vercel affiche le générique "This page couldn't load. A server error occurred." sans détail. Le boundary client affiche `error.message` (masqué en prod par Next pour pas leaker — seul le `digest` reste exploitable côté logs Vercel) et un bouton retry.

## Modules purs pour les transitions de workflow

Les guards de transition (`isAllowedRembsTransition`, `isAllowedAbandonTransition`) sont extraits en modules **purs** sans dépendance BDD :

- `lib/services/remboursements-transitions.ts`
- `lib/services/abandons.ts` (fonction `isAllowedAbandonTransition`)

Permet :
- Tests vitest unitaires sans setup BDD (cf. les 49 tests ajoutés au commit `e2cb928`).
- Réutilisation depuis plusieurs server actions sans copier-coller.

## Validation des règles métier côté code, pas en BDD

Tous les `status` de workflow (rembs, abandons, etc.) sont **TEXT sans CHECK SQL**. La validation des transitions vit dans des modules dédiés. Voir ADR-019 pour la justification originale (rôles users), étendu à tout workflow depuis.

## Tout lien doit poser sa sortie, et tout refus doit nommer sa cause

Deux manques qui se cumulent en cul-de-sac, appris sur le rattachement de dépôts (cas terrain 2026-08-03) :

1. **Un lien créable doit être défaisable.** `attachDepotToEcriture` refusait tout dépôt dont le `statut ≠ 'a_traiter'` : un rattachement était donc **définitif**, y compris quand il était faux. Comme un dépôt rattaché bloque la suppression de son écriture (garde-fou `countAttachments`), l'écriture visée devenait impossible à nettoyer — aucun chemin, ni UI ni MCP. D'où `detachDepotFromEcriture` (statut → `a_traiter`, `ecriture_id` → NULL, fichiers rapatriés vers le dépôt).

   Le détachement se fait **par UPDATE, jamais par DELETE** (cf. CLAUDE.md) et doit être chirurgical : ne rapatrier que les lignes `justificatifs` qui pointent vers l'écriture rattachée **ET** portent le préfixe `depot/<depotId>/`. Sinon on casse les copies partagées vers une 2ᵉ écriture (`shareDepotToEcriture`), les justifs uploadés en direct sur l'écriture, ou ceux d'un autre dépôt rattaché à la même écriture.

2. **Un garde-fou qui refuse doit dire quoi retirer.** « Suppression refusée : une pièce est attachée » ne disait ni laquelle, ni où aller la détacher — l'utilisateur était bloqué sans recours. `listAttachments` / `describeBlockers` (`ecritures-arbitrage.ts`) nomment chaque pièce et marquent celles qui ont un chemin de sortie ; la bannière d'arbitrage les affiche avec leur bouton. Corollaire : les fichiers issus d'un dépôt sont regroupés **sous** leur dépôt (les détacher = détacher le dépôt), sinon l'UI liste des pièces qu'aucune action ne peut enlever.

Deux détails à ne pas perdre :

- **Ne jamais faire tomber le garde-fou pour un libellé.** Les requêtes de libellé sont en try/catch avec repli sur l'id seul (colonne absente sur une base plus ancienne) : le **décompte** protège les données, le libellé n'est que du confort. Même esprit que « résoudre chaque champ indépendamment » plus haut.
- **Une requête par table, pas par écriture.** `listAttachmentsFor(db, ids[])` groupe en `WHERE ecriture_id IN (…)`. La bannière peut lister des dizaines de lignes, et chaque aller-retour libsql remote coûte.

---

# Conventions UI / UX user-facing

## Pas d'engagements de délai
Le user ne veut pas afficher de délais de réponse / prise en compte (ni "réponse sous 48h", ni "envoi sous 5 minutes", ni "CERFA reçu en quelques semaines"). Ces phrases créent un engagement implicite que personne ne peut tenir. Utiliser des formulations descriptives : "le CERFA arrivera par mail", "tu recevras un mail à chaque étape".

Seules **deadlines réglementaires SGDF** sont OK (ex. "avant le 15 avril N+1" pour les abandons) — c'est une contrainte légale, pas un engagement Baloo.

Vu : commit `49fe17a`.

## Affirmations fiscales / réglementaires : citer la source SGDF
Pas affirmer le "66% de réduction d'impôt" pour un CERFA d'abandon : c'est dépendant de la situation fiscale du donateur (tranche, plafond art. 200 CGI, contributions complémentaires). La doc SGDF officielle (`web/public/docs/fiche_abandon.pdf`) ne le mentionne pas — elle dit juste "réduction d'impôt sur le revenu (art 200 CGI)". Cette formulation est juste, suffisante, et n'engage pas Baloo sur un chiffre qui peut être faux dans certains cas.

Vu : commit `1253841`.
