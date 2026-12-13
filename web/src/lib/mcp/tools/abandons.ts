import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpContext } from '../auth';
import { forbiddenError, invalidArgError, notFoundError, serviceError, toolError } from '../errors';
import { PAGING_SHAPE, FETCH_ALL, paginate, listResult, docListe } from '../paging';
import {
  listAbandons,
  updateAbandon,
  getAbandon,
  canEditAbandon,
} from '@/lib/services/abandons';
import { formatAmount, parseAmount } from '@/lib/format';
import { applyAbandonTransition, setAbandonCerfaEmis } from '@/lib/services/abandon-transition';
import {
  AbandonAttestationError,
  AbandonForbiddenError,
  declareAbandon,
  reviseAbandon,
  type AbandonActor,
} from '@/lib/services/abandon-signing';
import { ATTESTATION_RENONCIATION } from '@/lib/abandon-attestation';
import { currentTimestamp } from '@/lib/ids';
import { resolveDemandeOwner } from '@/lib/services/remboursement-demande';
import { notifierAbandonCree } from '@/lib/services/demande-notifications';
import { attachJustificatif, validateJustifAttachment } from '@/lib/services/justificatifs';
import { resolveScopedUnite } from '@/lib/scope';
import { getDb } from '@/lib/db';
import { logError } from '@/lib/log';
import { SUBMIT_ROLES } from '@/lib/auth/access';

const ABANDON_STATUS = z.enum(['a_traiter', 'valide', 'envoye_national', 'refuse']);

const ATTESTATION_PARAM = z
  .boolean()
  .describe(
    `Signature électronique du donateur : true seulement s'il atteste lui-même sur l'honneur — « ${ATTESTATION_RENONCIATION} ». Ne jamais la cocher à sa place.`,
  );

const FICHIER = z.object({
  filename: z.string().min(1).describe('Nom du fichier avec extension (ex: ticket.pdf)'),
  content_base64: z.string().min(1),
  mime_type: z.string().optional(),
});

function toFichier(f: z.infer<typeof FICHIER>) {
  return {
    filename: f.filename,
    content: Buffer.from(f.content_base64, 'base64'),
    mime_type: f.mime_type ?? null,
  };
}

export function registerAbandonTools(server: McpServer, ctx: McpContext) {
  const abandonCtx = { groupId: ctx.groupId, scopeUniteIds: ctx.scopeUniteIds ?? null };

  // Identité de l'acteur pour les signatures (McpContext n'expose ni email
  // ni nom) — même résolution que transition_remboursement.
  async function resolveActor(): Promise<AbandonActor> {
    const row = await getDb()
      .prepare('SELECT email, nom_affichage FROM users WHERE id = ?')
      .get<{ email: string; nom_affichage: string | null }>(ctx.userId);
    return {
      groupId: ctx.groupId,
      userId: ctx.userId,
      email: row?.email ?? '',
      name: row?.nom_affichage ?? null,
      role: ctx.role,
    };
  }

  server.tool(
    'list_abandons',
    `Liste les abandons de frais (dépenses non remboursées, don à l'asso) : id, donateur, email, amount_cents + \`montant\`, date_depense, nature, unité, année fiscale, statut, CERFA émis, notes. Filtres annee_fiscale, donateur, status. ${docListe()}`,
    {
      annee_fiscale: z.string().optional().describe('Filtrer par année fiscale (ex: "2025")'),
      donateur: z.string().optional(),
      status: ABANDON_STATUS.optional(),
      ...PAGING_SHAPE,
    },
    async ({ limit, offset, ...filters }) => {
      const rows = await listAbandons(abandonCtx, { ...filters, limit: FETCH_ALL });
      const items = rows.map((r) => ({ ...r, montant: formatAmount(r.amount_cents) }));
      return listResult(paginate(items, { limit, offset }));
    },
  );

  server.tool(
    'create_abandon',
    [
      "Déclare un abandon de frais (don à l'asso ouvrant droit à reçu fiscal), comme le formulaire de l'app :",
      "la feuille d'abandon est générée depuis ces informations et signée électroniquement par le donateur",
      "(attestation obligatoire) ; rien à télécharger ni à scanner. L'année fiscale suit la date, les",
      'trésoriers sont prévenus (sauf toi). La déclaration appartient au compte du groupe qui porte l’email du',
      "donateur (elle apparaît dans ses « Mes demandes ») ; sans email ou sans compte, elle t'appartient.",
      'Justificatifs facultatifs, en base64 (au-delà d’environ 4 Mo, dépose-les via l’app) : un fichier qui ne peut pas',
      'être attaché après la création est seulement consigné dans les logs serveur, pas signalé dans la réponse (vérifier',
      "avec list_justificatifs(entity_type='abandon', entity_id=<id>)). Écrit dans Baloo, envoie un email aux trésoriers ;",
      'aucun appel Comptaweb. Renvoie l’abandon créé en JSON (id, statut, `montant`, `proprietaire`).',
    ].join(' '),
    {
      attestation: ATTESTATION_PARAM,
      prenom: z.string().min(1).describe('Prénom du donateur'),
      nom: z.string().min(1).describe('Nom du donateur'),
      email: z.string().email().optional().describe('Email du donateur'),
      montant: z.string().describe('Montant abandonné (ex: "42,50")'),
      date_depense: z.string().min(1).describe('Date de la dépense (YYYY-MM-DD)'),
      nature: z.string().min(1).describe('Nature de la dépense'),
      unite_id: z.string().optional(),
      notes: z.string().optional(),
      justificatifs: z.array(FICHIER).optional().describe('Justificatifs de la dépense'),
    },
    async (params) => {
      const text = (t: string) => ({ content: [{ type: 'text' as const, text: t }] });
      if (!(SUBMIT_ROLES as readonly string[]).includes(ctx.role)) {
        return forbiddenError('déclarer un abandon de frais', 'aux rôles qui peuvent déposer une demande');
      }
      if (params.attestation !== true) {
        return invalidArgError('attestation', 'true, donné par le donateur lui-même (ne jamais le cocher à sa place)');
      }

      let amount_cents: number;
      let unite_id: string | null;
      const justifs = (params.justificatifs ?? []).map(toFichier);
      try {
        amount_cents = parseAmount(params.montant);
        unite_id = resolveScopedUnite(ctx.scopeUniteIds ?? [], params.unite_id ?? null);
        // Fichiers vérifiés avant tout INSERT : pas de déclaration orpheline.
        for (const f of justifs) {
          validateJustifAttachment({ filename: f.filename, size: f.content.length, mime_type: f.mime_type });
        }
      } catch (err) {
        return serviceError(
          err,
          'Vérifie montant (format "42,50"), unite_id (list_unites) et les justificatifs (nom avec extension, ≤ 4 Mo).',
        );
      }

      const prenom = params.prenom.trim();
      const nom = params.nom.trim();
      const owner = await resolveDemandeOwner(ctx, params.email ?? null);
      const actor = await resolveActor();
      let created;
      try {
        created = await declareAbandon(
          actor,
          {
            attestation: params.attestation,
            donateur: `${prenom} ${nom}`,
            prenom,
            nom,
            email: params.email?.trim() || null,
            amount_cents,
            date_depense: params.date_depense,
            nature: params.nature.trim(),
            unite_id,
            annee_fiscale: params.date_depense.slice(0, 4),
            notes: params.notes?.trim() || null,
            submitted_by_user_id: owner.userId,
          },
          ctx.clientMeta,
        );
      } catch (err) {
        if (err instanceof AbandonAttestationError) {
          return invalidArgError('attestation', 'true, donné par le donateur lui-même');
        }
        throw err;
      }

      for (const f of justifs) {
        try {
          await attachJustificatif(
            { groupId: ctx.groupId },
            { entity_type: 'abandon', entity_id: created.id, ...f },
          );
        } catch (err) {
          logError('abandons', 'Attache fichier échouée', err);
        }
      }

      await notifierAbandonCree({ groupId: ctx.groupId, email: actor.email }, created);

      return text(
        JSON.stringify(
          {
            ...created,
            montant: formatAmount(created.amount_cents),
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
    'transition_abandon',
    'Change le statut d’un abandon de frais en appliquant les règles de workflow. Statuts possibles : valide, envoye_national, refuse, a_traiter (rouvre un abandon refusé : le refus et son motif restent dans l’historique ; le demandeur peut aussi le corriger et le renvoyer lui-même via `update_abandon`). La validation (valide) signe électroniquement la feuille au nom du trésorier / RG et la régénère, comme dans l’app ; le demandeur est prévenu par email de chaque décision. Pour changer le statut, utilisez ce tool plutôt que `update_abandon`. Écrit dans Baloo (statut, signature, feuille) et envoie un email au demandeur (sauf s’il est l’auteur de la décision ; best-effort : un échec d’envoi est loggé) ; aucun appel Comptaweb. Renvoie le résultat de la transition en JSON ; erreur (isError) avec le motif si la transition est refusée (rôle, statut actuel).',
    {
      id: z.string().describe("ID de l'abandon (ex: ABF-2026-001)"),
      target_status: z.enum(['valide', 'envoye_national', 'refuse', 'a_traiter'] as const).describe('Statut cible (a_traiter = rouvrir un abandon refusé)'),
      motif: z.string().optional().describe('Motif de refus (requis si target_status = "refuse")'),
    },
    async (params) => {
      const opts: { motif?: string; sentToNationalAt?: string | null } = {};
      if (params.target_status === 'refuse') opts.motif = params.motif;
      if (params.target_status === 'envoye_national') opts.sentToNationalAt = currentTimestamp();

      const actor = await resolveActor();
      const result = await applyAbandonTransition(
        {
          groupId: ctx.groupId,
          role: ctx.role,
          userId: ctx.userId,
          email: actor.email,
          name: actor.name,
        },
        params.id,
        params.target_status,
        { ...opts, clientMeta: ctx.clientMeta },
      );

      if (!result.ok) {
        return toolError(
          result.message,
          'Vérifie le statut actuel avec list_abandons et le rôle (trésorier / RG), puis relance.',
        );
      }
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(result, null, 2) }],
      };
    },
  );

  server.tool(
    'update_abandon',
    'Met à jour un abandon de frais. Champs métier (donateur, montant, date, nature, unité) : modifiables uniquement tant que la demande est `a_traiter` ou `refuse`, par le demandeur ou un trésorier/RG — l’année fiscale suit la date ; les signatures précédentes (donateur, validation) deviennent périmées et le donateur re-signe (attestation requise), comme dans l’app. Sur un abandon refusé, la modification le renvoie à `a_traiter` (le refus reste dans l’historique) et les trésoriers sont prévenus par email qu’il revient. Notes et métadonnées (CERFA émis, envoi national, motif refus) : à tout moment. Pour changer le statut, utilisez `transition_abandon`. Pas d’ajout de pièce via MCP (upload UI uniquement). Écrit dans Baloo ; quand `cerfa_emis` passe à vrai, le demandeur est prévenu par email (sauf s’il est l’auteur de l’action ; best-effort) ; aucun appel Comptaweb. Renvoie l’abandon mis à jour en JSON (avec `montant`) ; erreur (isError) si l’id est inconnu, le statut n’est plus a_traiter ou l’attestation manque.',
    {
      id: z.string().describe("ID de l'abandon (ex: ABF-2026-001)"),
      // status RETIRÉ — utiliser transition_abandon
      prenom: z.string().optional(),
      nom: z.string().optional(),
      email: z.string().email().nullable().optional(),
      montant: z.string().optional().describe('Montant abandonné (ex: "42,50")'),
      date_depense: z.string().optional().describe('Date de la dépense (YYYY-MM-DD)'),
      nature: z.string().optional(),
      unite_id: z.string().nullable().optional(),
      notes: z.string().nullable().optional(),
      cerfa_emis: z.boolean().optional().describe('Le CERFA fiscal a-t-il été émis ?'),
      cerfa_emis_at: z.string().nullable().optional(),
      sent_to_national_at: z.string().nullable().optional(),
      motif_refus: z.string().nullable().optional(),
      attestation: ATTESTATION_PARAM.optional().describe(
        `Requis (true) pour modifier un champ métier : la feuille est régénérée et re-signée par le donateur, qui doit attester lui-même — « ${ATTESTATION_RENONCIATION} ».`,
      ),
    },
    async (params) => {
      const text =(t: string) => ({ content: [{ type: 'text' as const, text: t }] });
      const {
        id, prenom, nom, email, montant, date_depense, nature, unite_id, notes, attestation,
        cerfa_emis, cerfa_emis_at, ...meta
      } = params;
      // CERFA émis : traité après les autres champs, par le service de l'app.
      const metaPatch = cerfa_emis === undefined ? { ...meta, cerfa_emis_at } : meta;

      const touchesFields = [prenom, nom, email, montant, date_depense, nature, unite_id].some(
        (v) => v !== undefined,
      );
      let updated = null;

      if (touchesFields) {
        const existing = await getAbandon(abandonCtx, id);
        if (!existing) return notFoundError('Abandon', id, 'list_abandons');
        const isAdmin = ctx.role === 'tresorier' || ctx.role === 'RG';
        const isOwner =
          !!existing.submitted_by_user_id && existing.submitted_by_user_id === ctx.userId;
        if (!canEditAbandon(existing.status, { isAdmin, isOwner })) {
          return toolError(
            `Abandon ${id} non modifiable : statut « ${existing.status} » (seuls « a_traiter » et « refuse » sont éditables, par le demandeur ou un trésorier/RG).`,
            'Pour changer le statut utilise transition_abandon ; les notes et métadonnées restent modifiables seules.',
          );
        }
        const newPrenom = prenom ?? existing.prenom;
        const newNom = nom ?? existing.nom;
        const date = date_depense ?? existing.date_depense;
        if (attestation !== true) {
          return invalidArgError(
            'attestation',
            'true pour modifier un champ métier (le donateur re-signe lui-même la feuille régénérée)',
          );
        }
        try {
        updated = await reviseAbandon(await resolveActor(), id, {
          donateur:
            prenom !== undefined || nom !== undefined
              ? [newPrenom, newNom].filter(Boolean).join(' ')
              : existing.donateur,
          prenom: newPrenom,
          nom: newNom,
          email: email !== undefined ? email : existing.email,
          amount_cents: montant !== undefined ? parseAmount(montant) : existing.amount_cents,
          date_depense: date,
          nature: nature ?? existing.nature,
          unite_id: unite_id !== undefined ? unite_id : existing.unite_id,
          annee_fiscale: date_depense !== undefined ? date.slice(0, 4) : existing.annee_fiscale,
          notes: notes !== undefined ? notes : existing.notes,
        }, { attestation, clientMeta: ctx.clientMeta });
        } catch (err) {
          if (err instanceof AbandonForbiddenError) {
            return forbiddenError('modifier cet abandon', 'au demandeur ou aux trésoriers / RG');
          }
          throw err;
        }
        if (!updated) {
          return toolError(
            `Abandon ${id} a changé de statut entre-temps, rien modifié.`,
            'Relis-le avec list_abandons puis relance si besoin.',
          );
        }
        if (Object.values(metaPatch).some((v) => v !== undefined)) {
          updated = await updateAbandon(abandonCtx, id, metaPatch);
        }
      } else {
        updated = await updateAbandon(abandonCtx, id, { ...metaPatch, notes });
      }

      // Même service que l'app : rôle trésorier / RG, et le demandeur est
      // prévenu quand le reçu est émis (#73).
      if (updated && cerfa_emis !== undefined) {
        const r = await setAbandonCerfaEmis(ctx, id, cerfa_emis, { at: cerfa_emis_at });
        if (!r.ok) {
          return r.reason === 'not_found'
            ? notFoundError('Abandon', id, 'list_abandons')
            : forbiddenError('marquer le CERFA émis', 'aux trésoriers / RG');
        }
        updated = r.abandon;
      }

      if (!updated) return notFoundError('Abandon', id, 'list_abandons');
      return text(
        JSON.stringify({ ...updated, montant: formatAmount(updated.amount_cents) }, null, 2),
      );
    },
  );
}
