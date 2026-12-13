// @vitest-environment jsdom
// Ticket #77 : déclarer un abandon ne demande ni de télécharger le formulaire
// SGDF, ni d'imprimer, ni de scanner une feuille — Baloo la génère et le
// donateur la signe en cochant l'attestation.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { AbandonForm } from './abandon-form';

afterEach(cleanup);

function renderForm() {
  return render(
    <AbandonForm
      action={async () => {}}
      unites={[]}
      today="2026-12-13"
      defaultIdentity={{ prenom: 'Jean', nom: 'Test', email: 'jean@ex.org' }}
      showSgdfInfo
    />,
  );
}

describe('<AbandonForm>', () => {
  it('ne propose ni formulaire xlsx à télécharger ni feuille à déposer', () => {
    const { container } = renderForm();
    expect(container.querySelector('a[href$=".xlsx"]')).toBeNull();
    expect(container.querySelector('[name="feuille"]')).toBeNull();
    expect(container.textContent).not.toMatch(/formulaire à compléter|dépose-le|signe-le/i);
    // Les seuls fichiers demandés sont les justificatifs : aucun tableur.
    const accepts = [...container.querySelectorAll<HTMLInputElement>('input[type="file"]')].map(
      (i) => i.accept,
    );
    expect(accepts.length).toBeGreaterThan(0);
    expect(accepts.join(' ')).not.toMatch(/spreadsheet|excel|xlsx/);
  });

  it('fait signer par une attestation sur l’honneur obligatoire', () => {
    const { container } = renderForm();
    const box = container.querySelector<HTMLInputElement>('input[type="checkbox"][name="attestation"]');
    expect(box).not.toBeNull();
    expect(box!.required).toBe(true);
    expect(container.textContent).toMatch(/renoncer au remboursement/);
  });
});
