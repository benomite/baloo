'use client';

import { FileText, Info } from 'lucide-react';
import { ATTESTATION_RENONCIATION } from '@/lib/abandon-attestation';
import { Alert } from '@/components/ui/alert';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Field } from '@/components/shared/field';
import { Section } from '@/components/shared/section';
import { NativeSelect } from '@/components/ui/native-select';
import { FileMultiUploader } from '@/components/ui/file-multi-uploader';
import { PendingButton } from '@/components/shared/pending-button';

interface UniteOption {
  id: string;
  code: string;
  name: string;
}

interface Identity {
  prenom: string;
  nom: string;
  email: string;
}

interface Props {
  action: (formData: FormData) => Promise<void>;
  unites: UniteOption[];
  today: string;
  // Identité du donateur : préremplie avec l'utilisateur connecté
  // mais toujours modifiable (utile pour saisie pour autrui).
  defaultIdentity: Identity;
  // Périmètre unité du user : vide = global (select complet) ; 1 = imposée
  // (select caché) ; N = choix restreint à ses unités (select obligatoire).
  scopeUniteIds?: string[];
  // Suggestions de nature (historique du user).
  natureSuggestions?: string[];
  // Afficher l'info-box SGDF de téléchargement du formulaire.
  showSgdfInfo?: boolean;
  submitLabel?: string;
  // Édition : valeurs de la demande existante et nombre de pièces déjà
  // attachées (les nouveaux fichiers s'ajoutent, rien n'est remplacé).
  initial?: {
    nature: string;
    montant: string;
    date_depense: string;
    unite_id: string | null;
    notes: string | null;
  };
  existingJustifsCount?: number;
  pendingLabel?: string;
}

export function AbandonForm({
  action,
  unites,
  today,
  defaultIdentity,
  scopeUniteIds = [],
  natureSuggestions = [],
  showSgdfInfo = false,
  submitLabel = 'Enregistrer le don',
  initial,
  existingJustifsCount = 0,
  pendingLabel = 'Création…',
}: Props) {
  return (
    <form action={action} className="space-y-6">
      {showSgdfInfo && (
        <Alert variant="info" icon={Info} className="mb-6">
          <div className="space-y-2">
            <p className="text-[12.5px] leading-relaxed">
              Rien à télécharger ni à scanner : Baloo génère la feuille d&apos;abandon depuis ta
              saisie, et tu la signes électroniquement en cochant l&apos;attestation en bas de page.
              Le trésorier la signe à son tour en la validant.
            </p>
            <a
              href="/docs/fiche_abandon.pdf"
              target="_blank"
              rel="noopener"
              className="inline-flex items-center gap-1.5 text-[13px] font-medium text-brand hover:underline underline-offset-2"
            >
              <FileText size={13} strokeWidth={2} />
              Notice explicative SGDF
            </a>
          </div>
        </Alert>
      )}

      <Section
        title="Donateur"
        subtitle="Prérempli avec ton compte — modifiable si tu saisis pour quelqu'un d'autre."
      >
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Prénom" htmlFor="prenom" required>
            <Input id="prenom" name="prenom" defaultValue={defaultIdentity.prenom} required />
          </Field>
          <Field label="Nom" htmlFor="nom" required>
            <Input id="nom" name="nom" defaultValue={defaultIdentity.nom} required />
          </Field>
        </div>
        <Field label="Email" htmlFor="email" hint="optionnel — utile pour notifier le CERFA">
          <Input
            id="email"
            name="email"
            type="email"
            defaultValue={defaultIdentity.email}
            placeholder="prenom.nom@..."
          />
        </Field>
      </Section>

      <Section title="La dépense" subtitle="Quoi, combien, quand.">
        <Field label="Nature de la dépense" htmlFor="nature" required>
          <Input
            id="nature"
            name="nature"
            required
            defaultValue={initial?.nature}
            placeholder="Ex. Frais km camp bleu — août 2025"
            list={natureSuggestions.length > 0 ? 'nature-suggestions' : undefined}
          />
          {natureSuggestions.length > 0 && (
            <datalist id="nature-suggestions">
              {natureSuggestions.map((n) => (
                <option key={n} value={n} />
              ))}
            </datalist>
          )}
        </Field>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          <Field label="Montant TTC" htmlFor="montant" required hint="format 42,50">
            <Input
              id="montant"
              name="montant"
              required
              defaultValue={initial?.montant}
              placeholder="42,50"
              inputMode="decimal"
              className="tabular-nums"
            />
          </Field>
          <Field
            label="Date de la dépense"
            htmlFor="date_depense"
            required
            hint="détermine l'année fiscale"
          >
            <Input
              id="date_depense"
              name="date_depense"
              type="date"
              required
              defaultValue={initial?.date_depense ?? today}
            />
          </Field>
        </div>
        {(() => {
          // 1 unité → imposée côté serveur, pas de select. Sinon on affiche
          // un select : complet (global) ou restreint aux unités du chef (N>1,
          // choix obligatoire).
          if (scopeUniteIds.length === 1) return null;
          const allowed = scopeUniteIds.length === 0 ? unites : unites.filter((u) => scopeUniteIds.includes(u.id));
          if (allowed.length === 0) return null;
          const requireChoice = scopeUniteIds.length > 1;
          return (
            <Field label="Unité concernée" htmlFor="unite_id" hint={requireChoice ? undefined : 'optionnel'}>
              <NativeSelect
                id="unite_id"
                name="unite_id"
                defaultValue={initial?.unite_id ?? ''}
                required={requireChoice}
              >
                <option value="" disabled={requireChoice}>
                  {requireChoice ? '— Choisir une unité —' : '— Aucune / groupe —'}
                </option>
                {allowed.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.code} — {u.name}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          );
        })()}
      </Section>

      <Section title="Justificatifs" subtitle="Tickets, factures, copie carte grise, etc. — optionnels.">
        {existingJustifsCount > 0 && (
          <p className="text-[12.5px] text-fg-muted">
            {existingJustifsCount === 1
              ? 'Un justificatif est déjà attaché'
              : `${existingJustifsCount} justificatifs sont déjà attachés`}{' '}
            — les nouveaux fichiers s&apos;ajoutent.
          </p>
        )}
        <FileMultiUploader
          name="justifs"
          accept="image/*,application/pdf"
          helpText="Tu peux glisser-déposer plusieurs fichiers."
        />
      </Section>

      <Section title="Notes" subtitle="Pour mémoire — optionnel.">
        <Textarea
          id="notes"
          name="notes"
          rows={2}
          defaultValue={initial?.notes ?? undefined}
          placeholder="Ex. importé d'Airtable, signé RG le 26/01/2026..."
        />
      </Section>

      <div className="rounded-lg border border-border bg-bg-sunken/60 px-4 py-3">
        <label className="flex items-start gap-2.5 cursor-pointer">
          <input
            type="checkbox"
            name="attestation"
            required
            className="mt-0.5 h-4 w-4 rounded border-border-strong text-brand focus-visible:ring-2 focus-visible:ring-brand/30"
          />
          <span className="text-[13px] text-fg-muted leading-relaxed">
            {ATTESTATION_RENONCIATION} Cocher cette case vaut signature électronique de la
            feuille d&apos;abandon.
          </span>
        </label>
      </div>

      <div className="flex justify-end pt-2">
        <PendingButton size="lg" pendingLabel={pendingLabel}>
          {submitLabel}
        </PendingButton>
      </div>
    </form>
  );
}
