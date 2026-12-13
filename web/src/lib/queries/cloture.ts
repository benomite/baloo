import { getCurrentContext } from '../context';
import { computeClotureReport, FRENCH_MONTHS, type ClotureReport } from '../services/cloture';

// Vue "Mois clôturable" : la logique vit dans services/cloture.ts (partagée
// avec le tool MCP `cloture_mois`) ; ici, seulement le contexte de session
// et les helpers de sélection de mois de la page.

export type { ClotureBlocker, ClotureReport } from '../services/cloture';

export async function getClotureReport(year: number, month: number): Promise<ClotureReport> {
  const { groupId } = await getCurrentContext();
  return computeClotureReport(groupId, year, month);
}

export { previousMonth } from '../services/cloture';

export function buildMonthOptions(today = new Date(), depth = 12): Array<{ year: number; month: number; label: string }> {
  const out: Array<{ year: number; month: number; label: string }> = [];
  for (let i = 0; i < depth; i++) {
    const d = new Date(today.getFullYear(), today.getMonth() - i, 1);
    out.push({
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      label: `${FRENCH_MONTHS[d.getMonth()]} ${d.getFullYear()}`,
    });
  }
  return out;
}
