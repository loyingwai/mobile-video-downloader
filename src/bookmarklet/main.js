// Entry point of the bookmarklet. Opens a download panel inside the current page.

import { StreamDetector, fileTypeFor } from './detect.js';
import { STYLE } from './style.js';
import { createPageFetcher, loadPlaylist, MediaDownloader, assemble, shortUrl } from '../core/engine.js';
import { chooseSpools, removeSpools } from '../core/spool.js';
import { guessContainer } from '../core/m3u8.js';
// "mux-loader" is mux-bundled.js in the full build and mux-cdn.js in the lite build.
import { loadTransmuxer, MUX_SOURCE } from 'mux-loader';

const VERSION = '__VERSION__';

/** Small helper to build DOM nodes. Text is always set with textContent. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k in el && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 ** 2).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

function formatDuration(sec) {
  if (!Number.isFinite(sec) || sec <= 0) return '未知';
  const s = Math.round(sec);
  const hh = Math.floor(s / 3600);
  const mm = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return hh ? `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}` : `${mm}:${String(ss).padStart(2, '0')}`;
}

function variantLabel(v) {
  const parts = [];
  if (v.height) parts.push(`${v.height}p`);
  else if (v.name) parts.push(v.name);
  if (v.bandwidth) parts.push(`${(v.bandwidth / 1e6).toFixed(2)} Mbps`);
  if (v.frameRate) parts.push(`${Math.round(v.frameRate)} fps`);
  if (!parts.length) parts.push('預設畫質');
  return parts.join(' · ');
}

// Android refuses file names longer than 255 bytes, and one Chinese character takes
// 3 bytes. A long Chinese page title (for example 80 characters = 240 bytes) plus
// "_1080p.mp4" and Chrome's " (1)" for a repeated name goes over that limit, and
// Chrome then reports "下載操作失敗". So the title part is cut to 90 bytes.
const MAX_NAME_BYTES = 90;
const utf8 = new TextEncoder();

function safeFileName(name) {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    // Chrome refuses to share a file whose name contains ".." (for example a title that ends in "...").
    .replace(/\.{2,}/g, '.')
    .replace(/…/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let out = '';
  for (const ch of cleaned) {
    if (utf8.encode(out + ch).length > MAX_NAME_BYTES) break;
    out += ch;
  }
  return out.trim().replace(/[. ]+$/, '') || 'video';
}

/** Local date and time such as 20261216-1530, so that every download gets a new name. */
function timeStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

/** Share a finished file to another app (Files, Google Drive …) with Android's share sheet. */
// Chrome on Android refuses to share a file larger than 50 MB
// (MAX_SHARED_FILE_BYTES in Chromium's ShareServiceImpl.java).
const MAX_SHARE_BYTES = 50 * 1024 * 1024;

function shareableFile(f) {
  if (f.blob.size > MAX_SHARE_BYTES) return null;
  try {
    const file = new File([f.blob], f.name, { type: f.blob.type });
    return navigator.canShare && navigator.canShare({ files: [file] }) ? file : null;
  } catch {
    return null;
  }
}

class Panel {
  constructor() {
    this.host = h('div', { id: 'svd-host' });
    this.host.style.cssText = 'all:initial;position:fixed;z-index:2147483647;left:0;right:0;bottom:0;';
    // Pages without <meta name="viewport"> render at ~980px wide on phones, which makes
    // the panel tiny. Scale it back to the phone's real width.
    const scale = Math.max(1, Math.min(3, window.innerWidth / (screen.width || window.innerWidth)));
    if (scale > 1.1) this.host.style.zoom = String(scale);
    this.root = this.host.attachShadow({ mode: 'open' });
    // A constructed style sheet is not subject to the page's CSP (style-src), unlike a <style> element.
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(STYLE);
      this.root.adoptedStyleSheets = [sheet];
    } catch {
      this.root.append(h('style', {}, STYLE));
    }
    this.box = h('div', { class: 'panel' });
    this.root.append(this.box);
    document.documentElement.append(this.host);

    this.fetcher = null;
    this.detector = new StreamDetector(window, () => {
      if (this.view === 'list') this.renderList();
    });
    this.fetcher = createPageFetcher(this.detector.nativeFetch);
    this.detector.start();
    this.detector.scan();
    this.view = 'list';
    this.active = null; // running downloaders
    this.savedUrls = []; // blob: URLs of finished files, kept until the panel closes
    this.renderList();
  }

  show() {
    this.host.style.display = '';
    if (this.view === 'list') {
      this.detector.scan();
    }
  }

  close() {
    if (this.active) {
      if (!confirm('影片仍在下載中。關閉面板會取消下載，確定要關閉嗎？')) return;
      this.active.forEach((d) => d.cancel());
      this.active = null;
    }
    if (this.savedUrls.length) {
      if (!confirm('關閉面板後，工具會清除已下載的影片，你要重新下載才可以再儲存。如果你未在 Chrome 的下載清單看到檔案，請先按「儲存檔案」。確定要關閉嗎？')) return;
      this.releaseFiles();
    }
    this.host.style.display = 'none';
    this.view = 'list';
    this.renderList();
  }

  frame(title, body, { back } = {}) {
    this.box.replaceChildren(
      h(
        'div',
        { class: 'head' },
        back ? h('button', { class: 'icon', title: '返回', onclick: back }, '‹') : null,
        h('div', { class: 'title' }, title),
        h('button', { class: 'icon', title: '關閉', onclick: () => this.close() }, '×'),
      ),
      h('div', { class: 'body' }, body),
    );
  }

  // ---------- View 1: list of detected streams ----------
  renderList() {
    this.view = 'list';
    const streams = this.detector.list();
    const items = streams.map((s) =>
      h(
        'button',
        { class: 'item', onclick: () => (s.kind === 'hls' ? this.openHls(s.url) : this.openFile(s.url)) },
        h('span', { class: `tag ${s.kind}` }, s.kind === 'hls' ? 'HLS' : '影片檔'),
        h('span', { class: 'name' }, shortUrl(s.url)),
        h('span', { class: 'host' }, (() => {
          try {
            return new URL(s.url).hostname;
          } catch {
            return '';
          }
        })()),
      ),
    );

    const frames = [...this.detector.crossOriginFrames];
    const manualInput = h('input', { type: 'url', placeholder: '貼上 .m3u8 網址', class: 'url' });

    this.frame(`串流影片下載器 v${VERSION}${MUX_SOURCE === 'cdn' ? ' 精簡版' : ''}`, [
      items.length
        ? h('div', { class: 'list' }, items)
        : h(
            'p',
            { class: 'hint' },
            '這個頁面暫時未載入任何串流影片。請先播放影片幾秒，然後按「重新偵測」。',
          ),
      frames.length
        ? h(
            'div',
            { class: 'frames' },
            h(
              'p',
              { class: 'hint' },
              '這個頁面有來自其他網站的播放器框架。如果上面找不到影片，請在新分頁開啟播放器框架，播放影片後再執行一次書籤。',
            ),
            frames.slice(0, 5).map((src) =>
              h('a', { class: 'frame-link', href: src, target: '_blank', rel: 'noopener' }, `在新分頁開啟：${shortUrl(src)}`),
            ),
          )
        : null,
      h(
        'div',
        { class: 'row' },
        h('button', { class: 'btn', onclick: () => this.detector.scan() }, '重新偵測'),
      ),
      h(
        'div',
        { class: 'row' },
        manualInput,
        h(
          'button',
          {
            class: 'btn',
            onclick: () => {
              const url = manualInput.value.trim();
              if (url) this.openHls(new URL(url, location.href).href);
            },
          },
          '載入',
        ),
      ),
    ]);
  }

  // ---------- View 2: choose quality ----------
  async openHls(url) {
    this.view = 'detail';
    this.frame('讀取播放清單中…', h('p', { class: 'hint' }, shortUrl(url)), { back: () => this.renderList() });
    let loaded;
    try {
      loaded = await loadPlaylist(url, this.fetcher);
    } catch (err) {
      this.showError(`工具讀取不到播放清單：${err.message}`, () => this.renderList());
      return;
    }
    const { playlist } = loaded;
    if (playlist.drm) {
      this.showError(
        `這條影片受 DRM 保護（${playlist.drm}），所以工具不能下載。DRM 是版權加密，下載回來的檔案也不能播放。`,
        () => this.renderList(),
      );
      return;
    }
    if (playlist.type === 'master') this.renderMaster(loaded);
    else this.renderMedia({ videoUrl: loaded.url, media: playlist, label: '單一畫質' });
  }

  renderMaster({ url, playlist }) {
    const { variants, audio } = playlist;
    let selected = 0;
    const radios = variants.map((v, i) =>
      h(
        'label',
        { class: 'choice' },
        h('input', { type: 'radio', name: 'variant', checked: i === 0, onchange: () => (selected = i) }),
        h('span', {}, variantLabel(v)),
        v.codecs ? h('small', {}, v.codecs) : null,
      ),
    );
    this.frame(
      '選擇畫質',
      [
        h('div', { class: 'list' }, radios),
        h(
          'button',
          {
            class: 'btn primary',
            onclick: async () => {
              const v = variants[selected];
              const group = v.audioGroup ? audio.filter((a) => a.groupId === v.audioGroup && a.uri) : [];
              await this.openVariant(v, group, url);
            },
          },
          '下一步',
        ),
      ],
      { back: () => this.renderList() },
    );
  }

  async openVariant(variant, audioOptions, masterUrl) {
    this.frame('讀取畫質資料中…', h('p', { class: 'hint' }, variantLabel(variant)), {
      back: () => this.openHls(masterUrl),
    });
    try {
      const video = await loadPlaylist(variant.uri, this.fetcher);
      if (video.playlist.type !== 'media') throw new Error('畫質播放清單的格式不正確。');
      if (video.playlist.drm) {
        this.showError(`這條影片受 DRM 保護（${video.playlist.drm}），所以工具不能下載。`, () => this.renderList());
        return;
      }
      this.renderMedia({
        videoUrl: video.url,
        media: video.playlist,
        label: variantLabel(variant),
        height: variant.height,
        bandwidth: variant.bandwidth,
        audioOptions,
        back: () => this.openHls(masterUrl),
      });
    } catch (err) {
      this.showError(`工具讀取不到這個畫質：${err.message}`, () => this.openHls(masterUrl));
    }
  }

  // ---------- View 3: options before download ----------
  renderMedia({ videoUrl, media, label, height, bandwidth, audioOptions = [], back }) {
    const container = guessContainer(media);
    const live = !media.endList;
    const encrypted = media.segments.some((s) => s.key);
    const estimate = bandwidth && media.totalDuration ? (bandwidth / 8) * media.totalDuration : null;

    const mp4Box = h('input', { type: 'checkbox', checked: true });
    const concurrency = h(
      'select',
      {},
      [3, 6, 10].map((n) => h('option', { value: String(n), selected: n === 6 }, `同時下載 ${n} 段`)),
    );
    let audioIndex = Math.max(0, audioOptions.findIndex((a) => a.isDefault));
    const audioSelect = audioOptions.length
      ? h(
          'select',
          { onchange: (e) => (audioIndex = Number(e.target.value)) },
          audioOptions.map((a, i) =>
            h('option', { value: String(i), selected: i === audioIndex }, `${a.name || a.language || '音軌'}${a.language ? `（${a.language}）` : ''}`),
          ),
        )
      : null;

    const facts = [
      ['畫質', label],
      ['長度', live ? '直播（會一直錄影，直到你按「停止並儲存」）' : formatDuration(media.totalDuration)],
      ['片段數目', live ? '直播中' : `${media.segments.length} 段`],
      ['格式', container === 'fmp4' ? 'fMP4' : container.toUpperCase()],
      ['加密', encrypted ? 'AES-128（工具會自動解密）' : '沒有加密'],
      estimate ? ['估計大小', formatBytes(estimate)] : null,
    ].filter(Boolean);

    this.frame(
      '下載設定',
      [
        h(
          'dl',
          { class: 'facts' },
          facts.map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]),
        ),
        estimate && estimate > 1.5 * 1024 ** 3
          ? h('p', { class: 'warn' }, `⚠️ 這條影片超過 1.5 GB。工具會把影片暫存在手機的儲存空間，所以手機要有至少 ${formatBytes(estimate * 2.2)} 可用空間；如果空間不足，請選較低的畫質。`)
          : null,
        audioSelect
          ? h(
              'div',
              { class: 'field' },
              h('span', {}, '音軌'),
              audioSelect,
              h('p', { class: 'hint' }, '⚠️ 這條影片的聲音和畫面分開存放，所以工具會儲存兩個檔案：一個只有畫面，一個只有聲音。'),
            )
          : null,
        container === 'ts'
          ? h('label', { class: 'check' }, mp4Box, h('span', {}, '轉換成 MP4（手機相簿可以直接播放；轉換失敗時會改為儲存 TS 檔）'))
          : null,
        h('div', { class: 'field' }, h('span', {}, '速度'), concurrency),
        h(
          'button',
          {
            class: 'btn primary',
            onclick: () =>
              this.startDownload({
                videoUrl,
                media,
                label,
                height,
                estimate,
                audio: audioOptions[audioIndex] || null,
                wantMp4: mp4Box.checked,
                concurrency: Number(concurrency.value),
                back,
              }),
          },
          live ? '開始錄影' : '開始下載',
        ),
      ],
      { back: back || (() => this.renderList()) },
    );
  }

  // ---------- View 4: progress ----------
  async startDownload({ videoUrl, media, label, height, estimate, audio, wantMp4, concurrency, back }) {
    await this.releaseFiles();
    this.view = 'progress';
    const live = !media.endList;
    const bar = h('div', { class: 'bar-fill' });
    const stats = h('p', { class: 'stats' }, '準備中…');
    const log = h('div', { class: 'log' });
    const addLog = (msg) => log.append(h('p', {}, msg));
    const stopBtn = live
      ? h('button', { class: 'btn primary', onclick: () => this.active?.forEach((d) => d.stop()) }, '停止並儲存')
      : null;
    const cancelBtn = h(
      'button',
      {
        class: 'btn',
        onclick: () => {
          this.active?.forEach((d) => d.cancel());
        },
      },
      '取消',
    );

    this.frame(live ? '錄影中' : '下載中', [
      h('div', { class: 'bar' }, bar),
      stats,
      h('p', { class: 'hint' }, '⚠️ 下載期間請保持這個分頁開啟，也不要讓螢幕關掉，否則 Android 可能暫停下載。'),
      h('div', { class: 'row' }, stopBtn, cancelBtn),
      log,
    ]);

    let wakeLock = null;
    try {
      wakeLock = await navigator.wakeLock?.request('screen');
    } catch {}

    const progress = { video: null, audio: null };
    let lastBytes = 0;
    let lastTime = performance.now();
    let speed = 0;
    const update = () => {
      const parts = Object.values(progress).filter(Boolean);
      const bytes = parts.reduce((s, p) => s + p.bytes, 0);
      const done = parts.reduce((s, p) => s + p.done, 0);
      const total = parts.every((p) => p.total) ? parts.reduce((s, p) => s + p.total, 0) : null;
      const now = performance.now();
      if (now - lastTime > 800) {
        speed = 0.7 * speed + 0.3 * (((bytes - lastBytes) * 1000) / (now - lastTime));
        lastBytes = bytes;
        lastTime = now;
      }
      if (total) bar.style.width = `${Math.min(100, (done / total) * 100).toFixed(1)}%`;
      else bar.classList.add('indeterminate');
      stats.textContent = `${total ? `已下載 ${done} / ${total} 段` : `已錄得 ${done} 段`} · ${formatBytes(bytes)} · ${formatBytes(Math.max(0, speed))}/s`;
    };

    // Write the download to the phone's storage instead of keeping it in memory (see spool.js).
    const spools = await chooseSpools(estimate, addLog);
    if (!spools.onDisk) addLog(`${spools.reason}，所以工具會把影片放在記憶體。影片很長時，Chrome 有可能儲存失敗；請改用一般分頁，或者揀較低的畫質。`);

    const downloaders = [];
    const videoDl = new MediaDownloader({
      spool: await spools.makeSpool('', 'video'),
      fetcher: this.fetcher,
      playlistUrl: videoUrl,
      media,
      concurrency,
      onProgress: (p) => {
        progress.video = p;
        update();
      },
      onLog: addLog,
    });
    downloaders.push(videoDl);

    let audioDl = null;
    if (audio) {
      try {
        const loaded = await loadPlaylist(audio.uri, this.fetcher);
        if (loaded.playlist.type === 'media') {
          audioDl = new MediaDownloader({
            spool: await spools.makeSpool('', 'audio'),
            fetcher: this.fetcher,
            playlistUrl: loaded.url,
            media: loaded.playlist,
            concurrency: Math.max(2, Math.floor(concurrency / 2)),
            onProgress: (p) => {
              progress.audio = p;
              update();
            },
            onLog: addLog,
          });
          downloaders.push(audioDl);
        }
      } catch (err) {
        addLog(`工具讀取不到音軌，所以只會下載畫面：${err.message}`);
      }
    }
    this.active = downloaders;

    // Load the MP4 converter while the segments download, so its loading time
    // (lite build only) does not add to the wait.
    const needsMux = wantMp4 && [videoDl, audioDl].some((d) => d && guessContainer(d.media) === 'ts');
    const muxPromise = needsMux
      ? loadTransmuxer().catch((err) => {
          addLog(`${err.message}，所以工具會儲存 TS 檔，不會轉換成 MP4。TS 檔可以用 VLC 等 App 播放。`);
          return null;
        })
      : Promise.resolve(null);

    const base = `${safeFileName(document.title)}${height ? `_${height}p` : ''}_${timeStamp()}`;
    try {
      const [videoResult, audioResult] = await Promise.all(downloaders.map((d) => d.download()));
      stats.textContent = '下載完成，正在合併檔案…';
      const Transmuxer = await muxPromise;
      const files = [];
      const name = (list, i, kind) => `${base}${kind}${list.length > 1 ? `_part${i + 1}` : ''}`;
      const stage = (text) => (stats.textContent = text);
      const options = { wantMp4, Transmuxer, onLog: addLog, makeSpool: spools.makeSpool, onStage: stage };
      const videos = await assemble(videoResult, options);
      videos.forEach((v, i) => files.push({ ...v, name: `${name(videos, i, audioResult ? '_video' : '')}.${v.ext}` }));
      if (audioResult) {
        const audios = await assemble(audioResult, { ...options, isAudio: true });
        audios.forEach((a, i) => files.push({ ...a, name: `${name(audios, i, '_audio')}.${a.ext}` }));
      }
      if (files.length > (audioResult ? 2 : 1)) {
        addLog(
          `這條影片中途轉換了編碼設定（例如解像度不同），通常是因為開頭或中間插入了廣告。一個 MP4 檔只能記錄一套編碼設定，所以工具把影片分成 ${files.length} 個檔案儲存，每個檔案都可以完整播放。正片通常是最長的那一個檔案。`,
        );
      }
      this.active = null;
      this.renderDone(files, log, back);
    } catch (err) {
      this.active = null;
      downloaders.forEach((d) => d.cancel());
      removeSpools();
      this.showError(`下載失敗：${err.message}`, back || (() => this.renderList()), log);
    } finally {
      try {
        await wakeLock?.release();
      } catch {}
    }
  }

  // ---------- Direct video files (.mp4 etc.) ----------
  async openFile(url) {
    await this.releaseFiles();
    this.view = 'progress';
    const stats = h('p', { class: 'stats' }, '準備中…');
    const bar = h('div', { class: 'bar-fill' });
    const controller = new AbortController();
    this.frame('下載影片檔', [
      h('div', { class: 'bar' }, bar),
      stats,
      h('button', { class: 'btn', onclick: () => controller.abort() }, '取消'),
    ]);
    let fromUrl = '';
    try {
      fromUrl = decodeURIComponent(shortUrl(url)).replace(/\.[a-z0-9]+$/i, '');
    } catch {}
    const name = `${safeFileName(fromUrl || document.title)}_${timeStamp()}`;
    try {
      const res = await this.fetcher(url, { signal: controller.signal });
      const total = Number(res.headers.get('content-length')) || 0;
      const { ext, mime } = fileTypeFor(res.url || url, res.headers.get('content-type'));
      const spools = await chooseSpools(total || null);
      const spool = await spools.makeSpool(mime, 'file');
      const reader = res.body.getReader();
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        await spool.append(value);
        bytes += value.byteLength;
        if (total) bar.style.width = `${((bytes / total) * 100).toFixed(1)}%`;
        stats.textContent = `${formatBytes(bytes)}${total ? ` / ${formatBytes(total)}` : ''}`;
      }
      const blob = await spool.close();
      this.renderDone([{ blob, ext, name: `${name}.${ext}` }]);
    } catch (err) {
      removeSpools();
      this.showError(
        `工具下載不到這個影片檔：${err.message}。你可以嘗試在新分頁開啟影片網址，然後用 Chrome 選單的「下載」。`,
        () => this.renderList(),
      );
    }
  }

  /** Free the memory of finished files. Called when the panel closes or a new download starts. */
  /** Frees the saved files: their blob: URLs and the temporary files on the phone's storage. */
  async releaseFiles() {
    for (const url of this.savedUrls.splice(0)) URL.revokeObjectURL(url);
    await removeSpools();
  }

  // ---------- View 5: done ----------
  renderDone(files, log, back) {
    this.view = 'done';
    // The download links live inside the panel's Shadow DOM. Some sites listen to
    // every link click on the page (for example to switch pages without reloading)
    // and cancel it; such a listener only sees the panel, not the link, so it
    // cannot cancel the download.
    // The blob: URLs stay valid until the panel closes, so a late "Download"
    // tap on Chrome's prompt still finds the file.
    const links = files.map((f) => {
      const url = URL.createObjectURL(f.blob);
      this.savedUrls.push(url);
      return h('a', { class: 'btn primary save', href: url, download: f.name }, '儲存檔案');
    });
    const shareMsg = h('p', { class: 'hint share-msg' });
    const shareButtons = files.map((f) => {
      const file = shareableFile(f);
      if (!file) return null;
      return h(
        'button',
        {
          class: 'btn share',
          onclick: async () => {
            try {
              await navigator.share({ files: [file], title: f.name });
              shareMsg.textContent = '已經把影片交給你選擇的 App。請在那個 App 確認影片已經儲存。';
            } catch (err) {
              if (err && err.name === 'AbortError') return; // the user closed the share sheet
              shareMsg.textContent =
                err && err.name === 'NotAllowedError'
                  ? `Chrome 拒絕分享這個檔案（${err.message}）。如果你按了按鈕之後隔了一段時間 Chrome 才處理，請再按一次「分享到其他 App」。`
                  : `分享失敗：${err && err.message ? err.message : err}`;
            }
          },
        },
        '分享到其他 App',
      );
    });
    const canShare = shareButtons.some(Boolean);
    const tooBigToShare = files.some((f) => f.blob.size > MAX_SHARE_BYTES);
    this.frame('完成', [
      h('p', {}, '下載完成。工具已經請 Chrome 儲存下面的檔案。'),
      h('p', { class: 'warn' }, '⚠️ 如果 Chrome 底部彈出「下載檔案？」的提示，請按「下載」，否則檔案不會儲存。'),
      h('p', { class: 'warn' }, '⚠️ 請等 Chrome 的下載清單顯示下載完成，才關閉這個面板。關閉面板會清除影片，如果 Chrome 未儲存完，檔案就會儲存失敗。'),
      files.map((f, i) =>
        h(
          'div',
          { class: 'file' },
          h('span', { class: 'name' }, `${f.name}（${f.duration ? `${formatDuration(f.duration)} · ` : ''}${formatBytes(f.blob.size)}）`),
          links[i],
          shareButtons[i],
        ),
      ),
      shareMsg,
      tooBigToShare
        ? h('p', { class: 'hint' }, '大於 50 MB 的檔案沒有「分享到其他 App」按鈕，因為 Android 的 Chrome 不准許網頁分享大於 50 MB 的檔案。')
        : null,
      h(
        'p',
        { class: 'hint' },
        '檔案會存到手機的「Download」（下載）資料夾。你可以在 Chrome 按右上角的 ⋮，再按「下載」，查看檔案有沒有儲存。',
      ),
      h(
        'p',
        { class: 'hint' },
        canShare
          ? '如果 Chrome 顯示「下載操作失敗」，請按「分享到其他 App」，再選一個可以儲存檔案的 App，例如 Google Drive 或「檔案」App。在你關閉這個面板之前，工具會一直保留影片，所以你可以隨時再按「儲存檔案」或「分享到其他 App」。'
          : '如果 Chrome 的下載清單沒有這個檔案，請按「儲存檔案」。在你關閉這個面板之前，工具會一直保留影片，所以你可以隨時再按「儲存檔案」。',
      ),
      log && log.childNodes.length ? log : null,
      h('button', { class: 'btn', onclick: () => (back ? back() : this.renderList()) }, '返回'),
    ]);
    for (const a of links) a.click();
  }

  showError(message, back, log) {
    this.view = 'error';
    this.frame('出現問題', [
      h('p', { class: 'error' }, message),
      log && log.childNodes.length ? log : null,
      h('button', { class: 'btn', onclick: back }, '返回'),
    ]);
  }
}

(function main() {
  if (window.__svdPanel) {
    window.__svdPanel.show();
    return;
  }
  window.__svdPanel = new Panel();
})();
