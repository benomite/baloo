import Link from 'next/link';
import { Unlink } from 'lucide-react';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Button } from '@/components/ui/button';
import { PageHeader } from '@/components/layout/page-header';
import { SectionHeader } from '@/components/shared/section';
import { RemboursementStatusBadge } from '@/components/shared/status-badge';
import { Amount } from '@/components/shared/amount';
import { EmptyState } from '@/components/shared/empty-state';
import { Alert } from '@/components/ui/alert';
import { TabLink } from '@/components/shared/tab-link';
import { listRemboursements } from '@/lib/queries/remboursements';
import { listRemboursements as listMyRemboursements } from '@/lib/services/remboursements';
import { getDb } from '@/lib/db';
import { getCurrentContext } from '@/lib/context';
import { requireCanSubmit } from '@/lib/auth/access';
import { statutAValiderPourRole } from '@/lib/services/remboursements-a-valider';
import { splitMineAndUnit } from '@/lib/mes-demandes';
import type { Remboursement } from '@/lib/types';

const ADMIN_ROLES = ['tresorier', 'RG'];

export default async function RemboursementsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const [ctx, params] = await Promise.all([getCurrentContext(), searchParams]);
  requireCanSubmit(ctx.role);
  const isAdmin = ADMIN_ROLES.includes(ctx.role);

  // Onglet « À valider » contextuel au rôle : le trésorier voit ce qu'il
  // doit valider en premier (a_traiter), le RG ce qu'il doit contresigner
  // (valide_tresorier). Les rôles qui ne valident rien → pas d'onglet.
  const validateStatus = statutAValiderPourRole(ctx.role);
  const showValidateTab = validateStatus !== null;
  const isValidateTab = showValidateTab && params.tab === 'a-valider';
  const unlinkedFilter = !isValidateTab && params.unlinked === '1';
  const statusFilter = isValidateTab ? validateStatus : params.status || undefined;

  // Compteurs affichés sur les tabs pour donner la visibilité sans devoir
  // cliquer (utile pour le trésorier qui voit l'app chaque jour). Visibles
  // aux admins seulement. Le scope tresorier/RG = tout le groupe, donc un
  // COUNT direct par group_id suffit (pas de restriction d'unité).
  const [remboursements, unlinkedCountRow, validateCountRow] = await Promise.all([
    listRemboursements({
      status: statusFilter,
      unite_id: params.unite_id || undefined,
      search: params.search || undefined,
      unlinkedOnly: unlinkedFilter,
    }),
    isAdmin
      ? getDb()
          .prepare(
            `SELECT COUNT(*) AS n FROM remboursements
             WHERE group_id = ? AND ecriture_id IS NULL
               AND status IN ('virement_effectue', 'termine')`,
          )
          .get<{ n: number }>(ctx.groupId)
      : Promise.resolve(null),
    showValidateTab
      ? getDb()
          .prepare(
            `SELECT COUNT(*) AS n FROM remboursements
             WHERE group_id = ? AND status = ?`,
          )
          .get<{ n: number }>(ctx.groupId, validateStatus)
      : Promise.resolve(null),
  ]);
  const unlinkedCount = unlinkedCountRow?.n ?? 0;
  const validateCount = validateCountRow?.n ?? 0;

  const banners = (
    <>
      {params.rbt_created && (
        <Alert variant="success" className="mb-6">
          Demande <code className="font-mono text-[12.5px] font-medium">{params.rbt_created}</code> enregistrée. Tu recevras un mail à chaque étape.
        </Alert>
      )}
      {params.error && (
        <Alert variant="error" className="mb-6">{params.error}</Alert>
      )}
    </>
  );

  // Vue membre / chef (#80) : jamais le vocabulaire admin. Le chef voit aussi
  // les demandes de son unité (scope du service) : on les sépare des siennes.
  if (!isAdmin) {
    const isChef = ctx.role === 'chef';
    // « Les miens » : toutes mes demandes, quelle que soit leur unité (le
    // scope unité du chef en laisserait de côté).
    const mine = await listMyRemboursements(
      { groupId: ctx.groupId, submittedByUserId: ctx.userId },
      { status: statusFilter },
    );
    const unit = isChef ? splitMineAndUnit(remboursements, ctx.userId).unit : [];
    return (
      <div>
        {banners}
        <PageHeader
          title={isChef ? 'Remboursements — les miens et ceux de mon unité' : 'Mes remboursements'}
          subtitle={
            <>
              Tes dépôts de justifs et tes dons sont aussi dans{' '}
              <Link href="/demandes" className="font-medium text-brand hover:underline underline-offset-2">
                Mes demandes
              </Link>
              .
            </>
          }
        >
          <Link href="/remboursements/nouveau">
            <Button>Demander un remboursement</Button>
          </Link>
        </PageHeader>

        <div className="space-y-8">
          <div>
            {isChef && <SectionHeader title="Les miens" />}
            {mine.length === 0 ? (
              <EmptyState
                emoji="📭"
                title="Aucune demande de remboursement"
                description="Tu as avancé des frais pour le groupe ? Demande leur remboursement, avec le justif."
                action={
                  <Link href="/remboursements/nouveau">
                    <Button size="sm">Demander un remboursement</Button>
                  </Link>
                }
              />
            ) : (
              <RembsTable rows={mine} isAdmin={false} />
            )}
          </div>

          {isChef && (
            <div>
              <SectionHeader
                title="Ceux de mon unité"
                subtitle="Demandés par d'autres personnes de ton unité."
              />
              {unit.length === 0 ? (
                <p className="text-[13px] text-fg-muted">
                  Personne d&apos;autre dans ton unité n&apos;a demandé de remboursement.
                </p>
              ) : (
                <RembsTable rows={unit} isAdmin={false} />
              )}
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div>
      {banners}
      <PageHeader title="Remboursements">
        <Link href="/remboursements/nouveau">
          <Button>Nouvelle demande</Button>
        </Link>
      </PageHeader>

      <div className="mb-4 flex flex-wrap gap-6 border-b">
        <TabLink href="/remboursements" active={!unlinkedFilter && !isValidateTab}>
          Toutes
        </TabLink>
        {showValidateTab && (
          <TabLink href="/remboursements?tab=a-valider" active={isValidateTab}>
            <span className="inline-flex items-center gap-1.5">
              À valider
              {validateCount > 0 && (
                <span className="inline-flex items-center justify-center rounded-full bg-brand/10 text-brand dark:bg-brand/20 text-[10.5px] font-semibold px-1.5 min-w-[18px] h-[18px]">
                  {validateCount}
                </span>
              )}
            </span>
          </TabLink>
        )}
        <TabLink href="/remboursements?unlinked=1" active={unlinkedFilter}>
          <span className="inline-flex items-center gap-1.5">
            À rattacher
            {unlinkedCount > 0 && (
              <span className="inline-flex items-center justify-center rounded-full bg-amber-100 text-amber-900 dark:bg-amber-950/40 dark:text-amber-200 text-[10.5px] font-semibold px-1.5 min-w-[18px] h-[18px]">
                {unlinkedCount}
              </span>
            )}
          </span>
        </TabLink>
      </div>

      {remboursements.length === 0 ? (
        isValidateTab ? (
          <EmptyState
            emoji="✅"
            title="Rien à valider"
            description="Aucune demande n'attend ta validation pour le moment."
          />
        ) : unlinkedFilter ? (
          <EmptyState
            emoji="🎯"
            title="Tout est rattaché"
            description="Aucune demande virée n'attend d'écriture comptable. Bon boulot."
          />
        ) : (
          <EmptyState
            emoji="📭"
            title="Pas de remboursement à traiter"
            description="Personne n'a déposé de demande pour le moment. Tu peux en saisir une pour autrui."
            action={
              <Link href="/remboursements/nouveau">
                <Button size="sm">Nouvelle demande</Button>
              </Link>
            }
          />
        )
      ) : (
        <RembsTable rows={remboursements} isAdmin />
      )}
    </div>
  );
}

function RembsTable({ rows, isAdmin }: { rows: Remboursement[]; isAdmin: boolean }) {
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Date</TableHead>
          <TableHead>Demandeur</TableHead>
          <TableHead>Nature</TableHead>
          <TableHead className="text-right">Montant</TableHead>
          <TableHead>Unité</TableHead>
          <TableHead>Statut</TableHead>
          <TableHead>Justif.</TableHead>
          {isAdmin && <TableHead>Écriture</TableHead>}
        </TableRow>
      </TableHeader>
      <TableBody>
        {rows.map((r) => {
          const needsLink =
            !r.ecriture_id &&
            (r.status === 'virement_effectue' || r.status === 'termine');
          return (
            <TableRow key={r.id}>
              <TableCell className="whitespace-nowrap">{r.date_depense}</TableCell>
              <TableCell>
                <Link
                  href={`/remboursements/${r.id}`}
                  className="hover:underline font-medium"
                >
                  {r.demandeur}
                </Link>
              </TableCell>
              <TableCell>{r.nature}</TableCell>
              <TableCell className="text-right font-medium">
                <Amount cents={r.amount_cents} />
              </TableCell>
              <TableCell>{r.unite_code ?? '—'}</TableCell>
              <TableCell>
                <RemboursementStatusBadge status={r.status} />
              </TableCell>
              <TableCell>
                {r.justificatif_status === 'oui'
                  ? '✓'
                  : r.justificatif_status === 'en_attente'
                    ? '⏳'
                    : '✗'}
              </TableCell>
              {isAdmin && (
                <TableCell>
                  {r.ecriture_id ? (
                    <Link
                      href={`/ecritures/${r.ecriture_id}`}
                      className="text-[12.5px] font-mono text-brand hover:underline"
                    >
                      {r.ecriture_id}
                    </Link>
                  ) : needsLink ? (
                    <span
                      className="inline-flex items-center gap-1 text-[11.5px] text-amber-700 dark:text-amber-300"
                      title="Cette demande a été virée mais n'est pas liée à une écriture comptable."
                    >
                      <Unlink size={12} strokeWidth={2} />
                      à rattacher
                    </span>
                  ) : (
                    <span className="text-fg-subtle text-[12.5px]">—</span>
                  )}
                </TableCell>
              )}
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
