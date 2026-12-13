import { listEcritures, type EcritureFilters } from './ecritures';
import { listCategories, listUnites, listModesPaiement, listActivites } from './reference';
import { formatAmountCsv, buildCsv } from '../csv';

// Export CSV des écritures, partagé par la route app
// (GET /api/ecritures/export) et le tool MCP `export_ecritures_csv`
// (parité ADR-038) : mêmes colonnes, mêmes filtres, même résultat.
//
// Limite à 10000 lignes pour éviter les exports gigantesques. Au-delà,
// il faut affiner les filtres (période, type, etc.).

export const EXPORT_MAX_ROWS = 10_000;

export const ECRITURES_CSV_HEADERS = [
  'id',
  'date',
  'type',
  'description',
  'montant',
  'unite',
  'categorie',
  'mode_paiement',
  'activite',
  'statut',
  'numero_piece',
  'comptaweb_id',
  'justif_attendu',
  'notes',
];

export async function buildEcrituresCsv(
  ctx: { groupId: string; scopeUniteIds: string[] },
  filters: EcritureFilters,
): Promise<string> {
  const { groupId, scopeUniteIds } = ctx;
  const [{ ecritures }, categories, unites, modesPaiement, activites] = await Promise.all([
    listEcritures({ groupId, scopeUniteIds }, { ...filters, limit: EXPORT_MAX_ROWS }),
    listCategories(),
    listUnites({ groupId }),
    listModesPaiement(),
    listActivites({ groupId }),
  ]);

  // Maps id → label pour résoudre les FK dans le CSV.
  const cat = new Map(categories.map((c) => [c.id, c.name]));
  const un = new Map(unites.map((u) => [u.id, `${u.code} — ${u.name}`]));
  const mp = new Map(modesPaiement.map((m) => [m.id, m.name]));
  const ac = new Map(activites.map((a) => [a.id, a.name]));

  const rows = ecritures.map((e) => [
    e.id,
    e.date_ecriture,
    e.type,
    e.description,
    formatAmountCsv(e.amount_cents),
    e.unite_id ? un.get(e.unite_id) ?? '' : '',
    e.category_id ? cat.get(e.category_id) ?? '' : '',
    e.mode_paiement_id ? mp.get(e.mode_paiement_id) ?? '' : '',
    e.activite_id ? ac.get(e.activite_id) ?? '' : '',
    e.status,
    e.numero_piece ?? '',
    e.comptaweb_ecriture_id ?? '',
    e.justif_attendu ? 'oui' : 'non',
    e.notes ?? '',
  ]);

  return buildCsv(ECRITURES_CSV_HEADERS, rows);
}
