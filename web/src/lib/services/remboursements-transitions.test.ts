import { describe, it, expect } from 'vitest';
import {
  isAllowedRembsTransition,
  REMBOURSEMENTS_TRANSITIONS,
} from './remboursements-transitions';

describe('isAllowedRembsTransition', () => {
  describe('chemin nominal a_traiter → valide_tresorier → valide_rg → virement_effectue → termine', () => {
    it('a_traiter → valide_tresorier par tresorier : OK', () => {
      expect(isAllowedRembsTransition('a_traiter', 'valide_tresorier', 'tresorier'))
        .toEqual({ ok: true });
    });
    it('a_traiter → valide_tresorier par RG : refusé (rôle interdit)', () => {
      const r = isAllowedRembsTransition('a_traiter', 'valide_tresorier', 'RG');
      expect(r).toEqual({ ok: false, reason: 'wrong_role' });
    });
    it('valide_tresorier → valide_rg par RG : OK', () => {
      expect(isAllowedRembsTransition('valide_tresorier', 'valide_rg', 'RG'))
        .toEqual({ ok: true });
    });
    it('valide_tresorier → valide_rg par tresorier : refusé (RG only)', () => {
      const r = isAllowedRembsTransition('valide_tresorier', 'valide_rg', 'tresorier');
      expect(r).toEqual({ ok: false, reason: 'wrong_role' });
    });
    it('valide_rg → virement_effectue par tresorier ou RG : OK', () => {
      expect(isAllowedRembsTransition('valide_rg', 'virement_effectue', 'tresorier'))
        .toEqual({ ok: true });
      expect(isAllowedRembsTransition('valide_rg', 'virement_effectue', 'RG'))
        .toEqual({ ok: true });
    });
    it('valide_tresorier → virement_effectue (saut validation RG) par tresorier ou RG : OK', () => {
      expect(isAllowedRembsTransition('valide_tresorier', 'virement_effectue', 'tresorier'))
        .toEqual({ ok: true });
      expect(isAllowedRembsTransition('valide_tresorier', 'virement_effectue', 'RG'))
        .toEqual({ ok: true });
    });
    it('virement_effectue → termine par tresorier ou RG : OK', () => {
      expect(isAllowedRembsTransition('virement_effectue', 'termine', 'tresorier'))
        .toEqual({ ok: true });
    });
  });

  describe('saut d étape interdit (anti-fraude / anti-bug UI)', () => {
    it('a_traiter → valide_rg : refusé (faut passer par valide_tresorier)', () => {
      const r = isAllowedRembsTransition('a_traiter', 'valide_rg', 'RG');
      expect(r).toEqual({ ok: false, reason: 'wrong_source' });
    });
    it('a_traiter → virement_effectue : refusé', () => {
      const r = isAllowedRembsTransition('a_traiter', 'virement_effectue', 'tresorier');
      expect(r).toEqual({ ok: false, reason: 'wrong_source' });
    });
    it('valide_tresorier → termine : refusé (manque virement)', () => {
      const r = isAllowedRembsTransition('valide_tresorier', 'termine', 'tresorier');
      expect(r).toEqual({ ok: false, reason: 'wrong_source' });
    });
  });

  describe('refus limité à avant validation RG (A1)', () => {
    const allowedFrom = ['a_traiter', 'valide_tresorier'];
    for (const from of allowedFrom) {
      it(`${from} → refuse par tresorier : OK`, () => {
        expect(isAllowedRembsTransition(from, 'refuse', 'tresorier'))
          .toEqual({ ok: true });
      });
    }
    const forbiddenFrom = ['valide_rg', 'virement_effectue', 'termine', 'refuse'];
    for (const from of forbiddenFrom) {
      it(`${from} → refuse : refusé (wrong_source)`, () => {
        const r = isAllowedRembsTransition(from, 'refuse', 'tresorier');
        expect(r).toEqual({ ok: false, reason: 'wrong_source' });
      });
    }
  });

  describe('refuse — resserré avant validation RG (A1)', () => {
    it('autorise le refus depuis a_traiter (trésorier ou RG)', () => {
      expect(isAllowedRembsTransition('a_traiter', 'refuse', 'tresorier')).toEqual({ ok: true });
      expect(isAllowedRembsTransition('a_traiter', 'refuse', 'RG')).toEqual({ ok: true });
    });
    it('autorise le refus depuis valide_tresorier', () => {
      expect(isAllowedRembsTransition('valide_tresorier', 'refuse', 'RG')).toEqual({ ok: true });
    });
    it('INTERDIT le refus depuis valide_rg', () => {
      expect(isAllowedRembsTransition('valide_rg', 'refuse', 'tresorier'))
        .toEqual({ ok: false, reason: 'wrong_source' });
    });
    it('INTERDIT le refus depuis virement_effectue', () => {
      expect(isAllowedRembsTransition('virement_effectue', 'refuse', 'tresorier'))
        .toEqual({ ok: false, reason: 'wrong_source' });
    });
  });

  describe('rôles non autorisés', () => {
    it('chef ne peut rien valider', () => {
      expect(isAllowedRembsTransition('a_traiter', 'valide_tresorier', 'chef'))
        .toEqual({ ok: false, reason: 'wrong_role' });
      expect(isAllowedRembsTransition('valide_tresorier', 'valide_rg', 'chef'))
        .toEqual({ ok: false, reason: 'wrong_role' });
    });
    it('equipier ne peut rien valider', () => {
      expect(isAllowedRembsTransition('a_traiter', 'valide_tresorier', 'equipier'))
        .toEqual({ ok: false, reason: 'wrong_role' });
    });
    it('parent ne peut rien valider', () => {
      expect(isAllowedRembsTransition('a_traiter', 'valide_tresorier', 'parent'))
        .toEqual({ ok: false, reason: 'wrong_role' });
    });
  });

  describe('garde-fous', () => {
    it('status cible inconnu : unknown_status', () => {
      const r = isAllowedRembsTransition('a_traiter', 'foo_bar', 'tresorier');
      expect(r).toEqual({ ok: false, reason: 'unknown_status' });
    });
    it('a_traiter n est cible que depuis refuse (#144)', () => {
      expect(REMBOURSEMENTS_TRANSITIONS['a_traiter'].from).toEqual(['refuse']);
    });
  });

  describe('resoumission après refus (#144) : refuse → a_traiter', () => {
    for (const role of ['demandeur', 'tresorier', 'RG']) {
      it(`refuse → a_traiter par ${role} : OK`, () => {
        expect(isAllowedRembsTransition('refuse', 'a_traiter', role)).toEqual({ ok: true });
      });
    }
    it('un autre rôle (chef) ne peut pas resoumettre', () => {
      expect(isAllowedRembsTransition('refuse', 'a_traiter', 'chef'))
        .toEqual({ ok: false, reason: 'wrong_role' });
    });
    for (const from of ['a_traiter', 'valide_tresorier', 'valide_rg', 'virement_effectue', 'termine']) {
      it(`${from} → a_traiter : refusé (seul refuse rouvre)`, () => {
        expect(isAllowedRembsTransition(from, 'a_traiter', 'tresorier'))
          .toEqual({ ok: false, reason: 'wrong_source' });
      });
    }
    it('le demandeur ne gagne aucune autre transition', () => {
      expect(isAllowedRembsTransition('a_traiter', 'valide_tresorier', 'demandeur'))
        .toEqual({ ok: false, reason: 'wrong_role' });
      expect(isAllowedRembsTransition('a_traiter', 'refuse', 'demandeur'))
        .toEqual({ ok: false, reason: 'wrong_role' });
    });
  });
});
