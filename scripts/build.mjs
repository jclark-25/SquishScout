import { cp, mkdir, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { stockSnapshot } from './stock.mjs';

const refresh = process.argv.includes('--refresh');
const snapshot = await stockSnapshot({ refresh });

await mkdir('dist', { recursive: true });
await cp('public', 'dist', { recursive: true, filter: path => path !== 'public/app.js' });
await build({
  entryPoints: ['public/app.js'],
  outfile: 'dist/app.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'eof',
});
await writeFile('dist/catalog.json', JSON.stringify(snapshot));
await writeFile('dist/.nojekyll', '');

const total = snapshot.listings.length;
const message = snapshot.pageScan ? `${snapshot.pageScan.readable} of ${total} product pages read` : `${total} saved listing links`;
console.log(`Built dist with ${message}.`);
