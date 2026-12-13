import type { EcritureFilters } from '@/lib/services/ecritures';
import { buildEcrituresCsv } from '@/lib/services/ecritures-export';
import { requireApiContext } from '@/lib/api/route-helpers';

// Export CSV des écritures avec les mêmes filtres que la page
// /ecritures. Renvoie un text/csv téléchargé directement par le
// navigateur (Content-Disposition attachment). Le CSV est construit par
// `buildEcrituresCsv`, partagé avec le tool MCP `export_ecritures_csv`.

export async function GET(request: Request) {
  const ctxR = await requireApiContext(request);
  if ('error' in ctxR) return ctxR.error;

  const params = Object.fromEntries(new URL(request.url).searchParams);
  const filters: EcritureFilters = {
    type: params.type as EcritureFilters['type'],
    unite_id: params.unite_id || undefined,
    category_id: params.category_id || undefined,
    carte_id: params.carte_id || undefined,
    mode_paiement_id: params.mode_paiement_id || undefined,
    month: params.month || undefined,
    date_debut: params.date_debut || undefined,
    date_fin: params.date_fin || undefined,
    status: params.status as EcritureFilters['status'],
    search: params.search || undefined,
    incomplete: params.incomplete === '1',
    from_bank: params.from_bank === '1',
  };

  const { groupId, scopeUniteIds } = ctxR.ctx;
  const csv = await buildEcrituresCsv({ groupId, scopeUniteIds }, filters);

  const today = new Date().toISOString().slice(0, 10);
  return new Response(csv, {
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="ecritures-${today}.csv"`,
    },
  });
}
