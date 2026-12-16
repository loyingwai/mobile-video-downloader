// Download engine: fetches HLS segments in parallel, decrypts AES-128,
// records live streams, and assembles the result into one file.

import { parsePlaylist, buildIv, guessContainer } from './m3u8.js';
import { transmuxTsToMp4, sameBytes, setMp4Duration } from './mp4.js';
import { fragmentedToProgressive } from './progressive.js';

export class DownloadError extends Error {}

/**
 * Create a fetch function that runs in the page context.
 * The page's own player already fetches the stream with these cookies and this
 * Referer, so CORS usually allows the same requests.
 * If a request fails without cookies, the fetcher retries once with cookies.
 */
export function createPageFetcher(fetchImpl = globalThis.fetch.bind(globalThis)) {
  let credentials = 'same-origin';
  return async function pageFetch(url, { range, signal } = {}) {
    const headers = {};
    if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    const attempt = (creds) => fetchImpl(url, { headers, signal, credentials: creds, cache: 'no-store' });
    let res;
    try {
      res = await attempt(credentials);
      if ((res.status === 401 || res.status === 403) && credentials !== 'include') {
        const retry = await attempt('include');
        if (retry.ok) {
          credentials = 'include';
          res = retry;
        }
      }
    } catch (err) {
      if (signal?.aborted || credentials === 'include') throw err;
      res = await attempt('include');
      credentials = 'include';
    }
    if (!res.ok && res.status !== 206) {
      throw new DownloadError(`伺服器回應 HTTP ${res.status}：${shortUrl(url)}`);
    }
    return res;
  };
}

export function shortUrl(url) {
  try {
    const u = new URL(url);
    // Keep the parent folder: many sites name every playlist "index.m3u8",
    // and the folder (for example "720p/") tells them apart.
    const name = u.pathname.split('/').filter(Boolean).slice(-2).join('/') || u.hostname;
    return name.length > 60 ? '...' + name.slice(-57) : name;
  } catch {
    return String(url).slice(0, 60);
  }
}

/** Fetch and parse a playlist. Returns the parsed playlist with its final URL. */
export async function loadPlaylist(url, fetcher, signal) {
  const res = await fetcher(url, { signal });
  const text = await res.text();
  const finalUrl = res.url || url;
  return { url: finalUrl, playlist: parsePlaylist(text, finalUrl) };
}

async function fetchBytes(fetcher, url, range, signal) {
  const res = await fetcher(url, { range, signal });
  let buf = new Uint8Array(await res.arrayBuffer());
  // Some servers ignore the Range header and send the whole file.
  if (range && res.status === 200 && buf.byteLength > range.length) {
    buf = buf.slice(range.offset, range.offset + range.length);
  }
  return buf;
}

/** Run worker(item) for every item with at most `concurrency` running at once. */
async function runPool(items, concurrency, worker, signal) {
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      if (signal?.aborted) return;
      const index = next++;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

const sleep = (ms, signal) =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      resolve();
    });
  });

/**
 * Downloads one media playlist (one video quality or one audio track).
 *
 * Events passed to onProgress: { done, total, bytes, live, failed }
 * For a VOD playlist, download() resolves when every segment is downloaded.
 * For a live playlist, download() keeps polling until stop() is called.
 */
export class MediaDownloader {
  constructor({ fetcher, playlistUrl, media, concurrency = 6, retries = 3, onProgress = () => {}, onLog = () => {} }) {
    this.fetcher = fetcher;
    this.playlistUrl = playlistUrl;
    this.media = media;
    this.concurrency = concurrency;
    this.retries = retries;
    this.onProgress = onProgress;
    this.onLog = onLog;
    this.controller = new AbortController();
    this.stopRequested = false;
    this.keyCache = new Map();
    this.initCache = new Map();
    this.results = new Map(); // seq -> { data, segment }
    this.bytes = 0;
    this.failed = 0;
    this.live = !media.endList;
  }

  /** Stop a live recording and keep what is already downloaded. */
  stop() {
    this.stopRequested = true;
  }

  /** Cancel everything and throw away the download. */
  cancel() {
    this.stopRequested = true;
    this.controller.abort();
  }

  async getKey(uri) {
    if (!this.keyCache.has(uri)) {
      const promise = (async () => {
        const raw = await fetchBytes(this.fetcher, uri, null, this.controller.signal);
        if (raw.byteLength !== 16) {
          throw new DownloadError(`解密金鑰的長度不正確（${raw.byteLength} bytes，應該是 16 bytes）。`);
        }
        return crypto.subtle.importKey('raw', raw, { name: 'AES-CBC' }, false, ['decrypt']);
      })();
      this.keyCache.set(uri, promise);
      promise.catch(() => this.keyCache.delete(uri));
    }
    return this.keyCache.get(uri);
  }

  async getInit(map) {
    const id = map.uri + (map.byterange ? `@${map.byterange.offset}-${map.byterange.length}` : '');
    if (!this.initCache.has(id)) {
      const promise = fetchBytes(this.fetcher, map.uri, map.byterange, this.controller.signal);
      this.initCache.set(id, promise);
      promise.catch(() => this.initCache.delete(id));
    }
    return { id, data: await this.initCache.get(id) };
  }

  async fetchSegment(segment) {
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      if (this.controller.signal.aborted) throw new DownloadError('下載已取消。');
      try {
        let data = await fetchBytes(this.fetcher, segment.uri, segment.byterange, this.controller.signal);
        if (segment.key && segment.key.method === 'AES-128') {
          const key = await this.getKey(segment.key.uri);
          const iv = buildIv(segment.key.iv, segment.seq);
          data = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-CBC', iv }, key, data));
        } else if (segment.key) {
          throw new DownloadError(`這段影片使用 ${segment.key.method} 加密，工具不支援。`);
        }
        let init = null;
        if (segment.map) init = await this.getInit(segment.map);
        return { data, init };
      } catch (err) {
        lastError = err;
        if (err instanceof DownloadError || this.controller.signal.aborted) throw err;
        await sleep(500 * 2 ** attempt, this.controller.signal);
      }
    }
    throw lastError;
  }

  report() {
    this.onProgress({
      done: this.results.size,
      total: this.live ? null : this.media.segments.length,
      bytes: this.bytes,
      live: this.live,
      failed: this.failed,
    });
  }

  async downloadBatch(segments) {
    await runPool(
      segments,
      this.concurrency,
      async (segment) => {
        if (this.results.has(segment.seq)) return;
        try {
          const result = await this.fetchSegment(segment);
          this.results.set(segment.seq, { ...result, segment });
          this.bytes += result.data.byteLength;
        } catch (err) {
          if (this.controller.signal.aborted) return;
          // A live stream can drop a segment from the server before we fetch it.
          // Skip that segment instead of stopping the recording.
          if (this.live && !(err instanceof DownloadError && /加密|金鑰/.test(err.message))) {
            this.failed++;
            this.onLog(`跳過了一段下載失敗的片段（序號 ${segment.seq}）：${err.message}`);
          } else {
            this.controller.abort();
            throw err;
          }
        }
        this.report();
      },
      this.controller.signal,
    );
  }

  async download() {
    this.report();
    if (!this.live) {
      await this.downloadBatch(this.media.segments);
    } else {
      let media = this.media;
      while (!this.stopRequested) {
        await this.downloadBatch(media.segments.filter((s) => !this.results.has(s.seq)));
        if (media.endList || this.stopRequested) break;
        await sleep(Math.max(1, media.targetDuration / 2) * 1000, this.controller.signal);
        if (this.stopRequested) break;
        try {
          const { playlist } = await loadPlaylist(this.playlistUrl, this.fetcher, this.controller.signal);
          if (playlist.type === 'media') media = playlist;
        } catch (err) {
          if (this.controller.signal.aborted) break;
          this.onLog(`重新載入直播播放清單失敗，稍後再試：${err.message}`);
        }
      }
    }
    if (this.controller.signal.aborted) throw new DownloadError('下載已取消。');
    return this.collect();
  }

  /** Return downloaded pieces in playback order. */
  collect() {
    const items = [...this.results.values()].sort((a, b) => a.segment.seq - b.segment.seq);
    return { items, container: guessContainer(this.media) };
  }
}

/**
 * Turn downloaded pieces into files.
 * Returns an array of { blob, ext, duration }: usually one file, but a video whose
 * codec settings change midway (for example an inserted ad) becomes several files,
 * because one MP4 file can only hold one set of settings.
 * container: 'ts' | 'fmp4' | 'aac' | 'mp3'
 * wantMp4: convert MPEG-TS into MP4 (needed by most Android gallery apps).
 * Transmuxer: mux.js's Transmuxer class; without it, TS stays TS.
 * isAudio: the pieces belong to a separate audio track.
 */
export function assemble({ items, container }, { wantMp4 = true, Transmuxer = null, isAudio = false, onLog = () => {} } = {}) {
  if (!items.length) throw new DownloadError('沒有下載到任何片段，所以沒有檔案可以儲存。');
  let warnedSeek = false;
  const mp4 = (fragmentedParts, duration) => {
    // Rewrite the fragmented MP4 as a regular MP4 with an index, so that players can jump to any time.
    let parts = fragmentedParts;
    try {
      parts = fragmentedToProgressive(fragmentedParts);
    } catch (err) {
      if (!warnedSeek) onLog(`工具未能為影片建立跳轉索引（${err.message}），所以部分播放器可能不能跳轉到指定時間，但是影片仍然可以播放。`);
      warnedSeek = true;
    }
    return isAudio
      ? { blob: new Blob(parts, { type: 'audio/mp4' }), ext: 'm4a', duration }
      : { blob: new Blob(parts, { type: 'video/mp4' }), ext: 'mp4', duration };
  };
  const total = items.reduce((sum, i) => sum + (i.segment.duration || 0), 0);

  if (container === 'fmp4') {
    // A new EXT-X-MAP with different bytes means new codec settings: start a new file.
    const files = [];
    let current = null;
    for (const item of items) {
      if (item.init && (!current || !sameBytes(item.init.data, current.init))) {
        current = { init: item.init.data, parts: [item.init.data], duration: 0 };
        files.push(current);
      }
      if (!current) continue; // fMP4 media data without an init segment cannot play
      current.parts.push(item.data);
      current.duration += item.segment.duration || 0;
    }
    // Sites often write 0 or "unknown" as the length in the init segment, so write the real length.
    return files.map((f) => mp4([setMp4Duration(f.parts[0], f.duration), ...f.parts.slice(1)], f.duration));
  }

  if (container === 'aac') return [{ blob: new Blob(items.map((i) => i.data), { type: 'audio/aac' }), ext: 'aac', duration: total }];
  if (container === 'mp3') return [{ blob: new Blob(items.map((i) => i.data), { type: 'audio/mpeg' }), ext: 'mp3', duration: total }];

  if (wantMp4 && Transmuxer) {
    try {
      const files = transmuxTsToMp4(items, Transmuxer);
      if (files) return files.map((f) => mp4(f.parts, f.duration));
      onLog('轉換成 MP4 失敗，所以改為儲存原本的 TS 檔。');
    } catch (err) {
      onLog(`轉換成 MP4 失敗（${err.message}），所以改為儲存原本的 TS 檔。`);
    }
  }
  // TS carries its codec settings inside the stream, so one TS file can hold an ad
  // and the main video even when their settings differ.
  return [{ blob: new Blob(items.map((i) => i.data), { type: 'video/mp2t' }), ext: 'ts', duration: total }];
}
