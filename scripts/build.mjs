// Builds two versions of the bookmarklet:
//   lite (default, about 30 KB): loads mux.js from jsDelivr only when converting TS → MP4.
//   full (about 96 KB): mux.js is inside the bookmarklet, so it needs no other site.
// Output in dist/:
//   bookmarklet.js / bookmarklet.txt            lite: minified code / "javascript:" URL
//   bookmarklet-full.js / bookmarklet-full.txt  full: minified code / "javascript:" URL
//   install.html                                the install page (shows both versions)
import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const dist = path.join(root, 'dist');
await mkdir(dist, { recursive: true });

async function buildVersion(muxLoader, name) {
  const result = await build({
    entryPoints: [path.join(root, 'src/bookmarklet/main.js')],
    bundle: true,
    minify: true,
    format: 'iife',
    target: ['chrome100'],
    charset: 'ascii', // escape Chinese text as \uXXXX so the URL stays plain ASCII
    legalComments: 'none',
    alias: { 'mux-loader': path.join(root, 'src/bookmarklet', muxLoader) },
    write: false,
  });
  const code = result.outputFiles[0].text.trim().replace('__VERSION__', pkg.version);
  const banner =
    muxLoader === 'mux-bundled.js'
      ? `/* mobile-video-downloader v${pkg.version} (full) | includes mux.js (Apache-2.0) */`
      : `/* mobile-video-downloader v${pkg.version} (lite) | loads mux.js (Apache-2.0) from jsDelivr */`;
  await writeFile(path.join(dist, `${name}.js`), `${banner}\n${code}`);

  // In a javascript: URL the browser decodes %XX sequences first, so "%" must be escaped.
  // "#" would start a URL fragment, and line breaks are not allowed in URLs.
  const url = 'javascript:' + code.replace(/%/g, '%25').replace(/#/g, '%23').replace(/\r?\n/g, '%0A');
  await writeFile(path.join(dist, `${name}.txt`), url);
  console.log(`${name}: ${(url.length / 1024).toFixed(1)} KB`);
  return url;
}

const lite = await buildVersion('mux-cdn.js', 'bookmarklet');
const full = await buildVersion('mux-bundled.js', 'bookmarklet-full');

// Loader (about 450 characters): short enough to paste into a bookmark on Android.
// It loads dist/bookmarklet-full.js from jsDelivr, from the default branch of the public
// GitHub repo, so the bookmark never needs to change when the downloader is updated.
// ⚠️ After every push, purge the jsDelivr copy (npm run purge), because jsDelivr keeps a
// branch file for up to 12 hours. The ?t= value changes every minute, so the phone's
// browser cache (7 days) never serves an old copy either.
export const LOADER_SRC = 'https://cdn.jsdelivr.net/gh/loyingwai/mobile-video-downloader/dist/bookmarklet-full.js';
const failMsg = 'vdl: 載入不到下載器（網站禁止或網絡問題）'.replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
const loader =
  'javascript:(function(){if(window.__svdPanel)return __svdPanel.show();' +
  "function f(){alert('" + failMsg + "')}" +
  "try{var s=document.createElement('script');s.src='" + LOADER_SRC + "?t='+Math.floor(Date.now()/6e4);s.onerror=f;" +
  'document.documentElement.appendChild(s)}catch(e){f()}})()';
console.log(`loader: ${loader.length} characters`);
await writeFile(path.join(dist, 'loader.txt'), loader);

const template = await readFile(path.join(root, 'src/install.html'), 'utf8');
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const kb = (s) => (s.length / 1024).toFixed(0);
const html = template
  .replaceAll('__VERSION__', pkg.version)
  .replaceAll('__LOADER_HREF__', escapeHtml(loader))
  .replaceAll('__LOADER_TEXT__', escapeHtml(loader))
  .replaceAll('__LOADER_LEN__', String(loader.length))
  .replaceAll('__LITE_HREF__', escapeHtml(lite))
  .replaceAll('__LITE_TEXT__', escapeHtml(lite))
  .replaceAll('__LITE_KB__', kb(lite))
  .replaceAll('__FULL_HREF__', escapeHtml(full))
  .replaceAll('__FULL_TEXT__', escapeHtml(full))
  .replaceAll('__FULL_KB__', kb(full));
await writeFile(path.join(dist, 'install.html'), html);
