// End-to-end test: runs the built bookmarklet in Chromium that emulates an Android phone.
// The test page (port 8601) and the streams (port 8602) are on different origins,
// like a real site that loads video from a CDN.
import http from 'node:http';
import { readFile, mkdir, rm, stat } from 'node:fs/promises';
import { openSync, readSync, fstatSync, closeSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let playwright;
try {
  playwright = require('playwright');
} catch {
  playwright = require('/opt/node22/lib/node_modules/playwright');
}
const { chromium, devices } = playwright;

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const fixtures = path.join(here, 'fixtures');
const outDir = path.join(root, '.e2e-out');
const PAGE = 'http://127.0.0.1:8601';
const CDN = 'http://127.0.0.1:8602';

try {
  await stat(path.join(fixtures, 'clip.mkv'));
} catch {
  execFileSync(path.join(here, 'make-fixtures.sh'), { stdio: 'inherit' });
}
await rm(outDir, { recursive: true, force: true });
await mkdir(outDir, { recursive: true });

const TYPES = { '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t', '.m4s': 'video/iso.segment', '.mp4': 'video/mp4', '.mkv': 'video/x-matroska', '.key': 'application/octet-stream' };
let liveStart = null;

const cdn = http.createServer(async (req, res) => {
  const url = new URL(req.url, CDN);
  const origin = req.headers.origin;
  if (origin === PAGE) {
    res.setHeader('Access-Control-Allow-Origin', PAGE);
    res.setHeader('Access-Control-Allow-Credentials', 'true');
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Content-Type');
  }
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Headers', 'Range');
    res.writeHead(204).end();
    return;
  }
  // Like many real CDNs, the encrypted stream only answers requests from the site's pages.
  if (url.pathname.startsWith('/aes/') && !(req.headers.referer || '').startsWith(PAGE + '/')) {
    res.writeHead(403).end('referer required');
    return;
  }
  if (url.pathname === '/live/index.m3u8') {
    // A live stream: the window moves forward by one 2-second segment every 2 seconds.
    liveStart ??= Date.now();
    const first = Math.floor((Date.now() - liveStart) / 2000);
    let body = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:2\n#EXT-X-MEDIA-SEQUENCE:${first}\n`;
    for (let i = first; i < first + 3; i++) body += `#EXTINF:2.0,\n/live/seg${i}.ts\n`;
    res.writeHead(200, { 'Content-Type': TYPES['.m3u8'] }).end(body);
    return;
  }
  let file = url.pathname;
  const live = file.match(/^\/live\/seg(\d+)\.ts$/);
  if (live) file = `/live/src${String(Number(live[1])).padStart(3, '0')}.ts`;
  // A playlist URL without ".m3u8": only the Content-Type says what it is.
  if (file === '/master/stream-no-extension') file = '/master/v1.m3u8';
  // An MKV video whose URL has no extension: only the Content-Type says it is MKV.
  const mkvNoExt = file === '/media/stream-video';
  if (mkvNoExt) file = '/clip.mkv';
  try {
    const data = await readFile(path.join(fixtures, path.normalize(file)));
    const ext = mkvNoExt ? '.mkv' : path.extname(file);
    res.writeHead(200, { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Content-Length': data.length });
    res.end(data);
  } catch {
    res.writeHead(404).end();
  }
});

const PAGE_HTML = `<!DOCTYPE html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>測試影片：Test/Clip</title></head>
<body><h1>Test page</h1><video src="${CDN}/clip.mp4" muted></video>
<video src="${CDN}/media/stream-video" preload="none" muted></video>
<script>
// Simulates a video player that loads playlists from the CDN.
const urls = ['master/master.m3u8','aes/index.m3u8','fmp4/index.m3u8','sepaudio/master.m3u8','disc/index.m3u8','disc2/index.m3u8','drm/index.m3u8','live/index.m3u8','clip.mkv'];
// Like a site whose router cancels every link click on the page.
// The panel's download links must still work.
document.addEventListener('click', (e) => { if (e.target.closest && e.target.closest('a')) { e.preventDefault(); window.blockedClicks = (window.blockedClicks || 0) + 1; } }, true);
// Like a site that uses RequireJS: mux.js must still load as window.muxjs.
window.define = function () {}; window.define.amd = {};
window.ready = Promise.all(urls.map(u => fetch('${CDN}/' + u).then(r => r.text())));
window.loadLater = () => fetch('${CDN}/master/stream-no-extension').then(r => r.text());
</script></body></html>`;
// Pages with a Content Security Policy, like sites that forbid scripts from other sites.
const cspPage = (head) => `<!DOCTYPE html><html><head><meta charset="utf-8"><title>CSP test</title></head><body><h1>CSP</h1>${head}</body></html>`;
const PLAYER_JS = `window.ready = fetch('${CDN}/master/master.m3u8').then((r) => r.text());`;
const CSP_PAGES = {
  // Allows only scripts that carry the nonce, and no inline styles.
  '/csp-nonce': ["script-src 'nonce-t3st' 'strict-dynamic'; style-src 'self'", `<script nonce="t3st">${PLAYER_JS}</script>`],
  // Requires Trusted Types for script URLs.
  '/csp-tt': ["require-trusted-types-for 'script'", `<script>${PLAYER_JS}</script>`],
  // Allows only scripts from the site itself: the loader cannot get around this.
  '/csp-host': ["script-src 'self'; style-src 'self'", '<script src="/player.js"></script>'],
};
const page = http.createServer((req, res) => {
  if (req.url === '/player.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(PLAYER_JS);
  const csp = CSP_PAGES[req.url];
  if (csp) return res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp[0] }).end(cspPage(csp[1]));
  res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(PAGE_HTML);
});

await new Promise((r) => cdn.listen(8602, '127.0.0.1', r));
await new Promise((r) => page.listen(8601, '127.0.0.1', r));

// BUILD=lite (default) tests dist/bookmarklet.txt, BUILD=full tests dist/bookmarklet-full.txt,
// BUILD=loader tests dist/loader.txt (which loads dist/bookmarklet-full.js from jsDelivr).
const BUILDS = { lite: 'dist/bookmarklet.txt', full: 'dist/bookmarklet-full.txt', loader: 'dist/loader.txt' };
const BUILD = BUILDS[process.env.BUILD] ? process.env.BUILD : 'lite';
console.log(`Testing the ${BUILD} build\n`);
const bookmarklet = await readFile(path.join(root, BUILDS[BUILD]), 'utf8');
// Chromium needs a UTF-8 locale for Chinese file names. Android always has one.
const browser = await chromium.launch({ env: { ...process.env, LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' } });
const context = await browser.newContext({ ...devices['Pixel 7'], acceptDownloads: true });
// Chromium on Linux has no share sheet. This stand-in accepts video files the way
// Android Chrome does and records what the panel shares.
await context.addInitScript(() => {
  const ok = /\.(mp4|m4v|webm|mpeg|m4a|mp3)$/i;
  navigator.canShare = (data) => !!(data && data.files && data.files.every((f) => ok.test(f.name)));
  navigator.share = async (data) => {
    window.sharedFiles = data.files.map((f) => ({ name: f.name, size: f.size, type: f.type }));
  };
});
// The test machine reaches the internet only through a proxy that Chromium does not use,
// so jsDelivr's copy of mux.js is served from node_modules. The file is identical
// (checked with cmp), and the bookmarklet still checks its SRI hash.
// The loader's /gh/ request gets dist/bookmarklet-full.js, as jsDelivr serves it from the repo.
let cdnRequests = 0;
let loaderRequests = 0;
let pinnedRequests = 0;
// The loader asks the GitHub API (JSON-P) for the newest commit; answer with a fixed commit.
const FAKE_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
let apiRequests = 0;
await context.route('https://api.github.com/**', async (route) => {
  apiRequests++;
  const callback = new URL(route.request().url()).searchParams.get('callback');
  await route.fulfill({ status: 200, body: `/**/${callback}({"meta":{"status":200},"data":{"sha":"${FAKE_SHA}"}})`, headers: { 'Content-Type': 'application/javascript; charset=utf-8' } });
});
await context.route('https://cdn.jsdelivr.net/**', async (route) => {
  const isLoader = /\/gh\/loyingwai\/mobile-video-downloader(@[0-9a-f]{40})?\/dist\/bookmarklet-full\.js$/.test(route.request().url());
  if (isLoader && route.request().url().includes('@' + FAKE_SHA)) pinnedRequests++;
  if (isLoader) loaderRequests++;
  else cdnRequests++;
  const body = await readFile(path.join(root, isLoader ? 'dist/bookmarklet-full.js' : 'node_modules/mux.js/dist/mux-mp4.min.js'));
  await route.fulfill({ status: 200, body, headers: { 'Content-Type': 'application/javascript', 'Access-Control-Allow-Origin': '*' } });
});

// The length written in the MP4 headers (mvhd, tkhd, mdhd), in seconds.
// ffprobe works out the length from the fragments, but some players (for example MX Player)
// show the header length, so a header that says "unknown" (0xFFFFFFFF) looks like 24 hours.
function headerDurations(buf) {
  const out = [];
  let movieScale = 0;
  const walk = (start, end) => {
    for (let p = start; p + 8 <= end; ) {
      const size = buf.readUInt32BE(p);
      const type = buf.toString('latin1', p + 4, p + 8);
      if (size < 8) return;
      const v = buf[p + 8];
      const at = (off32, off64) => (v ? Number(buf.readBigUInt64BE(p + 8 + off64)) : buf.readUInt32BE(p + 8 + off32));
      if (type === 'mvhd') { movieScale = buf.readUInt32BE(p + 8 + (v ? 20 : 12)); out.push(['mvhd', at(16, 24) / movieScale]); }
      if (type === 'tkhd') out.push(['tkhd', at(20, 28) / movieScale]);
      if (type === 'mdhd') out.push(['mdhd', at(16, 24) / buf.readUInt32BE(p + 8 + (v ? 20 : 12))]);
      if (['moov', 'trak', 'mdia'].includes(type)) walk(p + 8, p + size);
      if (type === 'moof') return;
      p += size;
    }
  };
  walk(0, buf.length);
  return out;
}

// The top-level boxes of an MP4 file. A regular MP4 is ftyp, moov, mdat; a file with moof
// boxes is a fragmented MP4, which some players (for example MX Player) cannot seek in.
function topBoxes(file) {
  const fd = openSync(file, 'r');
  const head = Buffer.alloc(16);
  const types = [];
  try {
    for (let p = 0, size = fstatSync(fd).size; p + 8 <= size; ) {
      readSync(fd, head, 0, 16, p);
      let len = head.readUInt32BE(0);
      if (len === 1) len = Number(head.readBigUInt64BE(8));
      if (len < 8) break;
      types.push(head.toString('latin1', 4, 8));
      p += len;
    }
  } finally {
    closeSync(fd);
  }
  return types;
}

function probe(file) {
  const json = JSON.parse(
    execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', file]).toString(),
  );
  const errors = execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'null', '-'], { stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  const duration = Number(json.format.duration);
  // A header length that differs from the real length counts as an error, like a decode error.
  const badHeaders = /\.(mp4|m4a)$/.test(file)
    ? headerDurations(execFileSync('head', ['-c', '8388608', file], { maxBuffer: 16 << 20 })).filter(([, d]) => !(Math.abs(d - duration) <= 1))
    : [];
  if (/\.(mp4|m4a)$/.test(file) && topBoxes(file).includes('moof')) badHeaders.push(['fragmented MP4 (no seek index)', NaN]);
  return {
    duration,
    streams: json.streams.map((s) => (s.codec_type === 'video' ? `video ${s.width}x${s.height}` : s.codec_type)).sort(),
    decodeErrors: [errors.trim(), ...badHeaders.map(([box, d]) => (Number.isNaN(d) ? box : `${box} says ${d.toFixed(1)} s`))].filter(Boolean).join('; '),
  };
}

const results = [];
// Every view must render real text, never "[object HTMLElement]".
async function checkRendered(p, view) {
  const text = await p.locator('#svd-host .panel').innerText();
  if (text.includes('[object')) check(`${view} view renders correctly`, false, text.slice(0, 200));
}
function check(name, ok, detail) {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

async function openPanel() {
  const p = await context.newPage();
  await p.goto(`${PAGE}/`);
  await p.evaluate(() => window.ready);
  // Run the bookmarklet the same way Chrome runs a bookmark: as a javascript: URL.
  await p.evaluate((u) => {
    location.href = u;
  }, bookmarklet);
  await p.locator('#svd-host .panel').waitFor();
  return p;
}

async function loadUrl(p, url) {
  await p.locator('#svd-host input.url').fill(url);
  await p.locator('#svd-host button', { hasText: '載入' }).click();
}

async function downloadAll(p, count, startLabel = '開始下載', beforeWait) {
  const downloads = [];
  const got = new Promise((resolve) => {
    p.on('download', (d) => {
      downloads.push(d);
      if (downloads.length === count) resolve();
    });
  });
  await p.locator('#svd-host button', { hasText: startLabel }).click();
  if (beforeWait) await beforeWait();
  await Promise.race([got, p.waitForTimeout(60000)]);
  const files = [];
  for (const d of downloads) {
    const target = path.join(outDir, d.suggestedFilename());
    await d.saveAs(target);
    files.push(target);
  }
  return files;
}

const near = (a, b, tol = 0.6) => Math.abs(a - b) <= tol;

// The tool's temporary files in the page's private storage (OPFS); see src/core/spool.js.
const tempFiles = (p) =>
  p.evaluate(async () => {
    const names = [];
    for await (const name of (await navigator.storage.getDirectory()).keys()) if (name.startsWith('vdl-')) names.push(name);
    return names;
  });

// --- Detection ---
{
  const p = await openPanel();
  const names = await p.locator('#svd-host .item .name').allTextContents();
  const expected = ['master/master.m3u8', 'aes/index.m3u8', 'fmp4/index.m3u8', 'sepaudio/master.m3u8', 'disc/index.m3u8', 'live/index.m3u8', 'clip.mp4', 'clip.mkv', 'media/stream-video'];
  const missing = expected.filter((e) => !names.some((n) => n.endsWith(e)));
  check('detects playlists and the <video> file', missing.length === 0, missing.length ? `missing ${missing}` : `${names.length} items`);
  await p.evaluate(() => window.loadLater());
  await p.waitForTimeout(300);
  const after = await p.locator('#svd-host .item .name').allTextContents();
  check('detects a playlist without .m3u8 in its URL (Content-Type)', after.some((n) => n.endsWith('stream-no-extension')));
  const box = await p.locator('#svd-host .panel').boundingBox();
  check('panel fits the phone screen width', box && box.width <= 412 + 1, `width ${box?.width}`);
  await p.screenshot({ path: path.join(outDir, 'panel-list.png') });

  // --- Master playlist, first quality, picked from the list ---
  await p.locator('#svd-host .item', { hasText: 'master/master.m3u8' }).click();
  await p.locator('#svd-host .choice').first().waitFor();
  const choices = await p.locator('#svd-host .choice').allTextContents();
  check('lists both qualities of the master playlist', choices.length === 2 && choices[0].includes('360p'), choices.join(' | '));
  await p.screenshot({ path: path.join(outDir, 'panel-quality.png') });
  await p.locator('#svd-host button', { hasText: '下一步' }).click();
  await p.locator('#svd-host button', { hasText: '開始下載' }).waitFor();
  await checkRendered(p, 'options');
  await p.screenshot({ path: path.join(outDir, 'panel-options.png') });
  const [file] = await downloadAll(p, 1);
  const info = file && probe(file);
  check(
    'master 360p → MP4 with video and audio',
    /_360p_\d{8}-\d{4}\.mp4$/.test(file || '') && near(info.duration, 12) && info.streams.join() === 'audio,video 640x360' && !info.decodeErrors,
    file && `${path.basename(file)} ${JSON.stringify(info)}`,
  );
  await p.locator('#svd-host .file').waitFor();
  await checkRendered(p, 'done');
  await p.screenshot({ path: path.join(outDir, 'panel-done.png') });
  check('a site that cancels link clicks does not block the download', (await p.evaluate(() => window.blockedClicks || 0)) === 0);
  const stored = await tempFiles(p);
  const doneText = await p.locator('#svd-host .panel').innerText();
  check(
    'the download is written to the phone storage, not kept in memory',
    stored.length >= 1 && !doneText.includes('放在記憶體'),
    `${stored.length} temporary files: ${stored.join(', ')}`,
  );

  // Wait past the old 10-minute limit is not practical, so check the blob: URL is still
  // readable later and that the "儲存檔案" button saves the same file again.
  const again = p.waitForEvent('download', { timeout: 10000 });
  await p.locator('#svd-host a.save').click();
  const d2 = await again;
  const target2 = path.join(outDir, `again-${d2.suggestedFilename()}`);
  await d2.saveAs(target2);
  check('the 儲存檔案 button saves the file again', (await stat(target2)).size === (await stat(file)).size, d2.suggestedFilename());

  await p.locator('#svd-host button.share').click();
  const shared = await p.evaluate(() => window.sharedFiles);
  check(
    'the 分享到其他 App button shares the video file',
    shared && shared[0].name === path.basename(file) && shared[0].size === (await stat(file)).size && shared[0].type === 'video/mp4',
    JSON.stringify(shared),
  );

  // Closing the panel asks first, then frees the file.
  const href = await p.locator('#svd-host a.save').getAttribute('href');
  p.once('dialog', (dlg) => dlg.accept());
  await p.locator('#svd-host button[title="關閉"]').click();
  const freed = await p.evaluate((u) => fetch(u).then(() => false, () => true), href);
  await p.waitForTimeout(300);
  const left = await tempFiles(p);
  check('closing the panel asks first, frees the video and deletes the temporary files', freed && left.length === 0, `left: ${left.join(', ')}`);
  await p.close();
}

// --- Without the phone storage (like an incognito tab with a tiny quota): keep the download in memory ---
{
  const p = await context.newPage();
  await p.addInitScript(() => {
    delete StorageManager.prototype.getDirectory;
  });
  await p.goto(`${PAGE}/`);
  await p.evaluate(() => window.ready);
  // A title with "..." used to make Chrome refuse to share the file ("Permission denied").
  await p.evaluate(() => {
    document.title = '第一集...預告';
  });
  await p.evaluate((u) => {
    location.href = u;
  }, bookmarklet);
  await p.locator('#svd-host .panel').waitFor();
  await loadUrl(p, `${CDN}/aes/index.m3u8`);
  const [file] = await downloadAll(p, 1);
  const info = file && probe(file);
  const text = await p.locator('#svd-host .panel').innerText();
  check(
    'without the phone storage, the download stays in memory and still works',
    file?.endsWith('.mp4') && near(info.duration, 12) && !info.decodeErrors && text.includes('放在記憶體'),
    file && `${path.basename(file)} ${JSON.stringify(info)}`,
  );
  check('a title with "..." gives a file name without ".."', !path.basename(file || '').includes('..') && /^第一集\.預告/.test(path.basename(file || '')), path.basename(file || ''));
  await p.close();
}

// --- Master playlist, second quality ---
{
  const p = await openPanel();
  await loadUrl(p, `${CDN}/master/master.m3u8`);
  await p.locator('#svd-host .choice').nth(1).click();
  await p.locator('#svd-host button', { hasText: '下一步' }).click();
  const [file] = await downloadAll(p, 1);
  const info = file && probe(file);
  check('master 180p → MP4 320x180', info && info.streams.includes('video 320x180') && near(info.duration, 12), JSON.stringify(info));
  await p.close();
}

// --- AES-128 (also needs the page's Referer) ---
for (const wantMp4 of [true, false]) {
  const p = await openPanel();
  await loadUrl(p, `${CDN}/aes/index.m3u8`);
  await p.locator('#svd-host button', { hasText: '開始下載' }).waitFor();
  if (!wantMp4) await p.locator('#svd-host .check input').uncheck();
  const [file] = await downloadAll(p, 1);
  const info = file && probe(file);
  check(
    `AES-128 encrypted → ${wantMp4 ? 'MP4' : 'TS'}`,
    file?.endsWith(wantMp4 ? '.mp4' : '.ts') && near(info.duration, 12) && info.streams.length === 2 && !info.decodeErrors,
    file && `${path.basename(file)} ${JSON.stringify(info)}`,
  );
  await p.close();
}

// --- fMP4 ---
{
  const p = await openPanel();
  // A long Chinese title: Android refuses file names over 255 bytes.
  await p.evaluate(() => {
    document.title = '這是一個非常長的中文影片標題'.repeat(15);
  });
  await loadUrl(p, `${CDN}/fmp4/index.m3u8`);
  const [file] = await downloadAll(p, 1);
  const info = file && probe(file);
  const bytes = Buffer.byteLength(path.basename(file || ''));
  check('a long Chinese title gives a short file name', bytes <= 120 && /^這是一個非常長/.test(path.basename(file || '')), `${bytes} bytes: ${path.basename(file || '')}`);
  check('fMP4 segments → MP4', file?.endsWith('.mp4') && near(info.duration, 12) && info.streams.length === 2 && !info.decodeErrors, JSON.stringify(info));
  await p.close();
}

// --- Separate audio track ---
{
  const p = await openPanel();
  await loadUrl(p, `${CDN}/sepaudio/master.m3u8`);
  await p.locator('#svd-host button', { hasText: '下一步' }).click();
  await p.locator('#svd-host button', { hasText: '開始下載' }).waitFor();
  const files = await downloadAll(p, 2);
  const infos = files.map((f) => ({ f: path.basename(f), ...probe(f) }));
  const video = infos.find((i) => i.f.includes('_video'));
  const audio = infos.find((i) => i.f.includes('_audio'));
  check(
    'separate audio track → video file + audio file',
    video && audio && video.streams.join() === 'video 640x360' && audio.streams.join() === 'audio' && near(audio.duration, 12),
    JSON.stringify(infos),
  );
  await p.close();
}

// --- Discontinuity ---
{
  const p = await openPanel();
  await loadUrl(p, `${CDN}/disc/index.m3u8`);
  const [file] = await downloadAll(p, 1);
  const info = file && probe(file);
  check('discontinuity → one continuous 12 s MP4', info && near(info.duration, 12, 1) && !info.decodeErrors, JSON.stringify(info));
  await p.close();
}

// --- Discontinuity with a codec change (a pre-roll ad with other settings) ---
{
  const p = await openPanel();
  await loadUrl(p, `${CDN}/disc2/index.m3u8`);
  const files = (await downloadAll(p, 2)).sort();
  const infos = files.map((f) => ({ f: path.basename(f), ...probe(f) }));
  const [ad, main] = infos;
  check(
    'codec change → part1 (ad) + part2 (main), both playable',
    infos.length === 2 &&
      /_part1\.mp4$/.test(ad.f) && /_part2\.mp4$/.test(main.f) &&
      ad.streams.includes('video 640x360') && near(ad.duration, 10, 1) && !ad.decodeErrors &&
      main.streams.includes('video 1280x720') && near(main.duration, 20, 1) && !main.decodeErrors,
    JSON.stringify(infos),
  );
  const log = await p.locator('#svd-host').evaluate((el) => el.shadowRoot.textContent);
  check('explains why the video became 2 files', /分成 2 個檔案/.test(log), '');
  await p.close();
}

// --- DRM ---
{
  const p = await openPanel();
  await loadUrl(p, `${CDN}/drm/index.m3u8`);
  const text = await p.locator('#svd-host .error').textContent();
  check('refuses a DRM stream', /DRM/.test(text || ''), text);
  await p.close();
}

// --- Live recording ---
{
  const p = await openPanel();
  await loadUrl(p, `${CDN}/live/index.m3u8`);
  const [file] = await downloadAll(p, 1, '開始錄影', async () => {
    await p.waitForTimeout(7000);
    await p.screenshot({ path: path.join(outDir, 'panel-live.png') });
    await p.locator('#svd-host button', { hasText: '停止並儲存' }).click();
  });
  const info = file && probe(file);
  check('live stream → records until stopped', info && info.duration >= 8 && info.streams.length === 2, JSON.stringify(info));
  await p.close();
}

// --- Lite build: jsDelivr blocked (like a site whose security settings block other hosts) ---
if (BUILD === 'lite') {
  check('lite build loaded mux.js from jsDelivr', cdnRequests > 0, `${cdnRequests} requests`);
  const p = await openPanel();
  await p.route('https://cdn.jsdelivr.net/**', (route) => route.abort('blockedbyclient'));
  await loadUrl(p, `${CDN}/aes/index.m3u8`);
  const [file] = await downloadAll(p, 1);
  const info = file && probe(file);
  const log = await p.locator('#svd-host .log').innerText();
  check(
    'lite build saves TS when jsDelivr is blocked, and says why',
    file?.endsWith('.ts') && near(info.duration, 12) && /TS/.test(log),
    `${file && path.basename(file)} | ${log.trim()}`,
  );
  await p.close();
}

// --- Loader: jsDelivr blocked ---
if (BUILD === 'loader') {
  check(
    'loader asked GitHub for the newest commit and loaded that commit from jsDelivr',
    apiRequests > 0 && pinnedRequests > 0 && pinnedRequests === loaderRequests && cdnRequests === 0,
    `${apiRequests} API requests, ${pinnedRequests} of ${loaderRequests} loader requests pinned, ${cdnRequests} mux requests`,
  );
  {
    // When the GitHub API cannot be reached, the loader falls back to the default branch.
    const p = await context.newPage();
    await p.route('https://api.github.com/**', (route) => route.abort('blockedbyclient'));
    const before = loaderRequests - pinnedRequests;
    await p.goto(`${PAGE}/`);
    await p.evaluate((u) => { location.href = u; }, bookmarklet);
    const ok = await p.locator('#svd-host .panel').waitFor({ timeout: 15000 }).then(() => true, () => false);
    check('without the GitHub API, the loader loads the default branch instead', ok && loaderRequests - pinnedRequests > before, `panel ${ok}`);
    await p.close();
  }
  const p = await context.newPage();
  await p.route('https://cdn.jsdelivr.net/**', (route) => route.abort('blockedbyclient'));
  await p.goto(`${PAGE}/`);
  const dialog = p.waitForEvent('dialog', { timeout: 10000 });
  await p.evaluate((u) => {
    location.href = u;
  }, bookmarklet);
  const d = await dialog;
  const message = d.message();
  await d.dismiss();
  check('loader tells the user when the site blocks jsDelivr', message.includes('載入不到下載器'), message);
  await p.close();
}

// --- Loader on sites with a Content Security Policy ---
if (BUILD === 'loader') {
  // Chrome runs a bookmark's own code even when the page's CSP forbids inline scripts, so the
  // test runs the loader code directly; the script the loader adds is still checked by the CSP.
  const code = decodeURIComponent(bookmarklet.slice('javascript:'.length));
  for (const [url, label] of [['/csp-nonce', 'nonce'], ['/csp-tt', 'Trusted Types']]) {
    const p = await context.newPage();
    await p.goto(`${PAGE}${url}`);
    await p.evaluate(() => window.ready);
    await p.evaluate(code);
    const ok = await p.locator('#svd-host .panel').waitFor({ timeout: 15000 }).then(() => true, () => false);
    const styled = ok && (await p.locator('#svd-host .panel').evaluate((el) => getComputedStyle(el).display === 'flex'));
    const listed = ok && (await p.locator('#svd-host .item .name').allTextContents()).some((n) => n.endsWith('master/master.m3u8'));
    check(`loader works on a site whose CSP uses ${label}`, ok && styled && listed, `panel ${ok}, styled ${styled}, stream listed ${listed}`);
    if (label === 'nonce' && ok) await p.screenshot({ path: path.join(outDir, 'csp-nonce.png') });
    await p.close();
  }
  const p = await context.newPage();
  await p.goto(`${PAGE}/csp-host`);
  await p.evaluate(() => window.ready);
  const dialog = p.waitForEvent('dialog', { timeout: 10000 });
  await p.evaluate(code);
  const d = await dialog;
  const shown = { type: d.type(), message: d.message(), value: d.defaultValue() };
  await d.dismiss();
  check(
    'on a site that only allows its own scripts, the loader shows the .m3u8 address to copy',
    shown.type === 'prompt' && shown.message.includes('CSP') && shown.value.endsWith('/master/master.m3u8'),
    JSON.stringify(shown),
  );
  await p.close();
}

// --- Direct MP4 file ---
{
  const p = await openPanel();
  const got = p.waitForEvent('download', { timeout: 20000 });
  await p.locator('#svd-host .item', { hasText: 'clip.mp4' }).click();
  const d = await got;
  const target = path.join(outDir, `direct-${d.suggestedFilename()}`);
  await d.saveAs(target);
  const info = probe(target);
  check('direct .mp4 file download', near(info.duration, 3), JSON.stringify(info));
  await p.close();
}

// --- Direct MKV files ---
for (const [label, item] of [
  ['.mkv URL', 'clip.mkv'],
  ['URL without extension, Content-Type video/x-matroska', 'media/stream-video'],
]) {
  const p = await openPanel();
  const got = p.waitForEvent('download', { timeout: 20000 });
  await p.locator('#svd-host .item', { hasText: item }).click();
  const d = await got;
  const target = path.join(outDir, `direct-${d.suggestedFilename()}`);
  await d.saveAs(target);
  const format = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=format_name', '-of', 'csv=p=0', target]).toString().trim();
  const info = probe(target);
  check(
    `direct MKV file (${label}) → saved as .mkv`,
    target.endsWith('.mkv') && format.includes('matroska') && near(info.duration, 4) && info.streams.join() === 'audio,video 320x180',
    `${d.suggestedFilename()} ${format} ${JSON.stringify(info)}`,
  );
  await p.close();
}

await browser.close();
cdn.close();
page.close();
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
process.exit(failed.length ? 1 : 0);
