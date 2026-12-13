import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { forbiddenError, notFoundError, serviceError, toolError } from '../errors';
import { PAGING_SHAPE, FETCH_ALL, paginate, listResult, docListe } from '../paging';
import { listRemboursements, updateRemboursement } from '@/lib/services/remboursements';
import { applyRemboursementTransition } from '@/lib/services/remboursement-transition';
import {
  createDemandeRemboursement,
  resolveDemandeOwner,
  type DemandeLigneInput,
} from '@/lib/services/remboursement-demande';
import { attachJustificatif, validateJustifAttachment } from '@/lib/services/justificatifs';
import { parseDistanceToDixiemes } from '@/lib/services/km';
import { resolveScopedUnite } from '@/lib/scope';
import { REMBOURSEMENT_STATUSES } from '@/lib/types';
import { formatAmount, parseAmount } from '@/lib/format';
import { getDb } from '@/lib/db';
import { getRemboursement } from '@/lib/services/remboursements';
import { convertRemboursementToDepot } from '@/lib/services/remboursement-convert';
import { createEcritureAndTerminer } from '@/lib/services/remboursement-link-flow';
import { canConvertRemboursement } from '@/lib/actions/remboursements/convert-guard';
import { logError } from '@/lib/log';
import { SUBMIT_ROLES } from '@/lib/auth/access';

const RBT_STATUS = z.enum(REMBOURSEMENT_STATUSES);

interface Fichier {
  filename: string;
  content: Buffer;
  mime_type: string | null;
}

function toFichier(f: { filename: string; content_base64: string; mime_type?: string }): Fichier {
  return {
    filename: f.filename,
    content: Buffer.from(f.content_base64, 'base64'),
    mime_type: f.mime_type ?? null,
  };
}

// Même validation que `parseLignesFromForm` (app).
function parseLigne(
  l: { type?: 'depense' | 'km'; date: string; nature: string; montant?: string; km?: string },
  i: number,
): DemandeLigneInput {
  const n = i + 1;
  if (!l.date || !l.nature.trim()) throw new Error(`Ligne ${n} incomplète.`);
  if (l.type === 'km') {
    if (!l.km?.trim()) throw new Error(`Ligne ${n} : nombre de km requis.`);
    let d: number;
    try {
      d = parseDistanceToDixiemes(l.km.trim());
    } catch {
      throw new Error(`Ligne ${n} : distance invalide « ${l.km} ».`);
    }
    return { type: 'km', date: l.date, nature: l.nature.trim(), amount_cents: 0, distance_km_dixiemes: d };
  }
  if (!l.montant?.trim()) throw new Error(`Ligne ${n} incomplète.`);
  let amount: number;
  try {
    amount = parseAmount(l.montant.trim());
  } catch {
    throw new Error(`Ligne ${n} : montant invalide « ${l.montant} ».`);
  }
  return { type: 'depense', date: l.date, nature: l.nature.trim(), amount_cents: amount, distance_km_dixiemes: null };
}

export function registerRemboursementTools(server: McpServer, ctx: McpContext) {
  const rbtCtx = {
    groupId: ctx.groupId,
    scopeUniteIds: ctx.scopeUniteIds ?? null,
  };

  // Email / nom de l'acteur (McpContext n'expose pas ces champs).
  const loadActeur = async () => {
    const row = await getDb()
      .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
      .get<{ email: string; nom_affichage: string | null }>(ctx.userId);
    return { email: row?.email ?? '', name: row?.nom_affichage ?? null };
  };

  server.tool(
    'list_remboursements',
    `Liste les demandes de remboursement : id, demandeur, email, amount_cents + \`montant\`, nature, statut, unité, dates, justificatif_status, ecriture_id liée, notes. Filtres status, unite_id, demandeur (recherche partielle), search (demandeur, nature, notes). ${docListe()}`,
    {
      status: RBT_STATUS.optional(),
      unite_id: z.string().optional(),
      demandeur: z.string().optional().describe('Filtrer par nom du demandeur (recherche partielle)'),
      search: z.string().optional().describe('Recherche dans demandeur, nature et notes'),
      ...PAGING_SHAPE,
    },
    async ({ limit, offset, ...filters }) => {
      const rows = await listRemboursements(rbtCtx, { ...filters, limit: FETCH_ALL });
      const items = rows.map((r) => ({ ...r, montant: formatAmount(r.amount_cents) }));
      return listResult(paginate(items, { limit, offset }));
    },
  );

  server.tool(
    'create_remboursement',
    [
      "Crée une demande de remboursement comme le formulaire de l'app : lignes de dépense (ou km),",
      'justificatifs (au moins un), signature du demandeur, feuille PDF et notification des trésoriers.',
      "La demande appartient au compte du groupe qui porte l'email du demandeur (elle apparaît dans ses",
      "« Mes demandes » et il reçoit les emails de suivi) ; sans compte, elle t'appartient.",
      'Fichiers en base64 : au-delà d’environ 4 Mo par requête, dépose-les via l’app. Une pièce qui échoue au stockage est',
      'seulement consignée dans les logs serveur (la demande reste créée) : relire avec',
      "list_justificatifs(entity_type='remboursement', entity_id=<id>). Écrit dans Baloo, envoie des emails ; aucun appel",
      'Comptaweb. Renvoie la demande créée en JSON (id, statut, `montant`, `proprietaire`).',
    ].join(' '),
    {
      prenom: z.string().min(1).describe('Prénom du demandeur'),
      nom: z.string().min(1).describe('Nom du demandeur'),
      email: z.string().email().describe('Email du demandeur'),
      lignes: z
        .array(
          z.object({
            type: z.enum(['depense', 'km']).default('depense'),
            date: z.string().describe('Date de la dépense (YYYY-MM-DD)'),
            nature: z.string().min(1).describe('Nature (transport, intendance, etc.)'),
            montant: z.string().optional().describe('Montant d’une dépense (ex: "42,50")'),
            km: z.string().optional().describe('Distance d’une ligne km (ex: "123,4")'),
          }),
        )
        .min(1)
        .describe('Lignes de dépense (au moins une)'),
      justificatifs: z
        .array(
          z.object({
            filename: z.string().min(1).describe('Nom du fichier avec extension (ex: ticket.pdf)'),
            content_base64: z.string().min(1),
            mime_type: z.string().optional(),
          }),
        )
        .min(1)
        .describe('Justificatifs (photo / PDF), au moins un'),
      rib_texte: z.string().optional().describe('IBAN / RIB en texte'),
      rib_fichier: z
        .object({
          filename: z.string().min(1),
          content_base64: z.string().min(1),
          mime_type: z.string().optional(),
        })
        .optional()
        .describe('RIB en fichier'),
      unite_id: z.string().optional().describe('Unité concernée (ex: u-lj)'),
      notes: z.string().optional(),
    },
    async (params) => {
      const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
      if (!(SUBMIT_ROLES as readonly string[]).includes(ctx.role)) {
        return forbiddenError('créer une demande de remboursement', 'aux rôles qui peuvent déposer une demande');
      }

      let lignes: DemandeLigneInput[];
      let justifs: Fichier[];
      let rib: Fichier | null;
      let uniteId: string | null;
      try {
        lignes = params.lignes.map(parseLigne);
        justifs = params.justificatifs.map(toFichier);
        rib = params.rib_fichier ? toFichier(params.rib_fichier) : null;
        // Fichiers vérifiés avant tout INSERT : pas de demande orpheline.
        for (const f of rib ? [...justifs, rib] : justifs) {
          validateJustifAttachment({ filename: f.filename, size: f.content.length, mime_type: f.mime_type });
        }
        uniteId = resolveScopedUnite(ctx.scopeUniteIds ?? [], params.unite_id ?? null);
      } catch (err) {
        return serviceError(
          err,
          'Corrige l’argument concerné dans lignes (date, nature, montant "42,50" ou km "123,4"), justificatifs (nom avec extension) ou unite_id (list_unites).',
        );
      }

      const acteur = await loadActeur();
      const owner = await resolveDemandeOwner(ctx, params.email);
      const jusCtx = { groupId: ctx.groupId };

      const created = await createDemandeRemboursement(
        { groupId: ctx.groupId, userId: ctx.userId, email: acteur.email },
        {
          prenom: params.prenom.trim(),
          nom: params.nom.trim(),
          email: params.email.trim(),
          rib_texte: params.rib_texte?.trim() || null,
          unite_id: uniteId,
          notes: params.notes?.trim() || null,
          lignes,
          owner,
          clientMeta: ctx.clientMeta ?? { ip: null, userAgent: null },
          // Comme l'app : une pièce qui échoue au stockage est loguée, la
          // demande reste enregistrée (on la complète depuis l'édition).
          attachPieces: async (rbtId) => {
            for (const f of justifs) {
              try {
                await attachJustificatif(jusCtx, { entity_type: 'remboursement', entity_id: rbtId, ...f });
              } catch (err) {
                logError('remboursements', 'Attach justif échoué', err);
              }
            }
            if (rib) {
              try {
                const j = await attachJustificatif(jusCtx, {
                  entity_type: 'remboursement_rib',
                  entity_id: rbtId,
                  ...rib,
                });
                await getDb()
                  .prepare('UPDATE remboursements SET rib_file_path = ?, updated_at = ? WHERE id = ?')
                  .run(j.file_path, new Date().toISOString(), rbtId);
              } catch (err) {
                logError('remboursements', 'Attach RIB file échoué', err);
              }
            }
          },
        },
      );

      return text(
        JSON.stringify(
          {
            ...created,
            montant: formatAmount(created.total_cents ?? created.amount_cents),
            proprietaire: owner.email
              ? `compte de ${owner.email}`
              : 'toi (aucun compte du groupe ne porte cet email)',
          },
          null,
          2,
        ),
      );
    },
  );

  server.tool(
    'transition_remboursement',
    'Change le statut d’un remboursement en appliquant toutes les règles métier : validation de transition, garde `termine` sans écriture, signature électronique (valide_tresorier/valide_rg), notification email au soumetteur. `target_status=a_traiter` rouvre une demande refusée (les validations d’avant le refus ne comptent plus ; trésoriers et RG actifs prévenus par email, sauf toi). Pour changer le statut, utilisez ce tool plutôt que `update_remboursement`. Écrit dans Baloo (statut, signature) et envoie des emails (best-effort : un échec d’envoi est loggé) : au soumetteur de la demande (sauf s’il est l’auteur de la transition) pour valide_tresorier, valide_rg, virement_effectue, termine et refuse ; aux RG actifs (hors toi) pour valide_tresorier, qui attend leur contresignature. Aucun appel Comptaweb. Renvoie le résultat de la transition en JSON ; erreur (isError) avec le motif et la marche à suivre si la transition est refusée.',
    {
      id: z.string().describe('ID du remboursement (ex: RBT-2026-001)'),
      target_status: z.enum([
        'valide_tresorier',
        'valide_rg',
        'virement_effectue',
        'termine',
        'refuse',
        'a_traiter',
      ] as const).describe('Statut cible (a_traiter = resoumettre une demande refusée : trésorier / RG, ou son demandeur)'),
      motif: z.string().optional().describe('Motif de refus (requis si target_status = "refuse")'),
    },
    async (params) => {
      const acteur = await loadActeur();

      const result = await applyRemboursementTransition(
        {
          groupId: ctx.groupId,
          role: ctx.role,
          userId: ctx.userId,
          email: acteur.email,
          name: acteur.name,
          scopeUniteIds: ctx.scopeUniteIds ?? null,
        },
        params.id,
        params.target_status,
        { motif: params.motif, clientMeta: ctx.clientMeta },
      );

      if (!result.ok) {
        return toolError(
          result.message,
          'Vérifie le statut actuel avec list_remboursements et respecte l’ordre du workflow (motif obligatoire pour « refuse »).',
        );
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    'convert_remboursement_to_depot',
    'Convertit une demande de remboursement déposée par erreur en dépôt / justif d’écriture (statut terminal « converti », aucun email de refus). Trésorier uniquement, et seulement sur une demande « a_traiter » (non validée). Écrit dans Baloo uniquement (aucun appel Comptaweb). Renvoie { ok: true, … } avec le dépôt créé ; erreur (isError) si la conversion est refusée.',
    {
      id: z.string().describe('ID du remboursement (ex: RBT-2026-001)'),
    },
    async (params) => {
      const rbt = await getRemboursement(rbtCtx, params.id);
      if (!rbt || !canConvertRemboursement(ctx.role, rbt.status)) {
        return toolError(
          rbt
            ? 'Conversion impossible : réservée au trésorier, sur une demande non validée (« a_traiter »).'
            : `Remboursement ${params.id} introuvable.`,
          rbt
            ? 'Pour une demande déjà validée, utilise transition_remboursement(refuse) ou demande au trésorier.'
            : "Vérifie l'identifiant avec list_remboursements.",
        );
      }
      try {
        const res = await convertRemboursementToDepot({ groupId: ctx.groupId }, params.id);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, ...res }, null, 2) }] };
      } catch (err) {
        return serviceError(err, 'Relis la demande avec list_remboursements puis relance.');
      }
    },
  );

  server.tool(
    'create_ecriture_remboursement',
    'Crée l’écriture (brouillon) du virement d’une demande de remboursement, liée à la demande, puis la passe en « termine » (notification au soumetteur comme dans l’app). Seulement une fois le virement effectué. Trésorier / RG uniquement. Crée un brouillon local dans Baloo (n\'envoie rien à Comptaweb : push_brouillon_comptaweb ensuite) et notifie par email. Renvoie le résultat en JSON (écriture créée) ; erreur (isError) avec le motif si le statut n\'est pas virement_effectue.',
    {
      id: z.string().describe('ID du remboursement (ex: RBT-2026-001)'),
    },
    async (params) => {
      const out = (data: unknown) => ({
        content: [{ type: 'text' as const, text: JSON.stringify(data, null, 2) }],
      });
      if (!['tresorier', 'RG'].includes(ctx.role)) {
        return forbiddenError('créer l’écriture d’un remboursement', 'aux trésoriers / RG');
      }
      const userRow = await getDb()
        .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
        .get<{ email: string; nom_affichage: string | null }>(ctx.userId);
      try {
        const result = await createEcritureAndTerminer(
          {
            groupId: ctx.groupId,
            role: ctx.role,
            userId: ctx.userId,
            email: userRow?.email ?? '',
            name: userRow?.nom_affichage ?? null,
            scopeUniteIds: ctx.scopeUniteIds ?? [],
          },
          params.id,
        );
        if (!result.ok) {
          return toolError(
            result.error,
            'Vérifie que le virement est effectué (statut virement_effectue) avec list_remboursements.',
          );
        }
        return out(result);
      } catch (err) {
        return serviceError(
          err,
          'Vérifie que le virement est effectué (statut virement_effectue) avec list_remboursements.',
        );
      }
    },
  );

  server.tool(
    'update_remboursement',
    'Met à jour les métadonnées d’un remboursement (date de paiement, justificatif, écriture liée, notes…). Pour changer le statut, utilisez `transition_remboursement` qui applique les règles métier. Écrit dans Baloo uniquement (aucun appel Comptaweb ; `comptaweb_synced` est un simple drapeau mémorisé). Renvoie le remboursement mis à jour en JSON (avec `montant`) ; erreur si l\'id est inconnu (cf. list_remboursements).',
    {
      id: z.string().describe('ID du remboursement (ex: RBT-2026-001)'),
      // status RETIRÉ — utiliser transition_remboursement
      date_paiement: z.string().nullable().optional().describe('Date du paiement effectif (YYYY-MM-DD)'),
      mode_paiement_id: z.string().nullable().optional(),
      justificatif_status: z.enum(['oui', 'en_attente', 'non']).optional(),
      comptaweb_synced: z.boolean().optional(),
      ecriture_id: z.string().nullable().optional().describe("ID de l'écriture liée dans le journal"),
      notes: z.string().nullable().optional(),
      motif_refus: z.string().nullable().optional(),
    },
    async (params) => {
      const { id, ...patch } = params;
      const updated = await updateRemboursement(rbtCtx, id, patch);
      if (!updated) {
        return notFoundError('Remboursement', id, 'list_remboursements');
      }
      return {
        content: [
          {
            type: 'text' as const,
            text: JSON.stringify(
              { ...updated, montant: formatAmount(updated.amount_cents) },
              null,
              2,
            ),
          },
        ],
      };
    },
  );
}
