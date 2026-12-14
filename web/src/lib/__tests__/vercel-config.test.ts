import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';

// Les previews des branches de la cuisine saturent le Function Storage Vercel (#177).
// Si ce test rougit : remettre `"cook/*": false` et `"epic/*": false` dans
// web/vercel.json sous git.deploymentEnabled, et ne jamais y désactiver `main`.
describe('web/vercel.json', () => {
  const config = JSON.parse(
    readFileSync(path.resolve(__dirname, '../../../vercel.json'), 'utf8'),
  );
  const enabled = config.git?.deploymentEnabled ?? {};

  it('ne déploie pas les branches cook/* et epic/*', () => {
    expect(enabled['cook/*']).toBe(false);
    expect(enabled['epic/*']).toBe(false);
  });

  it('laisse main déployer la production', () => {
    expect(enabled.main).not.toBe(false);
    expect(enabled['*']).not.toBe(false);
  });
});
