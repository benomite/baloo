import Link from 'next/link';
import { Gift, HandCoins, Paperclip, type LucideIcon } from 'lucide-react';
import { Amount } from '@/components/shared/amount';
import {
  AbandonStatusBadge,
  RemboursementStatusBadge,
} from '@/components/shared/status-badge';
import { DepotStatutBadge } from '@/components/depots/depot-statut-badge';
import type { DemandeItem, DemandeKind } from '@/lib/mes-demandes';
import { cn } from '@/lib/utils';

const KIND: Record<DemandeKind, { label: string; icon: LucideIcon; className: string }> = {
  depot: {
    label: 'Justificatif',
    icon: Paperclip,
    className: 'bg-bg-sunken text-fg-muted',
  },
  rembs: {
    label: 'Remboursement',
    icon: HandCoins,
    className: 'bg-brand-50 text-brand',
  },
  abandon: {
    label: 'Don au groupe',
    icon: Gift,
    className: 'bg-amber-50 text-amber-700 dark:bg-amber-950/30 dark:text-amber-200',
  },
};

function StatusBadge({ item }: { item: DemandeItem }) {
  if (item.kind === 'depot') return <DepotStatutBadge statut={item.status} />;
  if (item.kind === 'rembs') return <RemboursementStatusBadge status={item.status} />;
  return <AbandonStatusBadge status={item.status} />;
}

// Liste des demandes (dépôts, remboursements, dons) avec leur statut.
// `showDemandeur` : affiche qui a fait la demande (demandes de l'unité).
export function DemandesList({
  items,
  showDemandeur = false,
}: {
  items: DemandeItem[];
  showDemandeur?: boolean;
}) {
  return (
    <ul className="divide-y divide-border-soft">
      {items.map((d) => {
        const kind = KIND[d.kind];
        const Icon = kind.icon;
        return (
          <li key={`${d.kind}-${d.id}`} data-kind={d.kind}>
            <Link
              href={d.href}
              className="flex items-start gap-3 px-6 py-3 hover:bg-brand-50/40 transition-colors"
            >
              <span
                className={cn(
                  'flex h-7 w-7 shrink-0 items-center justify-center rounded-lg mt-0.5',
                  kind.className,
                )}
                title={kind.label}
              >
                <Icon size={14} strokeWidth={1.75} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="text-[13.5px] font-medium text-fg truncate">{d.title}</div>
                <div className="text-[12px] text-fg-muted">
                  <span>{kind.label}</span>
                  {showDemandeur && d.demandeur && (
                    <>
                      <span className="mx-1.5 text-fg-subtle">·</span>
                      <span className="font-medium text-fg">{d.demandeur}</span>
                    </>
                  )}
                  <span className="mx-1.5 text-fg-subtle">·</span>
                  <span className="tabular-nums">{d.date}</span>
                </div>
                <p className="mt-1 text-[12px] text-fg-muted leading-snug">
                  {d.description.text}
                  {d.description.actionRequired && (
                    <span className="ml-1.5 font-medium text-destructive">
                      {d.description.actionRequired}
                    </span>
                  )}
                </p>
              </div>
              <div className="text-right shrink-0">
                {d.amountCents !== null && (
                  <div className="font-medium tabular-nums text-fg">
                    <Amount cents={d.amountCents} />
                  </div>
                )}
                <div className="mt-0.5">
                  <StatusBadge item={d} />
                </div>
              </div>
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
