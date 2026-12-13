# Mode dev — règles pour faire évoluer Baloo lui-même

Ce document est lu **uniquement** quand l'utilisateur demande explicitement de travailler sur Baloo en tant que projet (ajouter/modifier un skill, mettre à jour la doc, refactorer la structure, créer un ADR, etc.). En usage normal, Baloo est en mode assistant et ne touche pas à sa propre architecture.

## Déclencheurs du mode dev

L'utilisateur dit explicitement quelque chose comme :
- "on passe en mode dev"
- "on va modifier Baloo"
- "ajoute un skill pour X"
- "mets à jour la doc / la roadmap / un ADR"
- "refactor …"

Sans déclencheur explicite, **ne pas modifier** les fichiers de `doc/`, `sgdf-core/skills/`, `skills/`, ni la structure globale du projet.

## Principes généraux

1. **La doc est la source de vérité de la conception.** Avant tout changement structurel, lire les fichiers pertinents de `doc/` (en particulier `architecture.md`, `roadmap.md`, `decisions.md`).
2. **Toute décision structurelle nouvelle = un nouvel ADR** dans `doc/decisions.md`. Format : titre, date, statut, contexte, décision, conséquences. Incrémenter le numéro ADR-00X.
3. **Avant de coder dans `web/`, lire [`web/AGENTS.md`](../web/AGENTS.md)**. Liste les **pièges techniques** rencontrés en prod (`'use server'` files, `force-dynamic`, libsql remote, lazy-init schemas, CHECK SQL `users.statut`, etc.) et les **patterns** mis en place (journal d'erreurs interne, modules purs pour transitions, etc.). À consulter quand tu touches : migration BDD, page server component, server action, déploiement Vercel.
4. **Ne jamais "améliorer" sans raison** : la vision et la roadmap sont volontairement minimalistes. Pas de features spéculatives, pas de refactor cosmétique.
5. **Respecter la séparation générique / spécifique** (ADR-003 puis [ADR-013](decisions.md#adr-013--multi-user-dès-larchitecture-aucune-donnée-user-dépendante-en-git)). En cas de doute sur où placer une info : si elle est partageable avec un autre groupe SGDF → `sgdf-core/` (markdown, en git) ; si elle dépend d'un user ou d'un groupe spécifique → BDD (`data/baloo.db`, gitignored). Aucune donnée nominative ou financière dans le repo.
6. **Git discipline** : commits atomiques, messages en français au présent de l'indicatif. Voir la section "Git" plus bas.

## Ajouter ou modifier un skill

Référence : [`process-skills.md`](process-skills.md).

Règles :
- Un skill = un dossier dans `sgdf-core/skills/<nom>/` si générique, ou `skills/<nom>/` à la racine si spécifique au groupe — contenant au minimum un `SKILL.md`.
- Le `SKILL.md` suit la structure : *Quand l'utiliser*, *Informations nécessaires*, *Étapes*, *Pièges connus*.
- Un skill doit être compréhensible sans lire le reste du projet — autonome.
- Avant de créer un nouveau skill, vérifier qu'il n'en existe pas un similaire à compléter à la place.
- Lors de la modification d'un skill existant, éviter de casser son interface (ce qu'il demande en entrée, ce qu'il produit). Si c'est inévitable, noter le changement dans un ADR.

## Modifier la mémoire (BDD + `sgdf-core/`)

Note : la mémoire est aussi modifiée en **mode assistant** au fil de l'usage (notes, personnes, écritures via le MCP `baloo-compta`). Les règles ci-dessous concernent les modifications **structurelles** (refondre une table, ajouter une convention de notes, modifier le contenu de `sgdf-core/`).

- Suivre les conventions de [`memory-design.md`](memory-design.md) : faits atomiques, dates ISO, pas de résumés, mise à jour plutôt que suppression pour les infos qui deviennent obsolètes.
- Ne pas inventer de contenu. Si une info manque, demander à l'utilisateur plutôt que combler avec des suppositions.
- Avant d'ajouter un fichier, vérifier qu'un fichier existant ne couvre pas déjà le sujet.

## Modifier la doc (`doc/`)

- Garder chaque fichier **focalisé** sur son sujet. Ne pas dupliquer entre fichiers ; préférer les liens croisés.
- Mettre à jour `doc/README.md` si un fichier est ajouté ou renommé.
- Les dates écrites dans les docs doivent être des dates absolues (ISO 8601), pas des formulations relatives ("le mois prochain").
- Quand une décision change, **mettre à jour l'ADR existant** en passant son statut à "remplacé par ADR-00Y" et créer un nouvel ADR. Ne jamais réécrire l'historique d'un ADR accepté.

## Respect de la roadmap

Avant d'introduire une nouvelle dépendance, une nouvelle couche technique ou une nouvelle brique :

1. Vérifier dans [`roadmap.md`](roadmap.md) qu'elle n'est pas **volontairement exclue** de la phase actuelle.
2. Si elle l'est, **demander confirmation** à l'utilisateur avant de procéder. La roadmap est un garde-fou contre la sur-ingénierie ; la contourner doit être un choix conscient.
3. Si c'est accepté, créer un ADR pour documenter la décision.

## Backlog produit → issues GitHub (depuis 2026-07-06)

Le **backlog** (features cadrées, non planifiées) vit dans les **issues GitHub** (label `backlog`), plus dans `roadmap.md`. Les **4 phases** sont des **milestones**.

- Consulter le backlog : `gh issue list --label backlog`. Lire une entrée : `gh issue view <N>`.
- Ajouter une idée cadrée : `gh issue create --label backlog --milestone "Phase 2 — …"` avec le gabarit (besoin / design retenu / points à cadrer / tests / fichiers de référence).
- Quand on attaque une issue : brainstorming → spec (`doc/superpowers/specs/`) → plan (`doc/superpowers/plans/`) → implémentation. Fermer via `Closes #N` dans le commit/PR.
- **Restent en markdown** (pas en issues) : ADRs (`decisions.md`), specs/plans de chantier (`doc/superpowers/`), vision et narratif de cap (`roadmap.md`).
- `gh` est authentifié en local (compte `benomite`, scope `repo`) — utilisable en headless.

## Sécurité

- Ne jamais commiter de secrets, tokens, clés d'API, RIBs, mails exportés, pièces justificatives. Le `.gitignore` doit rester strict — si on y touche, c'est toujours pour **ajouter** des exclusions, rarement pour en retirer.
- Les données spécifiques au groupe (BDD : personnes, comptes, montants, etc.) ne doivent jamais être copiées dans `sgdf-core/` ni dans `doc/`, même par erreur. En cas de doute, ne rien déplacer et demander.
- Si on envisage un remote git, **vérifier qu'il est privé** avant tout push.

## Git

- Repo local pour l'instant, pas de remote (à décider plus tard).
- Un commit = un changement cohérent. Pas de "wip" ni de gros commits mélangeant plusieurs sujets.
- Messages en français, présent de l'indicatif, style court : *"ajoute skill remboursement"*, *"corrige convention de date dans memory-design"*, *"ADR-007 : vector store en phase 3"*.
- Branches : pas de workflow branches pour l'instant (solo, petit projet). Si ça évolue, documenter ici.
- Ne jamais utiliser `--no-verify`, `--force`, ni `git reset --hard` sans validation de l'utilisateur.

## Checklist avant de "finir" un changement en mode dev

- [ ] La doc concernée est à jour (README du dossier, fichier thématique, ADR si décision structurelle).
- [ ] Aucun secret ni donnée perso n'a été introduit dans les fichiers trackés.
- [ ] La séparation générique (`sgdf-core/`, en git) vs spécifique (BDD, gitignored) est respectée. Aucune donnée nominative ou financière dans le repo.
- [ ] Si un nouveau pattern est introduit, il est documenté quelque part dans `doc/`.
- [ ] **Parité MCP ↔ app** (cf. [ADR-038](decisions.md#adr-038--parité-mcp--app-comme-invariant)) : si le changement ajoute/modifie une opération métier dans un domaine exposé en MCP, le tool MCP correspondant est créé/mis à jour **via la même logique métier** (service partagé, pas de logique dupliquée) — ou l'asymétrie est volontaire et notée dans l'ADR-038. Le test `web/src/lib/mcp/__tests__/parity.test.ts` le vérifie : toute server action / route d'écriture doit avoir une ligne dans `web/src/lib/mcp/parity-map.ts` (`{ mcp: '<tool>' }` ou `{ exception: '<raison>' }`), sinon il échoue. Ne pas laisser le MCP diverger de l'app.
- [ ] Commit atomique avec un message clair.
- [ ] L'utilisateur a été informé de ce qui a été fait (résumé court en fin de réponse).

## Pièges techniques connus côté webapp

Documentés ici pour ne pas y retomber. Un nouveau piège = une nouvelle entrée.

### FormData et FK SQLite : `""` ≠ `null`

Quand un `<select>` HTML pointe sur une option vide, ou qu'un `<input>` texte est laissé vide, `formData.get('xxx')` retourne `""` (chaîne vide), pas `null`. Si on insère ce `""` dans une colonne SQL qui a une contrainte de clé étrangère, on déclenche `FOREIGN KEY constraint failed` parce que `""` n'est pas un id valide et n'est pas non plus reconnu comme NULL par SQLite.

**Règle** : pour tout champ FK (`unite_id`, `category_id`, `mode_paiement_id`, `activite_id`, `carte_id`, `scope_unite_id`, `ecriture_id`, `person_id`, etc.), passer la valeur par `nullIfEmpty(...)` avant l'INSERT/UPDATE. Le helper vit dans `web/src/lib/utils/form.ts` :

```ts
import { nullIfEmpty, formStringOrNull } from '@/lib/utils/form';

// Côté server action
const uniteId = formStringOrNull(formData, 'unite_id'); // '' / whitespace → null

// Côté service (défense en profondeur)
await db.prepare('INSERT ...').run(..., nullIfEmpty(input.unite_id), ...);
```

**À ne pas faire** : `input.unite_id ?? null`. L'opérateur `??` ne traite que `null`/`undefined`, pas `""`. `||` marche (chaîne vide est falsy) mais reste moins explicite que `nullIfEmpty`.

Tous les services exposant des `INSERT`/`UPDATE` avec FK doivent normaliser leurs inputs avant `.run(...)`. Audit fait dans `services/{ecritures,remboursements,abandons,caisse,depots,invitations,personnes,signatures}.ts` au 2026-04-29.

### `<Button>` dans un `<form>` : `type="submit"` obligatoire

Le composant `<Button>` du repo wrappe `@base-ui/react/button`, qui rend `type="button"` par défaut. Contrairement au `<button>` HTML natif qui est `type="submit"` par défaut dans un `<form>`. Symptôme : le bouton est cliquable mais ne soumet rien, le form action n'est jamais appelée — ni log côté serveur, ni redirect.

**Règle** : tout `<Button>` qui doit déclencher un form action doit avoir `type="submit"` explicite. Même quand le `<Button>` est seul dans son `<form>`.

```tsx
<form action={updateRemboursementStatus.bind(null, id, 'valide_tresorier')}>
  <Button type="submit" size="sm">Valider</Button> {/* ← obligatoire */}
</form>
```

### CHECK constraints SQL et évolution des enums

SQLite ne supporte pas `ALTER TABLE … DROP CONSTRAINT`. Si une CHECK SQL est ajoutée sur une colonne au moment du seed initial, faire évoluer les valeurs autorisées demande une recréation complète de la table (procédure standard : new table, copy, drop, rename, recreate indexes, PRAGMA foreign_keys = OFF/ON pour ne pas faire sauter les FK reverse).

**Règle** : ne pas mettre de CHECK SQL sur les valeurs d'enums applicatifs. La validation vit côté code (constantes typées + zod). Cf. ADR-019 (rôles V2 sans CHECK) et ADR-022 (statuts remboursement sans CHECK).

## Ce qu'on ne fait PAS en mode dev (sauf demande explicite)

- Introduire une base de données, un vector store, un framework de mémoire.
- Ajouter une dépendance Python/Node.
- Créer une webapp, un bot, une API.
- Publier un remote public.
- Refactorer la structure globale "pour faire plus propre".
- Ajouter des tests, du CI, des hooks.

Ces points sont soit volontairement hors scope, soit à traiter en phase 3 (voir roadmap).
