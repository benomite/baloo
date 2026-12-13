// #134 — Un tool dont le handler appelle Comptaweb le dit dans sa description.
//
// Analyse statique : on repère les modules qui atteignent Comptaweb (import
// direct de `@/lib/comptaweb`, ou import d'un module de services qui l'atteint),
// puis les tools dont le code utilise un identifiant importé d'un tel module.
// Chacun doit nommer Comptaweb (`Comptaweb`, `CW`) dans sa description.
//
// Test rouge ? Soit tu as ajouté un appel Comptaweb à un tool : dis-le dans sa
// description (appel live ou non, ce que ça écrit). Soit ton tool n'appelle en
// fait pas Comptaweb : ajoute-le à NE_FAIT_PAS_D_APPEL_CW avec la raison.

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { registerAllTools } from '../register-all';
import { captureTools } from '../tools/__tests__/test-helpers';

const SRC = join(__dirname, '..', '..', '..');
const TOOLS_DIR = join(__dirname, '..', 'tools');

// Tools qui importent un module « qui atteint Comptaweb » sans appeler
// Comptaweb dans aucun de leurs chemins (base locale seule). Nom → raison.
const NE_FAIT_PAS_D_APPEL_CW: Record<string, string> = {};

function resolveModule(spec: string, fromDir: string): string | null {
  const base = spec.startsWith('@/') ? join(SRC, spec.slice(2)) : spec.startsWith('.') ? join(fromDir, spec) : null;
  if (!base) return null;
  for (const c of [`${base}.ts`, `${base}.tsx`, join(base, 'index.ts')]) {
    if (existsSync(c) && statSync(c).isFile()) return c;
  }
  return null;
}

function importsOf(file: string): { spec: string; names: string[]; path: string | null }[] {
  const code = readFileSync(file, 'utf8');
  const out: { spec: string; names: string[]; path: string | null }[] = [];
  for (const m of code.matchAll(/import\s+(type\s+)?([^;]*?)\s+from\s+'([^']+)'/g)) {
    if (m[1]) continue;
    const names = [...m[2].matchAll(/([A-Za-z0-9_$]+)(?:\s+as\s+([A-Za-z0-9_$]+))?/g)]
      .map((x) => x[2] ?? x[1])
      .filter((n) => n !== 'type');
    out.push({ spec: m[3], names, path: resolveModule(m[3], join(file, '..')) });
  }
  return out;
}

const reachCache = new Map<string, boolean>();
function reachesComptaweb(file: string, seen = new Set<string>()): boolean {
  if (reachCache.has(file)) return reachCache.get(file)!;
  if (seen.has(file)) return false;
  seen.add(file);
  let r = false;
  for (const imp of importsOf(file)) {
    if (isComptawebSpec(imp.spec)) { r = true; break; }
    if (imp.path && /\/lib\/services\//.test(imp.path) && reachesComptaweb(imp.path, seen)) { r = true; break; }
  }
  reachCache.set(file, r);
  return r;
}

function isComptawebSpec(spec: string): boolean {
  return /^(@\/lib|(\.\.?\/)+)(.*\/)?comptaweb(\/.*)?$/.test(spec) && !spec.includes('services/caisse-comptaweb') ;
}

function toolBlocks(file: string): { name: string; body: string }[] {
  const code = readFileSync(file, 'utf8');
  const parts = code.split(/\n\s*server\.(?:tool|registerTool)\(/).slice(1);
  return parts.map((p) => ({ name: /^\s*'([a-z_0-9]+)'/.exec(p)?.[1] ?? '?', body: p }));
}

function toolsCallingComptaweb(): Record<string, string[]> {
  const res: Record<string, string[]> = {};
  for (const f of readdirSync(TOOLS_DIR).filter((n) => n.endsWith('.ts'))) {
    const file = join(TOOLS_DIR, f);
    const cwNames = new Set<string>();
    for (const i of importsOf(file)) {
      if (isComptawebSpec(i.spec) || (i.path && /\/lib\/services\//.test(i.path) && reachesComptaweb(i.path))) {
        i.names.forEach((n) => cwNames.add(n));
      }
    }
    for (const b of toolBlocks(file)) {      const used = [...cwNames].filter((n) => new RegExp(`\\b${n}\\b`).test(b.body));
      if (used.length) res[b.name] = used;
    }
  }
  return res;
}

// --- Emails : un tool dont le chemin passe par les notifications le dit ---

// Services qui envoient des emails (via demande-notifications ou email/*).
const SERVICES_QUI_ENVOIENT =
  /\/lib\/services\/(depots|abandon-transition|remboursement-demande|remboursement-transition|inbox-auto|demande-notifications)\.ts$/;

function toolsReachingEmail(): Record<string, string[]> {
  const res: Record<string, string[]> = {};
  for (const f of readdirSync(TOOLS_DIR).filter((n) => n.endsWith('.ts'))) {
    const file = join(TOOLS_DIR, f);
    const names = new Set<string>();
    for (const i of importsOf(file)) {
      if (/(^|\/)email(\/.*)?$/.test(i.spec) || (i.path && SERVICES_QUI_ENVOIENT.test(i.path))) {
        i.names.forEach((n) => names.add(n));
      }
    }
    for (const b of toolBlocks(file)) {
      const used = [...names].filter((n) => new RegExp(`\\b${n}\\b`).test(b.body));
      if (used.length) res[b.name] = used;
    }
  }
  return res;
}

// Tools qui importent un service capable d'envoyer un email, mais dont le
// chemin n'en envoie aucun. Nom → raison.
const NE_PREVIENT_PERSONNE: Record<string, string> = {
  convert_remboursement_to_depot: 'convertRemboursementToDepot ne notifie personne (aucun email de refus)',
  inbox_unlink: 'detachDepotFromEcriture ne notifie personne',
  share_depot_to_ecriture: 'shareDepotToEcriture ne notifie personne',
  update_depot: 'updateDepot ne notifie personne',
  que_faire: 'importe seulement ensureDepotsSchema (création de table)',
};

describe('descriptions MCP — emails', () => {
  const tools = captureTools((s, c) => registerAllTools(s, c));
  const emetteurs = toolsReachingEmail();

  it("l'analyse trouve bien les tools qui envoient des emails (garde-fou)", () => {
    expect(Object.keys(emetteurs)).toEqual(
      expect.arrayContaining(['reject_depot', 'inbox_link', 'inbox_auto_match', 'attach_depot_to_remboursement']),
    );
  });

  it('tout tool dont le chemin envoie un email le dit, et aucun ne prétend « aucun email » ou « uniquement »', () => {
    const manquants = Object.keys(emetteurs)
      .filter((n) => !(n in NE_PREVIENT_PERSONNE))
      .filter((n) => !tools[n] || !/e-?mail/i.test(tools[n].description) || /aucun e-?mail|Baloo uniquement/i.test(tools[n].description))
      .map((n) => `${n} (utilise ${emetteurs[n].join(', ')})`);
    expect(manquants).toEqual([]);
  });

  it('les tools qui notifient pas leur déposeur ne prétendent pas le contraire', () => {
    for (const n of Object.keys(NE_PREVIENT_PERSONNE)) {
      if (tools[n]) expect(tools[n].description, n).not.toMatch(/envoie (un|des) e-?mails?/i);
    }
  });
});

describe('descriptions MCP — appels Comptaweb', () => {
  const tools = captureTools((s, c) => registerAllTools(s, c));
  const appelants = toolsCallingComptaweb();

  it("l'analyse trouve bien les tools qui appellent Comptaweb (garde-fou)", () => {
    expect(Object.keys(appelants)).toEqual(
      expect.arrayContaining(['sync_run', 'push_brouillon_comptaweb', 'resync_ecriture']),
    );
  });

  it('tout tool dont le handler appelle Comptaweb le nomme dans sa description', () => {
    const manquants = Object.keys(appelants)
      .filter((n) => !(n in NE_FAIT_PAS_D_APPEL_CW))
      .filter((n) => !tools[n] || !/comptaweb|\bCW\b/i.test(tools[n].description))
      .map((n) => `${n} (utilise ${appelants[n].join(', ')})`);
    expect(manquants).toEqual([]);
  });

  it('tout tool qui prend limit + offset décrit sa réponse paginée et la fraîcheur des données', () => {
    const sansEnveloppe = Object.values(tools)
      .filter((t) => 'limit' in t.schema && 'offset' in t.schema)
      .filter((t) => !/has_more/.test(t.description) || !/source: '(baloo|comptaweb_copy|comptaweb_live)'/.test(t.description))
      .map((t) => t.name);
    // que_faire pagine à sa façon ({ total, compteurs, items, suite }), décrite dans sa description.
    expect(sansEnveloppe).toEqual(['que_faire']);
    expect(tools.que_faire.description).toMatch(/suite/);
  });

  it("tout tool qui écrit ou appelle Comptaweb en direct ne prétend pas être une lecture locale", () => {
    // list_mouvements_caisse relit la caisse dans Comptaweb à chaque appel (#134).
    expect(tools.list_mouvements_caisse.description).toMatch(/Comptaweb en direct/);
    expect(tools.list_mouvements_caisse.description).not.toMatch(/aucun appel Comptaweb/);
  });
});
