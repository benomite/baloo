// Rapport champ par champ d'une mise à jour d'écriture : quels champs demandés
// ont été appliqués, lesquels ne l'ont pas été et pourquoi. Le service
// `updateEcriture` ignore silencieusement les champs comptables d'une écriture
// déjà dans Comptaweb ; ce module rend cet ignorement visible à l'appelant MCP.

import { isMirrorStatus, STATUT_FUSIONNE } from './ecritures-status';

// Champs verrouillés une fois l'écriture dans Comptaweb (ou absorbée).
export const LOCKED_FIELDS = [
  'date_ecriture',
  'description',
  'amount_cents',
  'type',
  'mode_transfert',
  'unite_id',
  'category_id',
  'mode_paiement_id',
  'activite_id',
  'numero_piece',
  'carte_id',
  'tiers_categ',
  'tiers_structure',
] as const;

export interface FieldNotApplied {
  field: string;
  reason: string;
}

export interface UpdateReport {
  applied: string[];
  not_applied: FieldNotApplied[];
}

export function lockReason(status: string): string | null {
  if (isMirrorStatus(status)) {
    return "l'écriture est dans Comptaweb : modifie-la dans Comptaweb, la synchronisation le reflétera";
  }
  if (status === STATUT_FUSIONNE) {
    return "l'écriture a été absorbée par une fusion : modifie l'écriture cible";
  }
  return null;
}

// `requested` : les noms des champs réellement demandés (valeur ≠ undefined).
// `finalType` : le type de l'écriture après mise à jour (pour mode_transfert).
export function buildUpdateReport(
  requested: string[],
  status: string,
  finalType?: string,
  modeTransfert?: unknown,
): UpdateReport {
  const reason = lockReason(status);
  const applied: string[] = [];
  const not_applied: FieldNotApplied[] = [];
  for (const field of requested) {
    if (reason && (LOCKED_FIELDS as readonly string[]).includes(field)) {
      not_applied.push({ field, reason });
    } else if (
      field === 'mode_transfert' &&
      modeTransfert !== null &&
      finalType !== undefined &&
      finalType !== 'transfert_interne'
    ) {
      not_applied.push({
        field,
        reason: 'mode_transfert n\'a de sens que pour une écriture de type transfert_interne',
      });
    } else {
      applied.push(field);
    }
  }
  return { applied, not_applied };
}

export function describeNotApplied(items: FieldNotApplied[]): string {
  return items.map((i) => `${i.field} : ${i.reason}`).join(' ; ');
}
