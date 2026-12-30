import { getDb } from '../../db';
import { renderFeuilleRemboursementCourante } from '../remboursement-signing';
import { computeRemboursementHash, getRemboursement, listLignes } from '../remboursements';
import { listSignatures } from '../signatures';

export type OrigineFeuille = 'enregistree' | 'reconstituee' | 'jamais_signee';

export type FeuilleArchive =
  | { origine: 'enregistree'; pdf: Buffer }
  | { origine: 'reconstituee'; pdf: Buffer; empreinteConforme: boolean };

async function dateDerniereFeuilleEnregistree(groupId: string, rbtId: string): Promise<string | null> {
  const courante = await getDb()
    .prepare(
      `SELECT uploaded_at FROM justificatifs
        WHERE group_id = ? AND entity_type = 'remboursement_feuille' AND entity_id = ?
          AND obsolete_at IS NULL
        ORDER BY uploaded_at DESC
        LIMIT 1`,
    )
    .get<{ uploaded_at: string }>(groupId, rbtId);
  return courante ? String(courante.uploaded_at).slice(0, 10) : null;
}

export async function origineFeuille(groupId: string, rbtId: string): Promise<OrigineFeuille> {
  if (await dateDerniereFeuilleEnregistree(groupId, rbtId)) return 'enregistree';
  return (await listSignatures('remboursement', rbtId)).length > 0 ? 'reconstituee' : 'jamais_signee';
}

export async function feuilleArchiveMasquee(groupId: string, rbtId: string): Promise<FeuilleArchive | null> {
  const enregistreeLe = await dateDerniereFeuilleEnregistree(groupId, rbtId);
  if (enregistreeLe) {
    return { origine: 'enregistree', pdf: await feuilleMasqueeDatee(groupId, rbtId, enregistreeLe) };
  }

  const signatures = await listSignatures('remboursement', rbtId);
  const derniereSignature = signatures.at(-1);
  if (!derniereSignature) return null;

  const rbt = await getRemboursement({ groupId }, rbtId);
  if (!rbt) throw new Error(`Remboursement ${rbtId} introuvable.`);
  const empreinteActuelle = computeRemboursementHash(rbt, await listLignes(rbtId));
  return {
    origine: 'reconstituee',
    pdf: await feuilleMasqueeDatee(groupId, rbtId, derniereSignature.server_timestamp.slice(0, 10)),
    empreinteConforme: signatures.every((s) => s.data_hash === empreinteActuelle),
  };
}

async function feuilleMasqueeDatee(groupId: string, rbtId: string, date: string): Promise<Buffer> {
  return await renderFeuilleRemboursementCourante({
    groupId,
    rbtId,
    submittedAt: date,
    masquerCoordonneesBancaires: true,
  });
}
