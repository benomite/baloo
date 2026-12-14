import { describe, it, expect, vi, beforeEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createClient } from '@libsql/client';
import { wrapClient } from '../db';
import { ensureDeclarationsIntranetSchema } from '../db/business-schema';

const m = vi.hoisted(() => ({ db: null as unknown }));
vi.mock('../db', async (orig) => ({ ...(await orig<typeof import('../db')>()), getDb: () => m.db }));

import { declarerPaiement, lireResultatReglement, type Declaration } from './declarations-intranet';
import { parseAspNetForm } from '../intranet/aspnet-form';

const html = readFileSync(join(__dirname, '../intranet/__tests__/fixtures/reglement-famille.html'), 'utf8');

const proposition: Declaration = {
  source: 'ligne_bancaire',
  source_id: 'l1',
  statut: 'proposed',
  famille: 'FAMILLE A',
  montant_centimes: 15000,
  mode: 'virement',
  date: '2026-10-08',
  raison: '',
  corrigee: false,
};
const entree = (confirmer: boolean) => ({ groupId: 'g', source: 'ligne_bancaire', sourceId: 'l1', confirmer });

function faux(reponse: string) {
  const envois: unknown[] = [];
  const client = {
    getPage: async () => ({ page: 'reglementFamille' as const, html, form: parseAspNetForm(html) }),
    submitWrite: async (_p: unknown, input: unknown, confirm: boolean) => {
      envois.push({ input, confirm });
      return { page: 'reglementFamille' as const, html: reponse, form: null };
    },
  };
  return {
    envois,
    deps: {
      trouverProposition: async () => proposition,
      avec: <T>(fn: (c: typeof client) => Promise<T>) => fn(client),
    } as Parameters<typeof declarerPaiement>[1],
  };
}

const SUCCES = '<html><body><span id="ctl00_lblSucces">Règlement enregistré</span></body></html>';
const statut = async () =>
  (await (m.db as ReturnType<typeof wrapClient>)
    .prepare("SELECT statut FROM declarations_intranet WHERE source_id = 'l1'")
    .get<{ statut: string }>())?.statut;

describe('declarerPaiement', () => {
  beforeEach(async () => {
    const db = wrapClient(createClient({ url: 'file::memory:' }));
    await ensureDeclarationsIntranetSchema(db);
    m.db = db;
  });

  it('sans confirmation : dry run seulement, rien envoyé ni enregistré', async () => {
    const { envois, deps } = faux(SUCCES);
    const r = await declarerPaiement(entree(false), deps);
    expect(r.declaree).toBe(false);
    expect(r.dry_run.lisible).toContain('Montant : 150,00 €');
    expect(r.dry_run.lisible).toContain('Famille : FAMILLE A');
    expect(envois).toHaveLength(0);
    expect(await statut()).toBeUndefined();
  });

  it('avec confirmation : envoie, marque declared', async () => {
    const { envois, deps } = faux(SUCCES);
    const r = await declarerPaiement(entree(true), deps);
    expect(r.declaree).toBe(true);
    expect(envois).toHaveLength(1);
    expect((envois[0] as { confirm: boolean }).confirm).toBe(true);
    expect(await statut()).toBe('declared');
  });

  it('une seconde déclaration est refusée, sans nouvel envoi', async () => {
    const a = faux(SUCCES);
    await declarerPaiement(entree(true), a.deps);
    const b = faux(SUCCES);
    await expect(declarerPaiement(entree(true), b.deps)).rejects.toThrow(/Déjà déclarée/);
    expect(b.envois).toHaveLength(0);
  });

  it("un refus de l'Intranet (message d'erreur) ne change rien", async () => {
    const { deps } = faux('<html><body><span id="ctl00_lblErreur">Montant incohérent</span></body></html>');
    await expect(declarerPaiement(entree(true), deps)).rejects.toThrow(/Montant incohérent/);
    expect(await statut()).toBeUndefined();
  });

  it('une réponse inattendue ne change rien', async () => {
    const { deps } = faux('<html><body>?</body></html>');
    await expect(declarerPaiement(entree(true), deps)).rejects.toThrow(/inattendue/);
    expect(await statut()).toBeUndefined();
  });

  it('une session expirée ne change rien', async () => {
    const { deps } = faux(SUCCES);
    deps.avec = async () => {
      throw new Error('Session Intranet expirée');
    };
    await expect(declarerPaiement(entree(true), deps)).rejects.toThrow(/expirée/);
    expect(await statut()).toBeUndefined();
  });

  it('famille inconnue : refus avant tout envoi', async () => {
    const f = faux(SUCCES);
    f.deps.trouverProposition = async () => ({ ...proposition, famille: null });
    await expect(declarerPaiement(entree(true), f.deps)).rejects.toThrow(/Famille manquante/);
    expect(f.envois).toHaveLength(0);
  });
});

describe('lireResultatReglement', () => {
  it('succès, erreur, inattendu', () => {
    expect(lireResultatReglement(SUCCES)).toEqual({ ok: true });
    expect(lireResultatReglement('<div class="alert-danger">Non</div>')).toMatchObject({ ok: false });
    expect(lireResultatReglement('<p>rien</p>')).toMatchObject({ ok: false });
  });
});
