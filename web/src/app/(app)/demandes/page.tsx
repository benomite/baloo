import Link from 'next/link';
import { Gift, HandCoins, Paperclip } from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { Section } from '@/components/shared/section';
import { Button } from '@/components/ui/button';
import { DemandesList } from '@/components/demandes/demandes-list';
import { getCurrentContext } from '@/lib/context';
import { requireCanSubmit } from '@/lib/auth/access';
import { listDepots } from '@/lib/services/depots';
import { listRemboursements } from '@/lib/services/remboursements';
import { listAbandons } from '@/lib/services/abandons';
import { buildDemandes, rembsToDemande, splitMineAndUnit } from '@/lib/mes-demandes';

export const dynamic = 'force-dynamic';

// « Mes demandes » (#80) : au même endroit, tout ce que la personne a
// demandé — justificatifs déposés, remboursements, dons au groupe — avec
// leur statut. Un chef voit à part, et nommés, les remboursements des
// autres personnes de son unité.
export default async function MesDemandesPage() {
  const ctx = await getCurrentContext();
  requireCanSubmit(ctx.role);
  const isChef = ctx.role === 'chef' && ctx.scopeUniteIds.length > 0;

  const [depots, mesRembs, abandons, rembsUnite] = await Promise.all([
    listDepots({ groupId: ctx.groupId }, { submitted_by_user_id: ctx.userId }),
    listRemboursements({ groupId: ctx.groupId, submittedByUserId: ctx.userId }),
    listAbandons({ groupId: ctx.groupId, submittedByUserId: ctx.userId }, { limit: 500 }),
    isChef
      ? listRemboursements({ groupId: ctx.groupId, scopeUniteIds: ctx.scopeUniteIds })
      : Promise.resolve([]),
  ]);

  const mine = buildDemandes({ depots, rembs: mesRembs, abandons });
  const unit = splitMineAndUnit(rembsUnite, ctx.userId).unit.map(rembsToDemande);

  return (
    <div className="max-w-3xl mx-auto">
      <PageHeader
        title="Mes demandes"
        subtitle="Tes justificatifs déposés, tes demandes de remboursement et tes dons au groupe, avec où ils en sont."
        actions={
          <div className="flex flex-wrap gap-2">
            <Link href="/depot">
              <Button size="sm" variant="outline">
                <Paperclip size={14} strokeWidth={2} />
                Déposer un justif
              </Button>
            </Link>
            <Link href="/remboursements/nouveau">
              <Button size="sm" variant="outline">
                <HandCoins size={14} strokeWidth={2} />
                Demander un remboursement
              </Button>
            </Link>
            <Link href="/abandons/nouveau">
              <Button size="sm" variant="outline">
                <Gift size={14} strokeWidth={2} />
                Faire un don
              </Button>
            </Link>
          </div>
        }
      />

      <div className="space-y-6">
        <Section
          title={isChef ? 'Les miennes' : 'Toutes mes demandes'}
          subtitle={
            mine.length > 0
              ? `${mine.length} demande${mine.length > 1 ? 's' : ''} — clique pour voir le détail.`
              : undefined
          }
          bodyClassName={mine.length > 0 ? 'px-0 pb-0' : undefined}
        >
          {mine.length === 0 ? (
            <p className="text-[13px] text-fg-muted">
              Tu n&apos;as encore rien demandé. Les justificatifs que tu déposes, tes demandes de
              remboursement et tes dons au groupe apparaîtront ici.
            </p>
          ) : (
            <DemandesList items={mine} />
          )}
        </Section>

        {isChef && (
          <Section
            title="Celles de mon unité"
            subtitle="Les demandes de remboursement faites par d'autres personnes de ton unité."
            bodyClassName={unit.length > 0 ? 'px-0 pb-0' : undefined}
          >
            {unit.length === 0 ? (
              <p className="text-[13px] text-fg-muted">
                Personne d&apos;autre dans ton unité n&apos;a demandé de remboursement.
              </p>
            ) : (
              <DemandesList items={unit} showDemandeur />
            )}
          </Section>
        )}
      </div>
    </div>
  );
}
