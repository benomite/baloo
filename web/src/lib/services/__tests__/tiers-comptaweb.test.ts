// #189 — Catégorie tiers proposée d'après le libellé bancaire brut, et tiers
// retenu pour l'envoi : choix du brouillon > proposition > défaut historique.

import { describe, it, expect } from 'vitest';
import { proposerTiers, tiersAEnvoyer, tiersPourInput } from '../tiers-comptaweb';

describe('proposerTiers — d’après le libellé bancaire', () => {
  it.each([
    'PAIEMENT C. PROC 12/10 SCOUTIK PARIS FR FRANCE',
    'CB LA BOUTIQUE DU SCOUTISME 03/11',
  ])('achat à la boutique « %s » → Boutique (scoutik)', (libelle) => {
    expect(proposerTiers(libelle)).toEqual({ tiers_categ: 'Boutique (scoutik)', raison: expect.stringMatching(/boutique/i) });
  });

  it.each([
    'PRLV SEPA/SCOUTS ET GUIDES DE F ECH/021026 ID EMETTEUR/FR12ZZZ',
    'PRLV COTISATIONS SGDF',
  ])('prélèvement national « %s » → Echelon National', (libelle) => {
    expect(proposerTiers(libelle)).toEqual({ tiers_categ: 'Echelon National', raison: expect.stringMatching(/prélèvement/i) });
  });

  it.each([
    'VIR FAMILLE MARTIN COTISATION',
    'PRLV SEPA EDF',
    'VIR SCOUTS ET GUIDES DE FRANCE REMBOURSEMENT',
    '',
  ])('libellé inconnu « %s » → aucune proposition', (libelle) => {
    expect(proposerTiers(libelle)).toBeNull();
  });

  it('sans libellé bancaire (saisie manuelle) → aucune proposition', () => {
    expect(proposerTiers(null)).toBeNull();
    expect(proposerTiers(undefined)).toBeNull();
  });
});

describe('tiersAEnvoyer — choix > proposition > défaut', () => {
  it('le choix du brouillon l’emporte sur la proposition', () => {
    expect(
      tiersAEnvoyer({ tiers_categ: ' Mon territoire ', tiers_structure: '', libelle_origine: 'PRLV SEPA/SCOUTS ET GUIDES DE F' }),
    ).toEqual({ tiers_categ: 'Mon territoire', tiers_structure: null, source: 'choisi' });
  });

  it('garde la structure tiers choisie', () => {
    expect(tiersAEnvoyer({ tiers_categ: 'Autre territoire', tiers_structure: 'Territoire Rhône' })).toMatchObject({
      tiers_categ: 'Autre territoire',
      tiers_structure: 'Territoire Rhône',
      source: 'choisi',
    });
  });

  it('sans choix : la proposition d’après le libellé', () => {
    expect(tiersAEnvoyer({ tiers_categ: null, libelle_origine: 'PAIEMENT C. PROC SCOUTIK' })).toMatchObject({
      tiers_categ: 'Boutique (scoutik)',
      source: 'propose',
    });
  });

  it('ni choix ni proposition : le défaut historique (id 10, sans libellé envoyé)', () => {
    const t = tiersAEnvoyer({ libelle_origine: 'VIR FAMILLE MARTIN' });
    expect(t).toEqual({ tiers_categ: null, tiers_structure: null, source: 'defaut' });
    expect(tiersPourInput(t)).toEqual({ tiersCategId: '10', tiersStructureId: '' });
  });

  it('un tiers retenu part par libellé, à résoudre dans le formulaire Comptaweb', () => {
    expect(tiersPourInput(tiersAEnvoyer({ tiers_categ: 'Autre territoire', tiers_structure: 'Territoire Rhône' }))).toEqual({
      tiersCategId: '10',
      tiersStructureId: '',
      tiersCategLabel: 'Autre territoire',
      tiersStructureLabel: 'Territoire Rhône',
    });
  });
});
