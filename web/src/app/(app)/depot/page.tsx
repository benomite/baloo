import Link from 'next/link';
import { PageHeader } from '@/components/layout/page-header';
import { PendingButton } from '@/components/shared/pending-button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Field } from '@/components/shared/field';
import { Section } from '@/components/shared/section';
import { NativeSelect } from '@/components/ui/native-select';
import { Alert } from '@/components/ui/alert';
import { getCurrentContext } from '@/lib/context';
import { requireCanSubmit } from '@/lib/auth/access';
import { isAdminRole } from '@/components/layout/nav-config';
import { listUnites, listCategories, listCartes, getTopCategoryIds, listSelectableActivites } from '@/lib/queries/reference';
import { createDepot } from '@/lib/actions/depots';
import { CategoryPicker } from '@/components/shared/category-picker';
import { JustifMultiCapture } from '@/components/shared/justif-multi-capture';
import { keepSelectable, isUnmapped } from '@/lib/selectable';

interface SearchParams {
  error?: string;
  success?: string;
  activite?: string;
  unite?: string;
}

// Dépôt d'un justificatif. Le membre ne saisit que ce qu'il sait : les
// pièces, un titre, le montant, la date et à quoi ça a servi. L'imputation
// (catégorie Comptaweb, carte, activité, unité) est le travail du trésorier :
// ces champs ne s'affichent qu'aux admins. L'unité / l'activité connues par
// le contexte (lien depuis un camp, chef d'une seule unité) partent en champs
// cachés, sans rien demander.
export default async function DepotPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await getCurrentContext();
  requireCanSubmit(ctx.role);
  const params = await searchParams;
  const refs = isAdminRole(ctx.role) ? await loadAccountingRefs() : null;
  const today = new Date().toISOString().split('T')[0];
  // Pré-sélection : l'unité de l'URL, sinon l'unique unité du chef (s'il n'en
  // a qu'une), sinon rien (choix libre / plusieurs unités).
  const defaultUnite = params.unite ?? (ctx.scopeUniteIds.length === 1 ? ctx.scopeUniteIds[0] : '');
  const defaultActivite = params.activite ?? '';

  return (
    <div className="max-w-3xl mx-auto">
      <PageHeader
        title="Déposer un justificatif"
        subtitle="Le justif d'une dépense déjà payée par le groupe (carte, virement…). Le trésorier le rapproche ensuite avec l'écriture. Ici, rien ne t'est reversé."
      />

      <Alert variant="info" className="mb-6">
        Tu as <b>avancé de l&apos;argent de ta poche</b> et tu veux être remboursé ?
        {' '}<Link href="/remboursements/nouveau" className="font-medium underline underline-offset-2">Fais plutôt une demande de remboursement</Link>.
      </Alert>

      <p className="mb-6 text-[13px] text-fg-muted">
        Tes dépôts déjà envoyés sont dans{' '}
        <Link href="/demandes" className="font-medium text-brand underline underline-offset-2">Mes demandes</Link>
        , pour les consulter ou les corriger.
      </p>

      {params.error && <Alert variant="error" className="mb-6">{params.error}</Alert>}
      {params.success && (
        <Alert variant="success" className="mb-6">
          Justificatif déposé (réf. <b>{params.success}</b>). Tu peux en déposer un autre ci-dessous.
        </Alert>
      )}

      <form action={createDepot} className="space-y-6">
        <Section title="Le justificatif" subtitle="Photo, PDF ou scan. Tu peux joindre plusieurs pièces (ticket + facture, recto/verso…).">
          <Field label="Fichiers" htmlFor="file" required hint="une ou plusieurs pièces">
            <JustifMultiCapture name="file" required />
          </Field>
          <Field label="Titre" htmlFor="titre" required hint="ce qui aidera le trésorier à le retrouver">
            <Input
              id="titre"
              name="titre"
              required
              placeholder="Ex. Tickets métro week-end éclais"
            />
          </Field>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <Field label="Montant TTC" htmlFor="amount" hint="optionnel">
              <Input
                id="amount"
                name="amount"
                placeholder="42,50"
                inputMode="decimal"
                className="tabular-nums"
              />
            </Field>
            <Field label="Date de la dépense" htmlFor="date_estimee" hint="optionnel">
              <Input
                id="date_estimee"
                name="date_estimee"
                type="date"
                defaultValue={today}
              />
            </Field>
          </div>
          <Field label="À quoi ça a servi ?" htmlFor="description" hint="optionnel">
            <Textarea
              id="description"
              name="description"
              rows={2}
              placeholder="Ex. Trajet aller du week-end, courses du goûter…"
            />
          </Field>
        </Section>

        {refs ? (
          <AccountingFields refs={refs} defaultUnite={defaultUnite} defaultActivite={defaultActivite} />
        ) : (
          <>
            {defaultUnite && <input type="hidden" name="unite_id" value={defaultUnite} />}
            {defaultActivite && <input type="hidden" name="activite_id" value={defaultActivite} />}
          </>
        )}

        <div className="flex justify-end pt-2">
          <PendingButton size="lg" pendingLabel="Dépôt en cours…">
            Déposer le justificatif
          </PendingButton>
        </div>
      </form>
    </div>
  );
}

async function loadAccountingRefs() {
  const [unitesAll, categoriesAll, cartesAll, topCategoryIds, activites] = await Promise.all([
    listUnites(),
    listCategories(),
    listCartes(),
    getTopCategoryIds(5),
    listSelectableActivites(),
  ]);
  // Pas de valeur courante (création), on filtre simplement les non-mappés.
  return {
    unites: keepSelectable(unitesAll, null),
    categories: keepSelectable(categoriesAll, null),
    cartes: keepSelectable(cartesAll, null),
    topCategoryIds,
    activites,
  };
}

// Imputation comptable : réservée au trésorier / RG.
function AccountingFields({
  refs: { unites, categories, cartes, topCategoryIds, activites },
  defaultUnite,
  defaultActivite,
}: {
  refs: Awaited<ReturnType<typeof loadAccountingRefs>>;
  defaultUnite: string;
  defaultActivite: string;
}) {
  return (
    <Section
      title="Informations comptables"
      subtitle="Tout est optionnel — aide à pré-rapprocher l'écriture."
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Field label="Catégorie" htmlFor="category_id">
          <CategoryPicker
            id="category_id"
            name="category_id"
            categories={categories.map((c) => ({
              id: c.id,
              name: c.name,
              unmapped: isUnmapped(c),
              type: c.type,
            }))}
            topIds={topCategoryIds}
          />
        </Field>
        <Field label="Unité" htmlFor="unite_id">
          <NativeSelect id="unite_id" name="unite_id" defaultValue={defaultUnite}>
            <option value="">— Aucune —</option>
            {unites.map((u) => (
              <option key={u.id} value={u.id}>
                {u.code} — {u.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
      </div>
      <Field label="Activité / camp" htmlFor="activite_id" hint="optionnel — ex. le camp">
        <NativeSelect id="activite_id" name="activite_id" defaultValue={defaultActivite}>
          <option value="">— Aucune —</option>
          {activites.map((a) => (
            <option key={a.id} value={a.id}>{a.name}</option>
          ))}
        </NativeSelect>
      </Field>
      <Field label="Carte utilisée" htmlFor="carte_id" hint="si paiement par CB ou procurement">
        <NativeSelect id="carte_id" name="carte_id">
          <option value="">— Aucune / Espèces / Virement —</option>
          {cartes.map((c) => (
            <option key={c.id} value={c.id}>
              {c.type === 'cb' ? 'CB' : 'Procurement'} · {c.porteur}
            </option>
          ))}
        </NativeSelect>
      </Field>
    </Section>
  );
}
