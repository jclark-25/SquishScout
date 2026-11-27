import { createHash } from 'node:crypto';
import { cp, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import { stockSnapshot } from './stock.mjs';

const refresh = process.argv.includes('--refresh');
const snapshot = await stockSnapshot({ refresh });

await rm('dist', { recursive: true, force: true });
await cp('public', 'dist', { recursive: true, filter: path => path !== 'public/app.js' && path !== 'public/index.html' });
const compiled = await build({
  entryPoints: ['public/app.js'],
  outfile: 'dist/app.js',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
  legalComments: 'eof',
  write: false,
});
const [app] = compiled.outputFiles;
const revision = createHash('sha256').update(app.contents).digest('hex').slice(0, 12);
const script = `app-${revision}.js`;
await writeFile(`dist/${script}`, app.contents);
await writeFile('dist/app.js', app.contents);
const html = await readFile('public/index.html', 'utf8');
await writeFile('dist/index.html', html.replace('src="./app.js"', `src="./${script}"`));
await writeFile('dist/catalog.json', JSON.stringify({ ...snapshot, githubRepository: process.env.GITHUB_REPOSITORY }));
await writeFile('dist/.nojekyll', '');

const total = snapshot.listings.length;
const message = snapshot.pageScan ? `${snapshot.pageScan.readable} of ${total} product pages read` : `${total} saved listing links`;
console.log(`Built dist with ${message}.`);
