import { getDb, type DbWrapper } from '../db';
import { currentTimestamp } from '../ids';
import { nullIfEmpty } from '../utils/form';
import { uniteScopeSql } from '../scope';
import { isModeTransfert, type Ecriture, type EcritureStatus, type EcritureType, type ModeTransfert } from '../types';
import { isMirrorStatus, pendingStatuses, STATUT_FUSIONNE } from './ecritures-status';
import { lockReason } from './ecritures-update-report';
import { purgeRejetsPourEcriture } from './inbox-rejets';

export interface EcritureContext {
  groupId: string;
  // Chantier 5 / multi-unités : restreint aux écritures de CES unités.
  // Renseigné pour les users `chef` ; VIDE pour `tresorier` / `RG`.
  scopeUniteIds?: string[];
}

export interface EcritureFilters {
  unite_id?: string;
  category_id?: string;
  type?: string;
  date_debut?: string;
  date_fin?: string;
  mode_paiement_id?: string;
  carte_id?: string;
  // Format YYYY-MM. Filtre les écritures du mois donné.
  month?: string;
  // Filtre status : soit une valeur unique, soit un tableau.
  // - `statusIn` : filtre IN sur la liste des statuts autorisés, utilisé
  //   par GET /api/ecritures pour combiner mirror + divergent selon le
  //   flag `includeDivergent`. À privilégier pour les nouveaux callers.
  // - `status` : valeur unique encore utilisée par la page /ecritures
  //   et /api/ecritures/export (filtre dropdown UI sur un statut unique).
  //   `statusIn` prime si les deux sont fournis (fallback `else if`).
  status?: string;
  statusIn?: string[];
  // Split UI : 'a_traiter' = tout sauf mirror ; 'bouclees' = mirror strict.
  // Orthogonal à status/statusIn (qui filtrent un statut précis).
  bucket?: 'a_traiter' | 'bouclees';
  search?: string;
  limit?: number;
  offset?: number;
  // Préset : uniquement les drafts avec au moins un champ obligatoire manquant.
  incomplete?: boolean;
  // Préset : uniquement les écritures issues d'une ligne bancaire Comptaweb.
  from_bank?: boolean;
  // Préset : uniquement les écritures sans unité rattachée (audit de couverture).
  sans_unite?: boolean;
}

// Renvoie la liste des champs manquants qui bloquent la synchronisation.
// Les drafts issus d'une ligne bancaire sont considérés "à compléter" s'il
// leur manque nature/activité/unité/mode ; une dépense est signalée "justif"
// manquante dès que justif_attendu=1 et aucun fichier rattaché — même si
// numero_piece est renseigné (le code Comptaweb permet la sync mais ne
// remplace pas le document physique). Le warning "justif" reste visible
// même après sync Comptaweb tant qu'aucun fichier n'est rattaché.
export function computeMissingFields(e: {
  status: string;
  category_id: string | null;
  activite_id: string | null;
  unite_id: string | null;
  mode_paiement_id: string | null;
  type: string;
  mode_transfert?: string | null;
  numero_piece: string | null;
  justif_attendu: number;
  has_justificatif?: boolean;
  remboursement_id?: string | null;
}): string[] {
  const missing: string[] = [];
  // Transfert interne (#51) : ni nature, ni activité, ni unité, ni mode de
  // paiement, ni justificatif — Comptaweb ne demande que le mode de transfert.
  if (e.type === 'transfert_interne') {
    if (!isMirrorStatus(e.status) && !e.mode_transfert) missing.push('mode de transfert');
    return missing;
  }
  // Tant que l'écriture n'est pas dans CW (mirror/divergent), elle est
  // "à compléter" si un champ d'imputation manque. Couvre les nouveaux
  // statuts pending (draft/pending_cw/pending_sync) à la fois.
  if (!isMirrorStatus(e.status)) {
    if (!e.category_id) missing.push('nature');
    if (!e.activite_id) missing.push('activité');
    if (!e.unite_id) missing.push('unité');
    if (!e.mode_paiement_id) missing.push('mode');
  }
  if (
    e.type === 'depense' &&
    e.justif_attendu === 1 &&
    !e.has_justificatif &&
    !e.remboursement_id
  ) {
    missing.push('justif');
  }
  return missing;
}

export async function listEcritures(
  { groupId, scopeUniteIds }: EcritureContext,
  filters: EcritureFilters = {},
): Promise<{ ecritures: Ecriture[]; total: number }> {
  const conditions: string[] = ['e.group_id = ?'];
  const values: unknown[] = [groupId];

  // Scope chef : ne voit que les écritures de SES unités (multi-unités).
  // Override silencieux du filtre `unite_id` côté UI : un chef ne peut pas
  // élargir au-delà de ses unités même en bidouillant l'URL.
  const scope = uniteScopeSql(scopeUniteIds ?? [], 'e.unite_id');
  if (scope.sql) { conditions.push(scope.sql); values.push(...scope.params); }
  else if (filters.unite_id) { conditions.push('e.unite_id = ?'); values.push(filters.unite_id); }
  if (filters.category_id) { conditions.push('e.category_id = ?'); values.push(filters.category_id); }
  if (filters.type) { conditions.push('e.type = ?'); values.push(filters.type); }
  if (filters.date_debut) { conditions.push('e.date_ecriture >= ?'); values.push(filters.date_debut); }
  if (filters.date_fin) { conditions.push('e.date_ecriture <= ?'); values.push(filters.date_fin); }
  if (filters.mode_paiement_id) { conditions.push('e.mode_paiement_id = ?'); values.push(filters.mode_paiement_id); }
  if (filters.carte_id) { conditions.push('e.carte_id = ?'); values.push(filters.carte_id); }
  if (filters.month && /^\d{4}-\d{2}$/.test(filters.month)) {
    conditions.push('e.date_ecriture LIKE ?');
    values.push(`${filters.month}%`);
  }
  if (filters.statusIn && filters.statusIn.length > 0) {
    conditions.push(`e.status IN (${filters.statusIn.map(() => '?').join(',')})`);
    values.push(...filters.statusIn);
  } else if (filters.status) {
    conditions.push('e.status = ?');
    values.push(filters.status);
  } else {
    // Brouillon absorbé par une fusion : son montant est dans l'écriture
    // fusionnée, le journal n'en montre qu'une ligne. Visible seulement en
    // le demandant (filtre statut `fusionne`).
    conditions.push(`e.status <> '${STATUT_FUSIONNE}'`);
  }
  if (filters.bucket === 'bouclees') {
    conditions.push("e.status = 'mirror'");
  } else if (filters.bucket === 'a_traiter') {
    conditions.push("e.status <> 'mirror'");
  }
  if (filters.search) {
    // Recherche full-text sur tous les champs lisibles : description,
    // notes, numéro de pièce, id, libellés joints (unité, catégorie,
    // mode, activité, carte) et montant. Pour le montant, on tente de
    // parser le filter comme un nombre (euros → cents) et on match
    // exact ; sinon on tombe en LIKE sur le cents brut (ex. "30" matche
    // 30 cents OU 30 euros).
    const q = `%${filters.search}%`;
    const conds: string[] = [
      'e.description LIKE ?',
      'e.notes LIKE ?',
      'e.numero_piece LIKE ?',
      'e.id LIKE ?',
      'u.name LIKE ?',
      'u.code LIKE ?',
      'c.name LIKE ?',
      'm.name LIKE ?',
      'a.name LIKE ?',
      'ca.porteur LIKE ?',
      "CAST(e.amount_cents AS TEXT) LIKE ?",
    ];
    const vals: unknown[] = [q, q, q, q, q, q, q, q, q, q, q];
    // Montant parsé exact (ex. "30,00" -> 3000 cents)
    const cleaned = filters.search.replace(/[€\s]/g, '').replace(',', '.');
    const parsed = parseFloat(cleaned);
    if (!isNaN(parsed) && cleaned !== '') {
      conds.push('e.amount_cents = ?');
      vals.push(Math.round(parsed * 100));
    }
    conditions.push(`(${conds.join(' OR ')})`);
    values.push(...vals);
  }
  if (filters.from_bank) { conditions.push('e.ligne_bancaire_id IS NOT NULL'); }
  if (filters.sans_unite) { conditions.push('e.unite_id IS NULL'); }
  if (filters.incomplete) {
    // Deux cas éligibles :
    //   - écriture pas encore miroir CW (draft / pending_cw / pending_sync) :
    //     le post-filter précise si un champ manque vraiment.
    //   - dépense avec justif attendu mais aucun fichier rattaché (même
    //     post-sync Comptaweb : la ligne reste à compléter tant qu'on n'a
    //     pas le document).
    const pending = pendingStatuses();
    const pendingPlaceholders = pending.map(() => '?').join(',');
    conditions.push(`(
      e.status IN (${pendingPlaceholders})
      OR (e.type = 'depense' AND e.justif_attendu = 1
          AND NOT EXISTS (
            SELECT 1 FROM justificatifs j
            WHERE j.entity_type = 'ecriture' AND j.entity_id = e.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM remboursements r WHERE r.ecriture_id = e.id
          ))
    )`);
    values.push(...pending);
  }

  const where = `WHERE ${conditions.join(' AND ')}`;
  const limit = filters.limit ?? 50;
  const offset = filters.offset ?? 0;

  const rows = await getDb().prepare(
    `SELECT e.*, u.code as unite_code, u.name as unite_name, u.couleur as unite_couleur,
       c.name as category_name, m.name as mode_paiement_name, a.name as activite_name,
       ca.porteur as carte_porteur, ca.type as carte_type,
       (CASE WHEN e.status = 'draft' AND e.libelle_origine IS NOT NULL AND e.description = e.libelle_origine THEN 1 ELSE 0 END) as titre_a_renommer,
       EXISTS(SELECT 1 FROM justificatifs j WHERE j.entity_type = 'ecriture' AND j.entity_id = e.id) as has_justificatif,
       (SELECT r.id FROM remboursements r WHERE r.ecriture_id = e.id LIMIT 1) as remboursement_id
     FROM ecritures e
     LEFT JOIN unites u ON u.id = e.unite_id
     LEFT JOIN categories c ON c.id = e.category_id
     LEFT JOIN modes_paiement m ON m.id = e.mode_paiement_id
     LEFT JOIN activites a ON a.id = e.activite_id
     LEFT JOIN cartes ca ON ca.id = e.carte_id
     ${where}
     ORDER BY
       e.date_ecriture DESC,
       -- Préserve le groupement par ligne bancaire : toutes les écritures
       -- d'un même paiement multi-commerçants restent ensemble, peu
       -- importe leur status (draft / pending_sync / mirror / divergent).
       e.ligne_bancaire_id DESC,
       -- Puis groupe les ventilations sœurs d'une même écriture Comptaweb
       -- (même comptaweb_ecriture_id) pour qu'elles soient contiguës dans le
       -- tableau (rendu en groupe replié, cf. EcrituresTable).
       e.comptaweb_ecriture_id,
       COALESCE(e.ligne_bancaire_sous_index, 0) ASC,
       e.created_at DESC
     LIMIT ? OFFSET ?`,
  ).all<Ecriture>(...values, limit, offset);

  const ecritures = rows.map((e) => ({ ...e, missing_fields: computeMissingFields(e) }));
  const filtered = filters.incomplete
    ? ecritures.filter((e) => (e.missing_fields ?? []).length > 0)
    : ecritures;

  // Les mêmes JOIN que la requête principale : le `where` de recherche peut
  // référencer u/c/m/a/ca (unité, catégorie, mode, activité, carte). Sans
  // ces JOIN le COUNT plante (`no such column: u.name`) dès qu'on filtre par
  // `search`.
  const countRow = await getDb()
    .prepare(
      `SELECT COUNT(*) as total FROM ecritures e
       LEFT JOIN unites u ON u.id = e.unite_id
       LEFT JOIN categories c ON c.id = e.category_id
       LEFT JOIN modes_paiement m ON m.id = e.mode_paiement_id
       LEFT JOIN activites a ON a.id = e.activite_id
       LEFT JOIN cartes ca ON ca.id = e.carte_id
       ${where}`,
    )
    .get<{ total: number }>(...values);
  const total = filters.incomplete ? filtered.length : (countRow?.total ?? 0);

  return { ecritures: filtered, total };
}

export async function getEcriture({ groupId, scopeUniteIds }: EcritureContext, id: string): Promise<Ecriture | undefined> {
  const conditions = ['e.id = ?', 'e.group_id = ?'];
  const values: unknown[] = [id, groupId];
  const scope = uniteScopeSql(scopeUniteIds ?? [], 'e.unite_id');
  if (scope.sql) { conditions.push(scope.sql); values.push(...scope.params); }
  return await getDb().prepare(
    `SELECT e.*, u.code as unite_code, u.name as unite_name, u.couleur as unite_couleur,
       c.name as category_name, m.name as mode_paiement_name, a.name as activite_name,
       ca.porteur as carte_porteur, ca.type as carte_type,
       (CASE WHEN e.status = 'draft' AND e.libelle_origine IS NOT NULL AND e.description = e.libelle_origine THEN 1 ELSE 0 END) as titre_a_renommer,
       (SELECT r.id FROM remboursements r WHERE r.ecriture_id = e.id LIMIT 1) as remboursement_id
     FROM ecritures e
     LEFT JOIN unites u ON u.id = e.unite_id
     LEFT JOIN categories c ON c.id = e.category_id
     LEFT JOIN modes_paiement m ON m.id = e.mode_paiement_id
     LEFT JOIN activites a ON a.id = e.activite_id
     LEFT JOIN cartes ca ON ca.id = e.carte_id
     WHERE ${conditions.join(' AND ')}`,
  ).get<Ecriture>(...values);
}

export interface UpdateEcritureInput {
  date_ecriture?: string;
  description?: string;
  amount_cents?: number;
  type?: EcritureType;
  // Mode du transfert interne. Ignoré si le type résultant n'est pas
  // 'transfert_interne' ; vidé quand l'écriture redevient dépense/recette.
  mode_transfert?: ModeTransfert | null;
  unite_id?: string | null;
  category_id?: string | null;
  mode_paiement_id?: string | null;
  activite_id?: string | null;
  numero_piece?: string | null;
  carte_id?: string | null;
  // Catégorie / structure tiers Comptaweb (#189), libellé d'option ; '' ou
  // null = retour au tiers proposé / par défaut.
  tiers_categ?: string | null;
  tiers_structure?: string | null;
  justif_attendu?: 0 | 1 | boolean;
  status?: EcritureStatus;
  comptaweb_synced?: boolean;
  notes?: string | null;
}

// Champs autorisés à la mise à jour inline depuis la table /ecritures.
// Whitelist stricte pour éviter qu'un appelant abuse de updateEcritureField
// pour modifier date/montant/type sans passer par le form complet.
// `description` est un champ sync (= libellé envoyé à Comptaweb) : éditable
// inline tant que l'écriture est un brouillon, verrouillé une fois dans CW.
// Colonnes d'EN-TÊTE de pièce : elles décrivent le paiement, pas la
// ventilation, donc elles sont communes à tout un `ventilation_group_id` (une
// pièce Comptaweb = N ventilations). `amount_cents`, `unite_id`,
// `category_id` et `activite_id` en sont volontairement absents (propres à la
// ligne), ainsi que `notes` (contenu saisi, jamais écrasé ailleurs).
const PIECE_FIELDS: readonly string[] = [
  'date_ecriture', 'description', 'type', 'mode_transfert', 'mode_paiement_id', 'carte_id', 'numero_piece', 'justif_attendu',
  'tiers_categ', 'tiers_structure',
];

const INLINE_FIELDS_SYNC = ['unite_id', 'category_id', 'activite_id', 'mode_paiement_id', 'carte_id', 'description'] as const;
const INLINE_FIELDS_INTERNAL = ['justif_attendu', 'notes'] as const;
export type InlineField = (typeof INLINE_FIELDS_SYNC)[number] | (typeof INLINE_FIELDS_INTERNAL)[number];

export async function updateEcriture(
  { groupId }: EcritureContext,
  id: string,
  patch: UpdateEcritureInput,
): Promise<Ecriture | null> {
  // Une fois synchronisée avec Comptaweb, l'écriture devient en lecture seule
  // pour les champs sync (date, montant, type, unité, nature, carte, etc.).
  // Seuls les champs purement internes à Baloo (notes, justif_attendu) et la
  // transition de statut/comptaweb_synced restent applicables. Les autres
  // champs sont silencieusement ignorés — l'UX renvoie déjà la lecture seule.
  const current = await getDb()
    .prepare('SELECT status, type, ventilation_group_id FROM ecritures WHERE id = ? AND group_id = ?')
    .get<{ status: string; type: string; ventilation_group_id: string | null }>(id, groupId);
  if (!current) return null;
  if (patch.mode_transfert !== undefined && patch.mode_transfert !== null && !isModeTransfert(patch.mode_transfert)) {
    throw new Error(`Mode de transfert invalide : ${String(patch.mode_transfert)}.`);
  }
  // Lock sync : écriture déjà côté Comptaweb (mirror/divergent). On laisse
  // les champs internes Baloo (notes, justif_attendu) modifiables ; la
  // résolution d'un divergent passera par la sync de retour, pas par
  // une édition locale.
  // Un brouillon absorbé par une fusion est figé de la même façon : son
  // montant vit dans l'écriture fusionnée, l'éditer ne changerait rien de
  // visible et brouillerait la trace.
  const lockSync = isMirrorStatus(current.status) || current.status === STATUT_FUSIONNE;

  const sets: string[] = [];
  const values: unknown[] = [];

  if (!lockSync && patch.date_ecriture !== undefined) { sets.push('date_ecriture = ?'); values.push(patch.date_ecriture); }
  if (!lockSync && patch.description !== undefined) { sets.push('description = ?'); values.push(patch.description); }
  if (!lockSync && patch.amount_cents !== undefined) { sets.push('amount_cents = ?'); values.push(patch.amount_cents); }
  if (!lockSync && patch.type !== undefined) { sets.push('type = ?'); values.push(patch.type); }
  // Mode de transfert : n'a de sens que pour un transfert interne. Posé si le
  // type résultant est 'transfert_interne' ; vidé quand l'écriture cesse d'en
  // être un (sinon un mode fantôme survivrait à un retour en recette).
  const typeFinal = patch.type ?? current.type;
  if (!lockSync && typeFinal === 'transfert_interne' && patch.mode_transfert !== undefined) {
    sets.push('mode_transfert = ?'); values.push(patch.mode_transfert);
  } else if (!lockSync && current.type === 'transfert_interne' && typeFinal !== 'transfert_interne') {
    sets.push('mode_transfert = ?'); values.push(null);
  }
  if (!lockSync && patch.unite_id !== undefined) { sets.push('unite_id = ?'); values.push(nullIfEmpty(patch.unite_id)); }
  if (!lockSync && patch.category_id !== undefined) { sets.push('category_id = ?'); values.push(nullIfEmpty(patch.category_id)); }
  if (!lockSync && patch.mode_paiement_id !== undefined) { sets.push('mode_paiement_id = ?'); values.push(nullIfEmpty(patch.mode_paiement_id)); }
  if (!lockSync && patch.activite_id !== undefined) { sets.push('activite_id = ?'); values.push(nullIfEmpty(patch.activite_id)); }
  if (!lockSync && patch.numero_piece !== undefined) { sets.push('numero_piece = ?'); values.push(nullIfEmpty(patch.numero_piece)); }
  if (!lockSync && patch.carte_id !== undefined) { sets.push('carte_id = ?'); values.push(nullIfEmpty(patch.carte_id)); }
  if (!lockSync && patch.tiers_categ !== undefined) { sets.push('tiers_categ = ?'); values.push(nullIfEmpty(patch.tiers_categ?.trim())); }
  if (!lockSync && patch.tiers_structure !== undefined) { sets.push('tiers_structure = ?'); values.push(nullIfEmpty(patch.tiers_structure?.trim())); }
  if (patch.justif_attendu !== undefined) { sets.push('justif_attendu = ?'); values.push(patch.justif_attendu ? 1 : 0); }
  if (patch.status !== undefined) { sets.push('status = ?'); values.push(patch.status); }
  if (patch.comptaweb_synced !== undefined) { sets.push('comptaweb_synced = ?'); values.push(patch.comptaweb_synced ? 1 : 0); }
  if (patch.notes !== undefined) { sets.push('notes = ?'); values.push(patch.notes); }

  if (sets.length === 0) {
    return (await getEcriture({ groupId }, id)) ?? null;
  }

  // Champs d'en-tête de pièce touchés par ce patch → à répliquer sur les
  // lignes-sœurs (chaque entrée de `sets` a poussé exactement une valeur, d'où
  // l'appariement par index).
  const now = currentTimestamp();
  const pieceUpdates = sets
    .map((set, i) => ({ set, value: values[i] }))
    .filter(({ set }) => PIECE_FIELDS.includes(set.slice(0, set.indexOf(' '))));

  sets.push('updated_at = ?');
  values.push(now);
  values.push(id, groupId);

  const result = await getDb()
    .prepare(`UPDATE ecritures SET ${sets.join(', ')} WHERE id = ? AND group_id = ?`)
    .run(...values);
  if (result.changes === 0) return null;

  // Un groupe de ventilation = UNE pièce Comptaweb : `ventilateDraft` copie les
  // champs d'en-tête de la tête vers les enfants à leur création, et
  // `syncDraftToComptaweb` n'envoie que ceux de la ligne cliquée. Les laisser
  // diverger produisait des états faux : « Modes multiples » sur un paiement
  // unique, lignes-sœurs jugées incomplètes, « Valider » grisé (cas prod
  // 2026-07-27, virement groupé MERSCH). On ne touche que les sœurs encore
  // locales : une ligne déjà dans Comptaweb se résout par la sync de retour.
  if (current.ventilation_group_id && pieceUpdates.length > 0) {
    await getDb()
      .prepare(
        `UPDATE ecritures
            SET ${pieceUpdates.map((u) => u.set).join(', ')}, updated_at = ?
          WHERE group_id = ? AND ventilation_group_id = ? AND id <> ?
            AND status = 'draft' AND comptaweb_ecriture_id IS NULL`,
      )
      .run(...pieceUpdates.map((u) => u.value), now, groupId, current.ventilation_group_id, id);
  }

  return (await getEcriture({ groupId }, id)) ?? null;
}

export async function updateEcritureStatus(
  ctx: EcritureContext,
  id: string,
  status: EcritureStatus,
): Promise<Ecriture | null> {
  const patch: UpdateEcritureInput = { status };
  // mirror et divergent correspondent à "présente dans Comptaweb" : on
  // garde le bool comptaweb_synced à 1 pour la compat des anciennes
  // queries qui n'ont pas encore migré au check par status (cf. Note 4
  // de la spec Task 6 : colonne redondante, à supprimer plus tard).
  if (isMirrorStatus(status)) {
    patch.comptaweb_synced = true;
  }
  return await updateEcriture(ctx, id, patch);
}

// Édition inline atomique sur un seul champ. Contrairement à updateEcriture
// (qui ignore silencieusement), ici on retourne une erreur explicite si
// l'écriture est verrouillée Comptaweb — l'UX a besoin de le savoir pour
// afficher un toast.
export async function updateEcritureField(
  { groupId }: EcritureContext,
  id: string,
  field: InlineField,
  value: string | number | null,
): Promise<{ ok: true; ecriture: Ecriture } | { ok: false; reason: 'not_found' | 'sync_locked' | 'invalid_field' }> {
  const isSyncField = (INLINE_FIELDS_SYNC as readonly string[]).includes(field);
  const isInternalField = (INLINE_FIELDS_INTERNAL as readonly string[]).includes(field);
  if (!isSyncField && !isInternalField) return { ok: false, reason: 'invalid_field' };

  const current = await getDb()
    .prepare('SELECT status FROM ecritures WHERE id = ? AND group_id = ?')
    .get<{ status: string }>(id, groupId);
  if (!current) return { ok: false, reason: 'not_found' };
  if (isMirrorStatus(current.status) && isSyncField) {
    return { ok: false, reason: 'sync_locked' };
  }

  // description est NOT NULL et doit rester un libellé : un vide ne vide pas
  // le titre (sinon contrainte SQL + perte du libellé). On refuse proprement.
  if (field === 'description' && (value === null || (typeof value === 'string' && value.trim() === ''))) {
    return { ok: false, reason: 'invalid_field' };
  }

  const normalised = value === '' ? null : value;
  const patch: UpdateEcritureInput = { [field]: normalised } as UpdateEcritureInput;
  const updated = await updateEcriture({ groupId }, id, patch);
  if (!updated) return { ok: false, reason: 'not_found' };
  return { ok: true, ecriture: updated };
}

export type DeleteDraftResult =
  | { ok: true }
  | { ok: false; reason: 'not_found' | 'not_draft' | 'has_attachments' };

// Suppression d'un brouillon local. SEULE exception assumée à la règle
// "JAMAIS de DELETE sur ecritures" (CLAUDE.md) : un draft est purement local,
// jamais envoyé à Comptaweb, donc rien à désynchroniser. Garde-fous stricts,
// dans l'esprit du re-check de `deleteCsvDuplicates` :
//   - statut DOIT être 'draft' (jamais pending_cw/pending_sync/mirror/divergent) ;
//   - aucune pièce attachée (justif, dépôt de justif, remboursement) ;
//   - écriture du bon groupe (et dans le scope unité si chef).
// Le re-check des liens juste avant le DELETE évite une race (justif uploadé
// entre l'affichage du bouton et le clic). Le `AND status='draft'` du DELETE
// referme la fenêtre côté SQL.
export async function deleteDraftEcriture(
  { groupId, scopeUniteIds }: EcritureContext,
  id: string,
  db: DbWrapper = getDb(),
): Promise<DeleteDraftResult> {
  const conditions = ['id = ?', 'group_id = ?'];
  const values: unknown[] = [id, groupId];
  const scope = uniteScopeSql(scopeUniteIds ?? [], 'unite_id');
  if (scope.sql) { conditions.push(scope.sql); values.push(...scope.params); }
  const current = await db
    .prepare(`SELECT status FROM ecritures WHERE ${conditions.join(' AND ')}`)
    .get<{ status: string }>(...values);
  if (!current) return { ok: false, reason: 'not_found' };
  if (current.status !== 'draft') return { ok: false, reason: 'not_draft' };

  const justifs = await db
    .prepare(`SELECT COUNT(*) as n FROM justificatifs WHERE entity_type = 'ecriture' AND entity_id = ?`)
    .get<{ n: number }>(id);
  const depots = await db
    .prepare('SELECT COUNT(*) as n FROM depots_justificatifs WHERE ecriture_id = ?')
    .get<{ n: number }>(id);
  const rembs = await db
    .prepare('SELECT COUNT(*) as n FROM remboursements WHERE ecriture_id = ?')
    .get<{ n: number }>(id);
  if ((justifs?.n ?? 0) + (depots?.n ?? 0) + (rembs?.n ?? 0) > 0) {
    return { ok: false, reason: 'has_attachments' };
  }

  // Même raison que dans le scan de drafts : un rejet de suggestion inbox
  // porte sur la paire (écriture, dépôt/remb) et sa FK bloquerait le DELETE.
  await purgeRejetsPourEcriture(db, groupId, id);
  await db
    .prepare(`DELETE FROM ecritures WHERE id = ? AND group_id = ? AND status = 'draft'`)
    .run(id, groupId);
  return { ok: true };
}

export interface BatchPatch {
  unite_id?: string | null;
  category_id?: string | null;
  activite_id?: string | null;
  mode_paiement_id?: string | null;
  carte_id?: string | null;
  justif_attendu?: 0 | 1;
  description_prefix?: string;
}

export interface BatchEntryReport {
  id: string;
  applied: string[];
  not_applied: { field: string; reason: string }[];
}

export interface BatchResult {
  updated: number;
  skipped: number;
  entries?: BatchEntryReport[];
}

// Mise à jour en masse : n'agit que sur les écritures modifiables
// (draft / pending_cw / pending_sync). Les écritures déjà côté CW
// (mirror / divergent) sont ignorées pour éviter un décalage silencieux
// avec la prod.
export async function batchUpdateEcritures(
  { groupId }: EcritureContext,
  ids: string[],
  patch: BatchPatch,
): Promise<BatchResult> {
  if (ids.length === 0) return { updated: 0, skipped: 0 };

  const db = getDb();
  const now = currentTimestamp();

  const setClauses: string[] = [];
  const setValues: unknown[] = [];
  if (patch.unite_id !== undefined) { setClauses.push('unite_id = ?'); setValues.push(patch.unite_id); }
  if (patch.category_id !== undefined) { setClauses.push('category_id = ?'); setValues.push(patch.category_id); }
  if (patch.activite_id !== undefined) { setClauses.push('activite_id = ?'); setValues.push(patch.activite_id); }
  if (patch.mode_paiement_id !== undefined) { setClauses.push('mode_paiement_id = ?'); setValues.push(patch.mode_paiement_id); }
  if (patch.carte_id !== undefined) { setClauses.push('carte_id = ?'); setValues.push(patch.carte_id); }
  if (patch.justif_attendu !== undefined) { setClauses.push('justif_attendu = ?'); setValues.push(patch.justif_attendu); }
  const prefix = patch.description_prefix?.trim();
  const hasChanges = setClauses.length > 0 || !!prefix;
  if (!hasChanges) return { updated: 0, skipped: 0 };

  const placeholders = ids.map(() => '?').join(',');
  const rows = await db
    .prepare(`SELECT id, status, description FROM ecritures WHERE group_id = ? AND id IN (${placeholders})`)
    .all<{ id: string; status: string; description: string }>(groupId, ...ids);

  const editable = rows.filter((r) => !isMirrorStatus(r.status) && r.status !== STATUT_FUSIONNE);
  const skipped = ids.length - editable.length;

  // Rapport par écriture : en batch, une écriture verrouillée (Comptaweb /
  // fusionnée) n'est touchée en rien ; un id inconnu non plus.
  const requested = [
    ...(['unite_id', 'category_id', 'activite_id', 'mode_paiement_id', 'carte_id', 'justif_attendu'] as const).filter(
      (f) => patch[f] !== undefined,
    ),
    ...(prefix ? ['description_prefix'] : []),
  ];
  const editableIds = new Set(editable.map((r) => r.id));
  const byId = new Map(rows.map((r) => [r.id, r]));
  const entries: BatchEntryReport[] = [...new Set(ids)].map((id) => {
    if (editableIds.has(id)) return { id, applied: [...requested], not_applied: [] };
    const row = byId.get(id);
    const reason = row ? (lockReason(row.status) ?? 'écriture non modifiable') : 'écriture introuvable';
    // Le batch ignore l'écriture en entier, y compris justif_attendu (que
    // update_ecriture, lui, applique sur une écriture Comptaweb).
    const justifReason =
      row && isMirrorStatus(row.status)
        ? "l'écriture est dans Comptaweb : le lot l'ignore en entier ; modifie justif_attendu avec update_ecriture"
        : reason;
    return {
      id,
      applied: [],
      not_applied: requested.map((field) => ({
        field,
        reason: field === 'justif_attendu' ? justifReason : reason,
      })),
    };
  });
  if (editable.length === 0) return { updated: 0, skipped, entries };

  await db.transaction(async (txDb) => {
    const updateCore = setClauses.length > 0
      ? txDb.prepare(`UPDATE ecritures SET ${setClauses.join(', ')}, updated_at = ? WHERE id = ? AND group_id = ?`)
      : null;
    const updateDesc = prefix
      ? txDb.prepare('UPDATE ecritures SET description = ?, updated_at = ? WHERE id = ? AND group_id = ?')
      : null;

    for (const row of editable) {
      if (updateCore) await updateCore.run(...setValues, now, row.id, groupId);
      if (updateDesc) {
        const sep = ' — ';
        const already = row.description.startsWith(prefix + sep);
        const next = already ? row.description : `${prefix}${sep}${row.description}`;
        await updateDesc.run(next, now, row.id, groupId);
      }
    }
  });

  return { updated: editable.length, skipped, entries };
}
