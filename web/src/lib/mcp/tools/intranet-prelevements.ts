import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpContext } from '../auth';
import { prelevementsNational } from '@/lib/intranet/journal-structure';
import {
  rapprocherPrelevements,
  TOLERANCE_JOURS,
  type LigneBancaire,
} from '@/lib/intranet/rapprochement-prelevements';
import { listEcritures } from '@/lib/services/ecritures';
import { withAutoReLogin, listRapprochementBancaire } from '@/lib/comptaweb';

// #113 — Journal structure de l'Intranet : prélèvements du national. Lecture
// à la demande, rien n'est écrit dans l'Intranet ni stocké dans Baloo.
export function registerIntranetPrelevementsTools(server: McpServer, ctx?: McpContext) {
  server.tool(
    'intranet_prelevements_national',
    "Lit dans l'Intranet SGDF (Comptabilité > Journal structure) les prélèvements du national sur le compte du groupe (cotisations, compte 6586) et leurs annulations, sur une période. Retourne date, libellé, montant en centimes (annulation = crédit, négatif), référence Intranet, et le total. Lecture seule : n'écrit rien dans l'Intranet, ne stocke rien dans Baloo. Lu EN DIRECT dans l'Intranet à chaque appel (lent, pas de cache) ; non paginé ; aucun appel Comptaweb. En erreur (isError) : { erreur }.",
    {
      date_debut: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Début de période (YYYY-MM-DD)'),
      date_fin: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fin de période (YYYY-MM-DD)'),
    },
    async ({ date_debut, date_fin }) => {
      try {
        const res = await prelevementsNational(date_debut, date_fin);
        return { content: [{ type: 'text' as const, text: JSON.stringify(res, null, 2) }] };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }) }], isError: true };
      }
    },
  );

  // #116 — rapprochement avec la banque. Lecture seule des deux côtés.
  server.tool(
    'rapprocher_prelevements_national',
    "Rapproche les prélèvements du national lus dans l'Intranet (Journal structure) avec les lignes bancaires du groupe (lignes Comptaweb non rapprochées + lignes déjà liées à une écriture Baloo) : même montant, date la plus proche (±4 jours), libellé en cas d'égalité ; une ligne bancaire n'est jamais prise deux fois, une annulation (crédit) se rapproche d'un crédit. Retourne trois listes : paires rapprochées, débits bancaires sans ligne Intranet, lignes Intranet sans débit bancaire. Lecture seule : n'écrit rien dans l'Intranet ni dans Comptaweb. APPELLE Comptaweb EN DIRECT à chaque appel (lecture de la page de rapprochement bancaire, pour les lignes non rapprochées) et l'Intranet en direct (lent, pas de cache) ; les lignes déjà liées sont lues dans la base Baloo. Non paginé. En erreur (isError) : { erreur } (ex. Comptaweb ou Intranet injoignable).",
    {
      date_debut: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Début de période (YYYY-MM-DD)'),
      date_fin: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).describe('Fin de période (YYYY-MM-DD)'),
    },
    async ({ date_debut, date_fin }) => {
      try {
        const [intranet, banque] = await Promise.all([
          prelevementsNational(date_debut, date_fin),
          lignesBancairesPeriode(ctx, date_debut, date_fin),
        ]);
        // Les lignes bancaires sont lues avec une marge autour de la période
        // (un prélèvement en bord de période peut tomber de l'autre côté) ;
        // on ne liste en sortie que celles de la période. Tous les débits
        // bancaires sans correspondance sont listés, pas seulement ceux du national.
        const res = rapprocherPrelevements(banque, intranet.prelevements);
        return {
          content: [
            {
              type: 'text' as const,
              text: JSON.stringify(
                {
                  du: date_debut,
                  au: date_fin,
                  rapprochees: res.rapprochees,
                  debits_bancaires_sans_ligne_intranet: res.banqueSansIntranet.filter(
                    (l) => l.montantCentimes > 0 && l.date >= date_debut && l.date <= date_fin,
                  ),
                  lignes_intranet_sans_debit_bancaire: res.intranetSansBanque,
                },
                null,
                2,
              ),
            },
          ],
        };
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text' as const, text: JSON.stringify({ erreur: message }) }], isError: true };
      }
    },
  );
}

const MARGE_JOURS = TOLERANCE_JOURS;
const decaler = (d: string, n: number) =>
  new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Lignes bancaires de la période (± marge), débit positif / crédit négatif. */
export async function lignesBancairesPeriode(
  ctx: McpContext | undefined,
  du: string,
  au: string,
): Promise<LigneBancaire[]> {
  const from = decaler(du, -MARGE_JOURS);
  const to = decaler(au, MARGE_JOURS);
  const out: LigneBancaire[] = [];

  // Lignes Comptaweb pas encore rapprochées (montant bancaire : débit négatif).
  // La sync crée aussi une écriture brouillon portant ligne_bancaire_id pour
  // ces lignes : on garde une seule entrée par ligne bancaire, celle de Comptaweb.
  const cw = await withAutoReLogin((cfg) => listRapprochementBancaire(cfg));
  const idsCw = new Set<string>();
  for (const l of cw.ecrituresBancaires) {
    idsCw.add(String(l.id));
    if (l.dateOperation < from || l.dateOperation > to) continue;
    out.push({
      id: `cw:${l.id}`,
      date: l.dateOperation,
      libelle: l.intitule,
      montantCentimes: -l.montantCentimes,
    });
  }

  // Lignes déjà liées à une écriture Baloo : une entrée par ligne bancaire
  // (une ligne découpée en sous-lignes = plusieurs écritures, montants sommés).
  const { ecritures } = await listEcritures(
    { groupId: ctx?.groupId ?? '', scopeUniteIds: ctx?.scopeUniteIds },
    { date_debut: from, date_fin: to, limit: 5000 },
  );
  const parLigne = new Map<string, LigneBancaire>();
  for (const e of ecritures) {
    if (e.ligne_bancaire_id == null || e.type === 'transfert_interne') continue;
    const cle = String(e.ligne_bancaire_id);
    if (idsCw.has(cle)) continue;
    const montant = e.type === 'depense' ? e.amount_cents : -e.amount_cents;
    const existante = parLigne.get(cle);
    if (existante) {
      existante.montantCentimes += montant;
    } else {
      parLigne.set(cle, {
        id: `ecriture:${e.id}`,
        date: e.date_ecriture,
        libelle: e.libelle_origine ?? e.description,
        montantCentimes: montant,
      });
    }
  }
  out.push(...parLigne.values());
  return out;
}
