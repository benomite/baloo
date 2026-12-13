import { describe, it, expect } from 'vitest';
import {
  forbiddenError,
  invalidArgError,
  invalidCombinationError,
  notFoundError,
  parseAmountArg,
  serviceError,
  toolError,
} from '../errors';

const text = (r: { content: Array<{ text: string }> }) => r.content[0].text;

describe('helper d’erreurs MCP (#131)', () => {
  it('toolError : isError + message + quoi faire', () => {
    const r = toolError('Ça a échoué.', 'Relance avec list_x.');
    expect(r.isError).toBe(true);
    expect(r.content[0].type).toBe('text');
    expect(text(r)).toBe('Ça a échoué. Relance avec list_x.');
  });

  it('notFoundError : nomme l’objet, l’id et le tool qui liste les ids valides', () => {
    const r = notFoundError('Note', 'N-1', 'list_notes');
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Note N-1 introuvable.');
    expect(text(r)).toContain('list_notes');
  });

  it('forbiddenError : dit qui peut le faire', () => {
    const r = forbiddenError('purger', 'aux trésoriers / RG');
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('Accès refusé : purger est réservé aux trésoriers / RG.');
  });

  it('invalidArgError : nomme l’argument, ce qui est attendu et la valeur reçue', () => {
    const r = invalidArgError('montant', 'un montant au format "42,50"', 'abc');
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('« montant »');
    expect(text(r)).toContain('attendu un montant au format "42,50"');
    expect(text(r)).toContain('"abc"');
  });

  it('invalidCombinationError : liste les arguments en jeu', () => {
    const r = invalidCombinationError(['a', 'b'], 'fournir exactement un des deux');
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('(a, b)');
    expect(text(r)).toContain('exactement un des deux');
  });

  it('serviceError : reprend le message de l’exception (Error ou autre) et ajoute un conseil', () => {
    expect(text(serviceError(new Error('boom'), 'Vérifie x.'))).toBe('boom Vérifie x.');
    const r = serviceError('texte brut');
    expect(r.isError).toBe(true);
    expect(text(r)).toContain('texte brut');
  });

  it('parseAmountArg : montant lisible → centimes ; illisible → erreur qui nomme l’argument', () => {
    const parse = (raw: string) => {
      if (!/^\d+(,\d+)?$/.test(raw)) throw new Error('bad');
      return Math.round(Number(raw.replace(',', '.')) * 100);
    };
    expect(parseAmountArg('montant', '42,50', parse)).toEqual({ cents: 4250 });
    const bad = parseAmountArg('montant_rendu', 'x', parse);
    expect('error' in bad && bad.error.isError).toBe(true);
    expect('error' in bad && text(bad.error)).toContain('« montant_rendu »');
  });
});
