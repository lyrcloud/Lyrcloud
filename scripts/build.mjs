import { createHash } from 'node:crypto';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { renderPage } from '../site/layout.mjs';
import { pages } from '../site/pages.mjs';
import { CHALLENGE_URL, LYR_RESOLVER } from '../src/config.js';

// Routes ending in "/" become <route>/index.html so CloudFront and the dev server serve clean URLs.
export const outputPath = (route) => join('dist', route.endsWith('/') ? `${route}index.html` : route);

// Assets are published under /assets/<content hash>/ so every change gets a URL no browser has
// cached. Relative imports between modules keep working because the whole folder moves together.
async function hashDirectory(dir) {
  const hash = createHash('sha256');
  const entries = (await readdir(dir, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const file of entries) {
    hash.update(file);
    hash.update(await readFile(file));
  }
  return hash.digest('hex').slice(0, 12);
}

const assetBase = `/assets/${await hashDirectory('src')}/`;

await rm('dist', { recursive: true, force: true });
await mkdir('dist', { recursive: true });
await cp('src', join('dist', assetBase), { recursive: true });
// public/ holds root-level files (favicons, logo, manifest) that need stable URLs.
await cp('public', 'dist', { recursive: true });
// The Lyrcloud Realtime browser client, as a classic script (no CORS needed): <script src="/realtime.js">.
const realtimeClient = (await readFile('cli/lib/realtime-client.mjs', 'utf8'))
  .replace(/^export default LyrRealtime;\s*$/m, '')
  .replace(/^export class /m, 'class ');
await writeFile(join('dist', 'realtime.js'), `/* Lyrcloud Realtime client: https://www.lyrcloud.com/developers/#realtime */\n(() => {\n${realtimeClient}\nglobalThis.LyrRealtime = LyrRealtime;\n})();\n`);
// The iOS/macOS DNS profile points at this account's resolver.
// The Lyrcloud Challenge widget, as a classic script: <script src="/challenge.js" async defer>.
const challengeWidget = (await readFile('src/challenge-widget.js', 'utf8')).replace("'__CHALLENGE_URL__'", JSON.stringify(CHALLENGE_URL));
await writeFile(join('dist', 'challenge.js'), `/* Lyrcloud Challenge: https://www.lyrcloud.com/developers/#challenge */\n(() => {\n${challengeWidget}\n})();\n`);

const profile = join('dist', 'lyr.mobileconfig');
await writeFile(profile, (await readFile(profile, 'utf8')).replace('__LYR_RESOLVER__', LYR_RESOLVER));

for (const page of pages) {
  const file = outputPath(page.route);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, renderPage(page).replaceAll('"/src/', `"${assetBase}`));
}

console.log(`Built ${pages.length} pages into dist/ (assets at ${assetBase})`);
