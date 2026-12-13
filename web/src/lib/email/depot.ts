import { sendMail } from './transport';
import { formatAmount } from '../format';

// Notification « nouveau dépôt de justificatif » aux TRÉSORIERS du GROUPE
// concerné (multi-tenant : la liste des destinataires est résolue par
// group_id en amont, cf. listTresorierEmails). Symétrique de la notif de
// création de remboursement.

interface DepotCreatedParams {
  to: string[]; // emails des trésoriers du groupe concerné
  depotId: string;
  titre: string;
  deposeur: string;
  amountCents?: number | null;
  dateEstimee?: string | null;
  appUrl: string;
}

export async function sendDepotCreatedEmail(params: DepotCreatedParams): Promise<void> {
  if (params.to.length === 0) return;
  const url = `${params.appUrl.replace(/\/$/, '')}/depots/${params.depotId}`;

  const lines = [
    `Bonjour,`,
    ``,
    `Un nouveau justificatif vient d'être déposé :`,
    ``,
    `  • Titre : ${params.titre}`,
    `  • Déposé par : ${params.deposeur}`,
  ];
  if (params.amountCents != null) lines.push(`  • Montant : ${formatAmount(params.amountCents)}`);
  if (params.dateEstimee) lines.push(`  • Date estimée : ${params.dateEstimee}`);
  lines.push(
    `  • Référence : ${params.depotId}`,
    ``,
    `Pour le rapprocher d'une écriture ou d'une demande :`,
    `  ${url}`,
    ``,
    `À bientôt sur Baloo.`,
  );
  const text = lines.join('\n');

  const montantSuffix = params.amountCents != null ? ` (${formatAmount(params.amountCents)})` : '';
  // Envoi individuel (pas de To groupé) pour ne pas faire fuiter les
  // adresses des autres admins.
  await Promise.all(
    params.to.map((to) =>
      sendMail({
        to,
        subject: `Nouveau justificatif déposé — ${params.titre}${montantSuffix}`,
        text,
      }),
    ),
  );
}

// Suites d'un dépôt, au déposeur : rejeté (avec le motif) ou rattaché à
// une écriture / une demande de remboursement.
interface DepotSuiteParams {
  to: string;
  invitedName: string | null;
  depotId: string;
  titre: string;
  appUrl: string;
}

function depotSuiteText(params: DepotSuiteParams, corps: string[]): string {
  const url = `${params.appUrl.replace(/\/$/, '')}/depots/${params.depotId}`;
  return [
    params.invitedName ? `Bonjour ${params.invitedName},` : 'Bonjour,',
    ``,
    ...corps,
    ``,
    `Pour voir ton dépôt :`,
    `  ${url}`,
    ``,
    `À bientôt sur Baloo.`,
  ].join('\n');
}

export async function sendDepotRejeteEmail(
  params: DepotSuiteParams & { motif: string },
): Promise<void> {
  await sendMail({
    to: params.to,
    subject: `Justificatif refusé — ${params.titre}`,
    text: depotSuiteText(params, [
      `Ton justificatif « ${params.titre} » (${params.depotId}) n'a pas été retenu par la trésorerie.`,
      ``,
      `Motif : ${params.motif}`,
    ]),
  });
}

export async function sendDepotRattacheEmail(
  params: DepotSuiteParams & { cible: { type: 'ecriture' | 'remboursement'; id: string } },
): Promise<void> {
  const ou =
    params.cible.type === 'remboursement'
      ? `à la demande de remboursement ${params.cible.id}`
      : `à l'écriture comptable ${params.cible.id}`;
  await sendMail({
    to: params.to,
    subject: `Justificatif rapproché — ${params.titre}`,
    text: depotSuiteText(params, [
      `Ton justificatif « ${params.titre} » (${params.depotId}) a été rapproché ${ou}.`,
      `Il n'y a plus rien à faire de ton côté.`,
    ]),
  });
}

// Un dépôt rejeté a été corrigé et resoumis : aux trésoriers du groupe.
export async function sendDepotResoumisEmail(params: {
  to: string[];
  depotId: string;
  titre: string;
  deposeur: string;
  amountCents?: number | null;
  ancienMotif: string | null;
  appUrl: string;
}): Promise<void> {
  if (params.to.length === 0) return;
  const url = `${params.appUrl.replace(/\/$/, '')}/depots/${params.depotId}`;
  const lines = [
    `Bonjour,`,
    ``,
    `Un dépôt rejeté a été corrigé et revient à traiter :`,
    ``,
    `  • Titre : ${params.titre}`,
    `  • Déposé par : ${params.deposeur}`,
  ];
  if (params.amountCents != null) lines.push(`  • Montant : ${formatAmount(params.amountCents)}`);
  lines.push(
    `  • Référence : ${params.depotId}`,
    `  • Motif du rejet précédent : ${params.ancienMotif || 'non précisé'}`,
    ``,
    `Pour le revoir :`,
    `  ${url}`,
    ``,
    `À bientôt sur Baloo.`,
  );
  const text = lines.join('\n');
  await Promise.all(
    params.to.map((to) =>
      sendMail({ to, subject: `Dépôt corrigé après rejet — ${params.titre}`, text }),
    ),
  );
}
