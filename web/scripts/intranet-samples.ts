// Échantillons de l'Intranet SGDF pour écrire les parseurs (#112).
//
//   pnpm intranet:echantillons
//
// À lancer À LA MAIN, avec TES identifiants SGDF (jamais en CI). Lit les pages
// de la liste blanche, enregistre leur HTML et la liste des contrôles du
// formulaire dans web/data/intranet-samples/ (hors git), noms et montants
// anonymisés. Les exports (CSV / Excel) se déclenchent avec un contrôle connu :
//
//   pnpm intranet:echantillons <page> <contrôle d'export>
//
// (#170) La page « règlement de famille » est capturée comme les autres, en
// lecture : aucune écriture ici. Lecture seule : passe par le client gardé (liste blanche + postbacks
// filtre / recherche / export uniquement). Rien n'est écrit en base.
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ensureComptawebEnv } from '../src/lib/comptaweb/env-loader';
import { withIntranet } from '../src/lib/intranet/client';
import { ALLOWED_PAGES, type IntranetPageKey } from '../src/lib/intranet/guard';
import { createAnonymiser } from '../src/lib/intranet/anonymise';

async function main() {
  ensureComptawebEnv();
  const [onlyPage, exportControl] = process.argv.slice(2);
  const outDir = resolve(__dirname, '..', 'data', 'intranet-samples');
  mkdirSync(outDir, { recursive: true });
  const anon = createAnonymiser();

  const pages = (onlyPage ? [onlyPage] : Object.keys(ALLOWED_PAGES).filter((k) => k !== 'accueil')) as IntranetPageKey[];
  await withIntranet(async (client) => {
    for (const key of pages) {
      const page = await client.getPage(ALLOWED_PAGES[key]);
      writeFileSync(resolve(outDir, `${key}.html`), anon.html(page.html));
      writeFileSync(
        resolve(outDir, `${key}.champs.json`),
        JSON.stringify(Object.keys(page.form?.fields ?? {}), null, 2),
      );
      console.log(`✓ ${key}.html`);
      if (onlyPage && exportControl) {
        const file = await client.download(page, { eventTarget: exportControl });
        const ext = /csv|text/i.test(file.contentType) ? 'csv' : 'xlsx';
        const text = new TextDecoder().decode(file.bytes);
        if (ext === 'csv') writeFileSync(resolve(outDir, `${key}.export.csv`), anon.csv(text));
        else console.log('  export binaire (Excel) non enregistré : à anonymiser à la main.');
        console.log(`✓ ${key}.export (${file.contentType})`);
      }
    }
  });
  console.log(`Échantillons dans ${outDir} — relis-les avant de les copier en fixtures.`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
