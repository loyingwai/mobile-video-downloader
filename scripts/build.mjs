// Builds the bookmarklet:
//   dist/bookmarklet.js   the minified code (for tests and debugging)
//   dist/bookmarklet.txt  the "javascript:" URL that goes into a Chrome bookmark
//   dist/install.html     the install page with a copy button
import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const dist = path.join(root, 'dist');
await mkdir(dist, { recursive: true });

const result = await build({
  entryPoints: [path.join(root, 'src/bookmarklet/main.js')],
  bundle: true,
  minify: true,
  format: 'iife',
  target: ['chrome100'],
  charset: 'ascii', // escape Chinese text as \uXXXX so the URL stays plain ASCII
  legalComments: 'none',
  write: false,
});

let code = result.outputFiles[0].text.trim().replace('__VERSION__', pkg.version);
const banner = `/* mobile-video-downloader v${pkg.version} | includes mux.js (Apache-2.0) */`;
code = `${banner}\n${code}`;
await writeFile(path.join(dist, 'bookmarklet.js'), code);

// In a javascript: URL the browser decodes %XX sequences first, so "%" must be escaped.
// "#" would start a URL fragment, and line breaks are not allowed in URLs.
const url =
  'javascript:' +
  code
    .replace(/\/\*[^]*?\*\/\n/, '')
    .replace(/%/g, '%25')
    .replace(/#/g, '%23')
    .replace(/\r?\n/g, '%0A');
await writeFile(path.join(dist, 'bookmarklet.txt'), url);

const template = await readFile(path.join(root, 'src/install.html'), 'utf8');
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const html = template
  .replaceAll('__VERSION__', pkg.version)
  .replace('__BOOKMARKLET_HREF__', escapeHtml(url))
  .replace('__BOOKMARKLET_TEXT__', escapeHtml(url))
  .replace('__SIZE_KB__', (url.length / 1024).toFixed(0));
await writeFile(path.join(dist, 'install.html'), html);

console.log(`bookmarklet: ${(url.length / 1024).toFixed(1)} KB`);
