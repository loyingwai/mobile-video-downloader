// Asks jsDelivr to drop its cached copy of dist/bookmarklet-full.js, then checks every
// 30 seconds that jsDelivr serves the same bytes as the local file, purging again if not.
// Why: jsDelivr keeps a branch file for up to 12 hours, and right after a push it can still
// resolve the branch to the previous commit for a minute or two.
// Run after git push: npm run purge
import { readFile } from 'node:fs/promises';

const FILE = 'dist/bookmarklet-full.js';
const CDN = `https://cdn.jsdelivr.net/gh/loyingwai/mobile-video-downloader/${FILE}`;
const PURGE = `https://purge.jsdelivr.net/gh/loyingwai/mobile-video-downloader/${FILE}`;
const local = await readFile(new URL(`../${FILE}`, import.meta.url), 'utf8');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (let attempt = 1; attempt <= 10; attempt++) {
  if (attempt % 3 === 1) {
    const res = await fetch(PURGE);
    const body = await res.json().catch(() => ({}));
    console.log(`purge request: HTTP ${res.status}${body.status ? `, ${body.status}` : ''}`);
  }
  await sleep(30000);
  const served = await (await fetch(`${CDN}?t=${Date.now()}`)).text();
  if (served === local) {
    console.log(`jsDelivr serves the new ${FILE}: ${served.slice(0, 60)}`);
    process.exit(0);
  }
  console.log(`attempt ${attempt}: jsDelivr still serves ${served.slice(3, 45)}`);
}
console.error('jsDelivr did not serve the new file within 5 minutes. Run npm run purge again later.');
process.exit(1);
