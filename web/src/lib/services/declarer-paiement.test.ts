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
  part: 0,
  statut: 'proposed',
  famille: 'FAMILLE A',
  montant_centimes: 15000,
  mode: 'virement',
  date: '2026-10-08',
  raison: '',
  corrigee: false,
};
const entree = (confirmer: boolean, jeton?: string) => ({ groupId: 'g', source: 'ligne_bancaire', sourceId: 'l1', confirmer, jeton });
/** Dry run d'abord, comme un appelant honnête : renvoie le jeton. */
const jetonDe = async (deps: Parameters<typeof declarerPaiement>[1]) => (await declarerPaiement(entree(false), deps)).jeton;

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
    const r = await declarerPaiement(entree(true, await jetonDe(deps)), deps);
    expect(r.declaree).toBe(true);
    expect(envois).toHaveLength(1);
    expect((envois[0] as { confirm: boolean }).confirm).toBe(true);
    expect(await statut()).toBe('declared');
  });

  it('confirmer sans jeton : refus, rien envoyé', async () => {
    const { envois, deps } = faux(SUCCES);
    await expect(declarerPaiement(entree(true), deps)).rejects.toThrow(/Jeton de confirmation manquant/);
    expect(envois).toHaveLength(0);
    expect(await statut()).toBeUndefined();
  });

  it('jeton inventé ou proposition changée depuis le dry run : refus, rien envoyé', async () => {
    const a = faux(SUCCES);
    const jeton = await jetonDe(a.deps);
    await expect(declarerPaiement(entree(true, 'nimporte-quoi'), a.deps)).rejects.toThrow(/a changé/);
    // le montant change entre le dry run et la confirmation
    const b = faux(SUCCES);
    b.deps.trouverProposition = async () => ({ ...proposition, montant_centimes: 99900 });
    await expect(declarerPaiement(entree(true, jeton), b.deps)).rejects.toThrow(/a changé/);
    // la famille change
    const c = faux(SUCCES);
    c.deps.trouverProposition = async () => ({ ...proposition, famille: 'FAMILLE B' });
    await expect(declarerPaiement(entree(true, jeton), c.deps)).rejects.toThrow(/a changé/);
    expect(a.envois.length + b.envois.length + c.envois.length).toBe(0);
    expect(await statut()).toBeUndefined();
  });

  it('le jeton d’une partie ne vaut pas pour une autre partie de la même remise', async () => {
    const a = faux(SUCCES);
    const jeton = await jetonDe(a.deps);
    await expect(declarerPaiement({ ...entree(true, jeton), part: 1 }, a.deps)).rejects.toThrow(/a changé/);
    expect(a.envois).toHaveLength(0);
  });

  it('une seconde déclaration est refusée, sans nouvel envoi', async () => {
    const a = faux(SUCCES);
    const b = faux(SUCCES);
    // deux appelants prennent leur jeton avant que l'un des deux ne déclare
    const jetonA = await jetonDe(a.deps);
    const jetonB = await jetonDe(b.deps);
    await declarerPaiement(entree(true, jetonA), a.deps);
    await expect(declarerPaiement(entree(true, jetonB), b.deps)).rejects.toThrow(/Déjà déclarée/);
    expect(b.envois).toHaveLength(0);
    // et un dry run après coup refuse aussi
    await expect(jetonDe(faux(SUCCES).deps)).rejects.toThrow(/Déjà déclarée/);
  });

  it("un refus de l'Intranet (message d'erreur) ne change rien", async () => {
    const { deps } = faux('<html><body><span id="ctl00_lblErreur">Montant incohérent</span></body></html>');
    await expect(declarerPaiement(entree(true, await jetonDe(deps)), deps)).rejects.toThrow(/Montant incohérent/);
    expect(await statut()).toBeUndefined();
  });

  it('une réponse inattendue ne change rien', async () => {
    const { deps } = faux('<html><body>?</body></html>');
    await expect(declarerPaiement(entree(true, await jetonDe(deps)), deps)).rejects.toThrow(/inattendue/);
    expect(await statut()).toBeUndefined();
  });

  it('une session expirée ne change rien', async () => {
    const { deps } = faux(SUCCES);
    const jeton = await jetonDe(deps);
    deps.avec = async () => {
      throw new Error('Session Intranet expirée');
    };
    await expect(declarerPaiement(entree(true, jeton), deps)).rejects.toThrow(/expirée/);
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
