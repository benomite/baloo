// Génère la "feuille d'abandon de frais" à partir de la déclaration saisie
// dans Baloo (ticket #77) : le donateur ne télécharge plus le formulaire
// SGDF, ne l'imprime ni ne le scanne. Même principe que la feuille de
// remboursement (ADR-022) et même encart de signatures (ADR-023).

import PDFDocument from 'pdfkit';
import type { Abandon } from '../services/abandons';
import type { Signature } from '../services/signatures';
import { formatAmount } from '../format';
import { ATTESTATION_RENONCIATION } from '../abandon-attestation';

const ROLE_LABEL: Record<string, string> = {
  demandeur: 'Donateur',
  tresorier: 'Trésorier',
  RG: 'Responsable de groupe',
  cotresorier: 'Cotrésorier',
};

interface FeuilleAbandonProps {
  abandon: Abandon;
  groupName: string;
  generatedAt: string;
  signatures?: Signature[];
}

export async function renderFeuilleAbandonPdf(props: FeuilleAbandonProps): Promise<Buffer> {
  const { abandon: a, groupName, generatedAt, signatures = [] } = props;

  return await new Promise<Buffer>((resolve, reject) => {
    try {
      const doc = new PDFDocument({ size: 'A4', margin: 40 });
      const chunks: Buffer[] = [];
      doc.on('data', (chunk: Buffer) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const fullName = [a.prenom, a.nom].filter(Boolean).join(' ') || a.donateur;

      doc.fontSize(18).font('Helvetica-Bold').text("Déclaration d'abandon de frais");
      doc.moveDown(0.2);
      doc.fontSize(10).font('Helvetica').fillColor('#555')
        .text(`Scouts et Guides de France · ${groupName} · Référence : ${a.id}`);
      doc.moveDown(1);

      doc.fillColor('black').fontSize(12).font('Helvetica-Bold').text('Donateur');
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      drawKV(doc, 'Nom', fullName);
      if (a.email) drawKV(doc, 'Email', a.email);
      doc.moveDown(0.8);

      doc.fontSize(12).font('Helvetica-Bold').text('Frais abandonnés');
      doc.moveDown(0.3);
      doc.fontSize(10).font('Helvetica');
      drawKV(doc, 'Date de la dépense', a.date_depense);
      drawKV(doc, 'Nature', a.nature);
      if (a.unite_code) drawKV(doc, 'Unité', a.unite_code);
      drawKV(doc, 'Montant abandonné', formatAmount(a.amount_cents));
      drawKV(doc, 'Année fiscale', a.annee_fiscale);
      doc.moveDown(1);

      doc.fontSize(11).font('Helvetica-Bold').text("Attestation sur l'honneur");
      doc.moveDown(0.3);
      doc.fontSize(9).fillColor('#444').font('Helvetica')
        .text(ATTESTATION_RENONCIATION, 40, doc.y, { width: 515, lineGap: 1 });
      doc.moveDown(0.6);
      doc.text(
        `Cette déclaration est générée par Baloo depuis les informations saisies, et signée électroniquement par le donateur puis par le responsable qui la valide. Le reçu fiscal (CERFA, art. 200 CGI) est émis par le centre national. Les justificatifs sont conservés en pièces jointes dans l'application.`,
        40, doc.y,
        { width: 515, lineGap: 1 },
      );
      doc.moveDown(1);

      // Signatures (audit trail SES + chaînage interne — ADR-023)
      doc.fontSize(11).font('Helvetica-Bold').fillColor('black').text('Signatures électroniques');
      doc.moveDown(0.3);
      if (signatures.length === 0) {
        doc.fontSize(9).fillColor('#999').font('Helvetica-Oblique')
          .text('(en attente de la première signature)');
      } else {
        doc.fontSize(8).fillColor('black').font('Helvetica');
        for (const s of signatures) {
          const role = ROLE_LABEL[s.signer_role] ?? s.signer_role;
          const name = s.signer_name ?? s.signer_email;
          const when = s.server_timestamp.replace('T', ' ').replace('Z', ' UTC');
          doc.font('Helvetica-Bold').text(`${role} : ${name}`);
          doc.font('Helvetica').fillColor('#444');
          doc.text(`   Signé le ${when} · email ${s.signer_email} · IP ${s.ip ?? '—'}`);
          doc.fillColor('#888');
          doc.text(`   data_hash : ${s.data_hash.slice(0, 32)}…${s.data_hash.slice(-8)}`);
          doc.text(`   chain_hash : ${s.chain_hash.slice(0, 32)}…${s.chain_hash.slice(-8)}`);
          doc.fillColor('black');
          doc.moveDown(0.4);
        }
      }

      doc.fontSize(8).fillColor('#999').font('Helvetica').text(
        `Document généré par Baloo le ${generatedAt} — ${a.id} · audit trail vérifiable côté application`,
        40, 800, { width: 515, align: 'center' },
      );

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

function drawKV(doc: PDFKit.PDFDocument, label: string, value: string): void {
  const y = doc.y;
  doc.fillColor('#666').text(label, 40, y, { width: 130 });
  doc.fillColor('black').text(value, 170, y, { width: 385 });
}
