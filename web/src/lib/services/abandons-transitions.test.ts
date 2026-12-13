import { describe, it, expect } from 'vitest';
import { canEditAbandon, isAllowedAbandonTransition, type AbandonStatus } from './abandons';

describe('isAllowedAbandonTransition', () => {
  // a_traiter peut aller vers valide ou refuse
  it('a_traiter → valide est autorisé', () => {
    expect(isAllowedAbandonTransition('a_traiter', 'valide')).toBe(true);
  });
  it('a_traiter → refuse est autorisé', () => {
    expect(isAllowedAbandonTransition('a_traiter', 'refuse')).toBe(true);
  });
  it('a_traiter → envoye_national est interdit (faut valider d abord)', () => {
    expect(isAllowedAbandonTransition('a_traiter', 'envoye_national')).toBe(false);
  });

  // valide peut aller vers envoye_national ou refuse
  it('valide → envoye_national est autorisé', () => {
    expect(isAllowedAbandonTransition('valide', 'envoye_national')).toBe(true);
  });
  it('valide → refuse reste autorisé (cas d annulation tardive)', () => {
    expect(isAllowedAbandonTransition('valide', 'refuse')).toBe(true);
  });
  it('valide → a_traiter est interdit (pas de retour arrière)', () => {
    expect(isAllowedAbandonTransition('valide', 'a_traiter')).toBe(false);
  });

  // envoye_national est terminal côté workflow (le CERFA est un flag séparé)
  it('envoye_national est terminal', () => {
    const transitions: AbandonStatus[] = ['a_traiter', 'valide', 'refuse'];
    for (const target of transitions) {
      expect(isAllowedAbandonTransition('envoye_national', target)).toBe(false);
    }
  });

  // refuse ne peut que rouvrir (#145)
  it('refuse → a_traiter est autorisé (réouverture)', () => {
    expect(isAllowedAbandonTransition('refuse', 'a_traiter')).toBe(true);
  });
  it('refuse ne mène ni à valide ni à envoye_national', () => {
    const transitions: AbandonStatus[] = ['valide', 'envoye_national'];
    for (const target of transitions) {
      expect(isAllowedAbandonTransition('refuse', target)).toBe(false);
    }
  });

  // self-transitions interdites
  it('un status ne peut pas aller vers lui-même', () => {
    const all: AbandonStatus[] = ['a_traiter', 'valide', 'envoye_national', 'refuse'];
    for (const s of all) {
      expect(isAllowedAbandonTransition(s, s)).toBe(false);
    }
  });
});

describe('canEditAbandon', () => {
  it('le demandeur modifie sa demande à traiter', () => {
    expect(canEditAbandon('a_traiter', { isAdmin: false, isOwner: true })).toBe(true);
  });
  it('un admin modifie une demande à traiter', () => {
    expect(canEditAbandon('a_traiter', { isAdmin: true, isOwner: false })).toBe(true);
  });
  it('un tiers ne modifie pas', () => {
    expect(canEditAbandon('a_traiter', { isAdmin: false, isOwner: false })).toBe(false);
  });
  it('le demandeur modifie sa demande refusée (#145)', () => {
    expect(canEditAbandon('refuse', { isAdmin: false, isOwner: true })).toBe(true);
  });
  it('un tiers ne modifie pas une demande refusée', () => {
    expect(canEditAbandon('refuse', { isAdmin: false, isOwner: false })).toBe(false);
  });
  it('plus rien de modifiable une fois validée, même admin', () => {
    const figes: AbandonStatus[] = ['valide', 'envoye_national'];
    for (const s of figes) {
      expect(canEditAbandon(s, { isAdmin: true, isOwner: true })).toBe(false);
    }
  });
});
