import { sendMail } from './transport';
import { formatAmount } from '../format';

// Adresse fixe SGDF pour l'envoi des abandons de frais. Toute demande
// validée doit être envoyée ici avec la feuille signée + justifs en
// pièce jointe pour que le national émette les CERFA. Confirmé par le
// trésorier (le mail n'est pas dans la doc sgdf-core publique).
export const SGDF_DONATEURS_EMAIL = 'donateurs@sgdf.fr';

interface AbandonCreatedParams {
  to: string[];
  abandonId: string;
  donateur: string;
  natureDescription: string;
  amountCents: number;
  dateDepense: string;
  appUrl: string;
}

export interface NationalMailtoParams {
  abandonId: string;
  donateur: string;
  natureDescription: string;
  amountCents: number;
  dateDepense: string;
  anneeFiscale: string;
  groupName?: string | null;
}

// Génère un `mailto:` pré-rempli pour l'envoi au national. Le PDF
// signé doit être attaché manuellement par l'admin (mailto: ne porte
// pas de pièce jointe, c'est une limite du protocole).
export function buildNationalMailto(params: NationalMailtoParams): string {
  const subject = `Abandon de frais ${params.anneeFiscale} — ${params.donateur} (${formatAmount(params.amountCents)})`;
  const lines = [
    `Bonjour,`,
    ``,
    `Vous trouverez en pièce jointe la feuille d'abandon de frais signée pour :`,
    ``,
    `  • Donateur : ${params.donateur}`,
    `  • Nature : ${params.natureDescription}`,
    `  • Montant : ${formatAmount(params.amountCents)}`,
    `  • Date : ${params.dateDepense}`,
    `  • Référence interne : ${params.abandonId}`,
    `  • Année fiscale : ${params.anneeFiscale}`,
    ``,
    params.groupName ? `Groupe : ${params.groupName}` : '',
    ``,
    `Merci de bien vouloir émettre le reçu fiscal CERFA correspondant.`,
    ``,
    `Cordialement.`,
  ]
    .filter((l) => l !== '')
    .join('\n');

  const params_url = new URLSearchParams({ subject, body: lines });
  return `mailto:${SGDF_DONATEURS_EMAIL}?${params_url.toString()}`;
}

export async function sendAbandonCreatedEmail(params: AbandonCreatedParams): Promise<void> {
  if (params.to.length === 0) return;
  const url = `${params.appUrl.replace(/\/$/, '')}/abandons/${params.abandonId}`;

  const text = [
    `Bonjour,`,
    ``,
    `Une nouvelle déclaration d'abandon de frais a été déposée :`,
    ``,
    `  • Donateur : ${params.donateur}`,
    `  • Nature : ${params.natureDescription}`,
    `  • Montant : ${formatAmount(params.amountCents)}`,
    `  • Date de la dépense : ${params.dateDepense}`,
    `  • Référence : ${params.abandonId}`,
    ``,
    `Pour la traiter et préparer le reçu fiscal :`,
    `  ${url}`,
    ``,
    `À bientôt sur Baloo.`,
  ].join('\n');

  await Promise.all(params.to.map((to) =>
    sendMail({
      to,
      subject: `Nouvel abandon de frais — ${params.donateur} (${formatAmount(params.amountCents)})`,
      text,
    }),
  ));
}

interface AbandonResoumisParams {
  to: string[];
  abandonId: string;
  donateur: string;
  natureDescription: string;
  amountCents: number;
  motifPrecedent: string | null;
  appUrl: string;
}

// Un abandon refusé revient corrigé : aux trésoriers.
export async function sendAbandonResoumisEmail(params: AbandonResoumisParams): Promise<void> {
  if (params.to.length === 0) return;
  const url = `${params.appUrl.replace(/\/$/, '')}/abandons/${params.abandonId}`;
  const text = [
    `Bonjour,`,
    ``,
    `Un abandon de frais refusé a été corrigé et renvoyé : il est de nouveau à traiter.`,
    ``,
    `  • Donateur : ${params.donateur}`,
    `  • Nature : ${params.natureDescription}`,
    `  • Montant : ${formatAmount(params.amountCents)}`,
    `  • Référence : ${params.abandonId}`,
    `  • Motif du refus précédent : ${params.motifPrecedent ?? '— non précisé.'}`,
    ``,
    `Pour le traiter :`,
    `  ${url}`,
    ``,
    `À bientôt sur Baloo.`,
  ].join('\n');

  await Promise.all(params.to.map((to) =>
    sendMail({
      to,
      subject: `Abandon de frais renvoyé après refus — ${params.donateur} (${formatAmount(params.amountCents)})`,
      text,
    }),
  ));
}

// Suites d'un abandon, au demandeur.
export type AbandonEvenement = 'valide' | 'refuse' | 'envoye_national' | 'cerfa_emis';

const ABANDON_EVENEMENT: Record<AbandonEvenement, { sujet: string; phrase: string; suite: string }> = {
  valide: {
    sujet: 'validé',
    phrase: 'a été validé par la trésorerie',
    suite: 'La feuille signée part maintenant au national, qui émet le reçu fiscal (CERFA).',
  },
  refuse: {
    sujet: 'refusé',
    phrase: "n'a pas été retenu par la trésorerie",
    suite: '',
  },
  envoye_national: {
    sujet: 'envoyé au national',
    phrase: 'a été envoyé au national (donateurs@sgdf.fr)',
    suite: 'Le reçu fiscal (CERFA) arrive en général dans les semaines qui suivent.',
  },
  cerfa_emis: {
    sujet: 'reçu fiscal émis',
    phrase: 'a donné lieu à l’émission de ton reçu fiscal (CERFA) par le national',
    suite: 'Garde ce reçu pour ta déclaration de revenus.',
  },
};

interface AbandonSuiteParams {
  to: string;
  invitedName: string | null;
  abandonId: string;
  natureDescription: string;
  amountCents: number;
  evenement: AbandonEvenement;
  motif?: string | null;
  appUrl: string;
}

export async function sendAbandonSuiteEmail(params: AbandonSuiteParams): Promise<void> {
  const ev = ABANDON_EVENEMENT[params.evenement];
  const url = `${params.appUrl.replace(/\/$/, '')}/abandons/${params.abandonId}`;
  const lines = [
    params.invitedName ? `Bonjour ${params.invitedName},` : 'Bonjour,',
    ``,
    `Ton abandon de frais (${params.abandonId}) ${ev.phrase} :`,
    ``,
    `  • Nature : ${params.natureDescription}`,
    `  • Montant : ${formatAmount(params.amountCents)}`,
    ``,
  ];
  if (params.evenement === 'refuse') lines.push(`Motif : ${params.motif ?? '— non précisé.'}`);
  else lines.push(ev.suite);
  lines.push(``, `Pour voir le détail :`, `  ${url}`, ``, `À bientôt sur Baloo.`);

  await sendMail({
    to: params.to,
    subject: `Abandon de frais ${ev.sujet} — ${params.abandonId}`,
    text: lines.join('\n'),
  });
}
