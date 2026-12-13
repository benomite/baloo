import Link from 'next/link';
import {
  ArrowRight,
  CircleHelp,
  Gift,
  HandCoins,
  Paperclip,
  Sparkles,
  Tent,
  X,
  type LucideIcon,
} from 'lucide-react';
import { PageHeader } from '@/components/layout/page-header';
import { Section, SectionHeader } from '@/components/shared/section';
import { PendingButton } from '@/components/shared/pending-button';
import { DemandesList } from '@/components/demandes/demandes-list';
import { getDashboardData } from '@/lib/services/dashboard';
import { TreasurerDashboard } from '@/components/dashboard/treasurer-dashboard';
import { getCurrentContext } from '@/lib/context';
import { listRemboursements } from '@/lib/services/remboursements';
import { listAbandons } from '@/lib/services/abandons';
import { listDepots } from '@/lib/services/depots';
import { buildDemandes, type DemandeItem } from '@/lib/mes-demandes';
import { dismissWelcomeBanner } from '@/lib/actions/onboarding';
import { isWelcomeBannerDismissed } from '@/lib/onboarding-cookie';

const ROLE_LABEL: Record<string, string> = {
  tresorier: 'trésorier',
  RG: 'responsable de groupe',
  chef: "chef d'unité",
  membre: 'membre',
};

const ADMIN_ROLES = ['tresorier', 'RG'];
const SUBMIT_ROLES = ['tresorier', 'RG', 'chef', 'membre', 'equipier', 'parent'];

// La home lit les cookies (auth + welcome banner) → ne peut pas être
// rendue statiquement. Sans ça, Next tente la prérendu au build et
// plante avec "Dynamic server usage: Route / couldn't be rendered
// statically because it used `headers`".
export const dynamic = 'force-dynamic';

function firstName(fullName: string | null | undefined, email: string): string {
  if (fullName) {
    const trimmed = fullName.trim();
    if (trimmed) return trimmed.split(/\s+/)[0];
  }
  return email.split('@')[0];
}

export default async function HomePage() {
  const [ctx, welcomeDismissed] = await Promise.all([
    getCurrentContext(),
    isWelcomeBannerDismissed(),
  ]);

  // Admin → dashboard trésorier. chef + membre → home didactique (rendu ci-dessous).
  if (ADMIN_ROLES.includes(ctx.role)) {
    const data = await getDashboardData({ groupId: ctx.groupId });
    return (
      <div className="max-w-5xl mx-auto">
        <PageHeader
          title={`Bonjour ${firstName(ctx.name, ctx.email)}`}
          subtitle="Voici l'état de la trésorerie et ce qui attend ton action."
        />
        <TreasurerDashboard data={data} />
      </div>
    );
  }

  const isChef = ctx.role === 'chef';
  const canSubmit = SUBMIT_ROLES.includes(ctx.role);

  const [myDepots, myRbts, myAbandons] = await Promise.all([
    canSubmit
      ? listDepots({ groupId: ctx.groupId }, { submitted_by_user_id: ctx.userId })
      : Promise.resolve([]),
    canSubmit
      ? listRemboursements(
          { groupId: ctx.groupId, submittedByUserId: ctx.userId },
          { limit: 5 },
        )
      : Promise.resolve([]),
    canSubmit
      ? listAbandons(
          { groupId: ctx.groupId, submittedByUserId: ctx.userId },
          { limit: 5 },
        )
      : Promise.resolve([]),
  ]);

  const hello = `Bonjour ${firstName(ctx.name, ctx.email)}`;
  const myDemands = buildDemandes({ depots: myDepots, rembs: myRbts, abandons: myAbandons });

  return (
    <div className="max-w-5xl mx-auto">
      <PageHeader
        title={hello}
        subtitle="Voici ce que tu peux faire dans Baloo, et où aller pour chaque chose."
      />

      {!welcomeDismissed && (
        <WelcomeBanner roleLabel={ROLE_LABEL[ctx.role] ?? ctx.role} canSubmit={canSubmit} />
      )}

      <div className="space-y-8">
        {canSubmit && <QuickActions showCamps={isChef} />}

        {canSubmit && (
          <MyDemandsSection demandes={myDemands} />
        )}
      </div>
    </div>
  );
}

function WelcomeBanner({
  roleLabel,
  canSubmit,
}: {
  roleLabel: string;
  canSubmit: boolean;
}) {
  return (
    <div className="mb-6 relative rounded-xl border border-brand-100 bg-brand-50/40 px-4 py-3 sm:px-5 sm:py-4">
      <form
        action={dismissWelcomeBanner}
        className="absolute top-2 right-2"
      >
        <PendingButton
          variant="ghost"
          size="icon-sm"
          pendingLabel=""
          className="text-fg-subtle hover:text-fg"
          aria-label="Masquer le message de bienvenue"
        >
          <X size={13} strokeWidth={2} />
        </PendingButton>
      </form>
      <div className="flex items-start gap-3 pr-8">
        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand text-bg-elevated">
          <Sparkles size={16} strokeWidth={1.75} />
        </span>
        <div className="min-w-0">
          <h2 className="text-[14px] font-semibold text-fg leading-tight">
            Bienvenue sur Baloo
          </h2>
          <p className="mt-1 text-[12.5px] text-fg-muted leading-relaxed">
            Tu es {roleLabel} dans ton groupe SGDF.{' '}
            {canSubmit
              ? 'Tu peux déposer un justif, demander un remboursement ou faire un don au groupe — utilise les raccourcis ci-dessous, puis suis-les dans « Mes demandes ».'
              : 'Ton rôle ne te permet pas encore de faire une demande : vois avec le trésorier de ton groupe.'}{' '}
            Pour comprendre comment tout marche,{' '}
            <Link
              href="/aide"
              className="font-medium text-brand hover:underline underline-offset-2"
            >
              consulte la page d&apos;aide
            </Link>
            .
          </p>
        </div>
      </div>
    </div>
  );
}

function QuickActions({ showCamps }: { showCamps: boolean }) {
  const actions: { href: string; label: string; description: string; icon: LucideIcon }[] = [
    {
      href: '/depot',
      label: 'Déposer un justif',
      description: "Une photo, un PDF — le trésorier rapproche après.",
      icon: Paperclip,
    },
    {
      href: '/remboursements/nouveau',
      label: 'Demander un remboursement',
      description: "Tu as avancé des frais ? Saisis ta demande et joins le justif.",
      icon: HandCoins,
    },
    {
      href: '/abandons/nouveau',
      label: 'Faire un don au groupe',
      description: 'Renoncer au remboursement → reçu fiscal CERFA pour défiscaliser.',
      icon: Gift,
    },
    ...(showCamps
      ? [
          {
            href: '/camps',
            label: 'Mes camps',
            description: "Suivi du budget et des dépenses du camp de ton unité.",
            icon: Tent,
          },
        ]
      : []),
  ];

  return (
    <div>
      <SectionHeader title="Que veux-tu faire ?" />
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {actions.map((a) => (
          <ActionCard key={a.href} {...a} />
        ))}
      </div>
      <Link
        href="/aide#rembs-vs-abandon"
        className="mt-3 inline-flex items-center gap-1.5 text-[12.5px] text-fg-muted hover:text-brand hover:underline underline-offset-2 transition-colors"
      >
        <CircleHelp size={13} strokeWidth={1.75} />
        Hésite entre remboursement et abandon ? Voir la comparaison.
      </Link>
    </div>
  );
}

function ActionCard({
  href,
  label,
  description,
  icon: Icon,
}: {
  href: string;
  label: string;
  description: string;
  icon: LucideIcon;
}) {
  return (
    <Link
      href={href}
      className="group flex flex-col gap-1.5 rounded-xl border border-border bg-bg-elevated p-4 transition-colors hover:border-brand-100 hover:bg-brand-50/40"
    >
      <div className="flex items-center justify-between">
        <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-brand-50 text-brand transition-colors group-hover:bg-brand group-hover:text-bg-elevated">
          <Icon size={16} strokeWidth={1.75} />
        </span>
        <ArrowRight
          size={14}
          strokeWidth={2}
          className="text-fg-subtle transition-colors group-hover:text-brand"
        />
      </div>
      <div className="text-[13.5px] font-medium text-fg leading-tight">{label}</div>
      <div className="text-[12px] text-fg-muted leading-relaxed">{description}</div>
    </Link>
  );
}

// Les 5 dernières demandes (dépôts, remboursements, dons) ; tout le reste
// est sur /demandes.
function MyDemandsSection({ demandes }: { demandes: DemandeItem[] }) {
  const hasAny = demandes.length > 0;
  return (
    <Section
      title="Mes demandes"
      subtitle={hasAny ? 'Les 5 dernières — clique pour voir le détail.' : undefined}
      action={
        hasAny ? (
          <Link
            href="/demandes"
            className="inline-flex items-center gap-1 text-[12.5px] font-medium text-brand hover:underline underline-offset-2"
          >
            Toutes mes demandes
            <ArrowRight size={12} strokeWidth={2} />
          </Link>
        ) : undefined
      }
      bodyClassName="px-0 pb-0"
    >
      {!hasAny ? (
        <div className="px-6 pb-6">
          <p className="text-[13px] text-fg-muted">
            Tu n&apos;as pas encore fait de demande. Utilise les raccourcis ci-dessus pour en
            saisir une.
          </p>
        </div>
      ) : (
        <DemandesList items={demandes.slice(0, 5)} />
      )}
    </Section>
  );
}


