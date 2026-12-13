// Contrôle de parité MCP ↔ app (ADR-038).
//
// Énumère les actions trésorier de l'app (server actions + routes API qui
// écrivent) et échoue si l'une n'a ni équivalent MCP ni exception listée
// dans `parity-map.ts` (source unique de la correspondance).
//
// Test rouge ? Tu as ajouté une action dans l'app : ajoute sa ligne dans
// `src/lib/mcp/parity-map.ts` — soit `{ mcp: '<tool>' }` (et crée le tool via
// la même logique métier), soit `{ exception: '<raison>' }` + ADR-038.

import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { registerAllTools } from '../register-all';
import { captureTools } from '../tools/__tests__/test-helpers';
import { PARITY } from '../parity-map';

const SRC = join(__dirname, '..', '..', '..');

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '__tests__') continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
}

const ALL_FILES = walk(SRC).filter((f) => /\.tsx?$/.test(f));

export function enumerateServerActions(): string[] {
  const names: string[] = [];
  for (const f of ALL_FILES) {
    const code = readFileSync(f, 'utf8');
    if (!/^['"]use server['"]/m.test(code)) continue;
    for (const m of code.matchAll(/^export\s+async\s+function\s+([A-Za-z0-9_]+)/gm)) names.push(m[1]);
  }
  return names;
}

export function enumerateWriteRoutes(): string[] {
  const apiDir = join(SRC, 'app', 'api');
  const keys: string[] = [];
  for (const f of walk(apiDir).filter((p) => p.endsWith(`${sep}route.ts`))) {
    const route = '/api/' + relative(apiDir, f).split(sep).slice(0, -1).join('/');
    // `/api/mcp` est le MCP lui-même, `/api/auth` l'authentification.
    if (route === '/api/mcp' || route.startsWith('/api/auth')) continue;
    const code = readFileSync(f, 'utf8');
    for (const m of code.matchAll(/^export\s+(?:async\s+function|const)\s+(POST|PUT|PATCH|DELETE)\b/gm)) {
      keys.push(`${m[1]} ${route}`);
    }
  }
  return keys;
}

const tools = Object.keys(captureTools(registerAllTools));
const actions = [...enumerateServerActions(), ...enumerateWriteRoutes()];

describe('parité MCP ↔ app (ADR-038)', () => {
  it("énumère bien des actions (le scan n'est pas vide)", () => {
    expect(enumerateServerActions().length).toBeGreaterThan(50);
    expect(enumerateWriteRoutes().length).toBeGreaterThan(30);
  });

  it('chaque action de l\'app a un tool MCP ou une exception listée', () => {
    const manquantes = actions.filter((a) => !(a in PARITY));
    expect(
      manquantes,
      `Action(s) sans équivalent MCP ni exception : ${manquantes.join(', ')}. ` +
        'Ajoute une ligne dans src/lib/mcp/parity-map.ts ({ mcp: "<tool>" } ou { exception: "<raison>" }) ' +
        'et mets à jour ADR-038 si c\'est une exception.',
    ).toEqual([]);
  });

  it('chaque tool cité dans la table existe dans le MCP', () => {
    const inconnus = Object.entries(PARITY)
      .filter(([, e]) => 'mcp' in e && !tools.includes(e.mcp))
      .map(([k, e]) => `${k} → ${(e as { mcp: string }).mcp}`);
    expect(inconnus, `Tool(s) MCP introuvable(s) : ${inconnus.join(', ')}`).toEqual([]);
  });

  it("chaque exception a une raison, et la table ne garde pas d'action disparue", () => {
    const vides = Object.entries(PARITY).filter(([, e]) => 'exception' in e && e.exception.trim().length < 10);
    expect(vides.map(([k]) => k)).toEqual([]);
    const perimees = Object.keys(PARITY).filter((k) => !actions.includes(k));
    expect(perimees, `Entrées sans action correspondante (à supprimer) : ${perimees.join(', ')}`).toEqual([]);
  });
});
