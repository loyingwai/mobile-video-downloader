// Download engine: fetches HLS segments in parallel, decrypts AES-128,
// records live streams, and assembles the result into one file.

import { parsePlaylist, buildIv, guessContainer } from './m3u8.js';
import { TsToMp4, sameBytes, setMp4Duration } from './mp4.js';
import { ProgressiveWriter } from './progressive.js';
import { MemorySpool } from './spool.js';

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
const MAX_WAITING_BYTES = 48 * 1024 * 1024;

export class MediaDownloader {
  constructor({ fetcher, playlistUrl, media, concurrency = 6, retries = 3, onProgress = () => {}, onLog = () => {}, spool = null }) {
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
    // Finished segments are written to the spool in playback order and then dropped from
    // memory, so memory holds only the segments that finished ahead of an earlier one.
    this.spool = spool || new MemorySpool();
    this.scheduled = new Set(); // seq of every segment handed to the pool
    this.order = []; // seq in playback order
    this.finished = new Map(); // seq -> { data, init, segment }, or null for a skipped segment
    this.flushed = 0; // how many entries of this.order are already written
    this.entries = []; // { offset, length, segment, init } for every written segment
    this.offset = 0;
    this.writing = Promise.resolve();
    this.writeError = null;
    this.waitingBytes = 0; // downloaded but not yet written
    this.done = 0;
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
      done: this.done,
      total: this.live ? null : this.media.segments.length,
      bytes: this.bytes,
      live: this.live,
      failed: this.failed,
    });
  }

  /** Write finished segments to the spool, in playback order, without waiting for later ones. */
  queueWrite() {
    this.writing = this.writing.then(async () => {
      while (this.flushed < this.order.length && this.finished.has(this.order[this.flushed])) {
        const seq = this.order[this.flushed];
        const item = this.finished.get(seq);
        this.finished.delete(seq);
        this.flushed++;
        if (!item) continue;
        this.waitingBytes -= item.data.byteLength;
        if (this.writeError) continue;
        try {
          await this.spool.append(item.data);
        } catch (err) {
          this.writeError = new DownloadError(err.message);
          this.controller.abort();
          continue;
        }
        this.entries.push({ offset: this.offset, length: item.data.byteLength, segment: item.segment, init: item.init });
        this.offset += item.data.byteLength;
      }
    });
  }

  async downloadBatch(segments) {
    const todo = segments.filter((s) => !this.scheduled.has(s.seq));
    for (const s of todo) {
      this.scheduled.add(s.seq);
      this.order.push(s.seq);
    }
    await runPool(
      todo,
      this.concurrency,
      async (segment) => {
        // When the phone writes slower than the network delivers, wait for the writes,
        // so that memory never holds more than about MAX_WAITING_BYTES of the video.
        while (this.waitingBytes > MAX_WAITING_BYTES && !this.controller.signal.aborted) await this.writing;
        try {
          const result = await this.fetchSegment(segment);
          this.finished.set(segment.seq, { ...result, segment });
          this.waitingBytes += result.data.byteLength;
          this.bytes += result.data.byteLength;
          this.done++;
        } catch (err) {
          if (this.controller.signal.aborted) return;
          // A live stream can drop a segment from the server before we fetch it.
          // Skip that segment instead of stopping the recording.
          if (this.live && !(err instanceof DownloadError && /加密|金鑰/.test(err.message))) {
            this.failed++;
            this.finished.set(segment.seq, null);
            this.onLog(`跳過了一段下載失敗的片段（序號 ${segment.seq}）：${err.message}`);
          } else {
            this.controller.abort();
            throw err;
          }
        }
        this.queueWrite();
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
        await this.downloadBatch(media.segments);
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
    await this.writing;
    if (this.writeError) {
      await this.spool.remove();
      throw this.writeError;
    }
    if (this.controller.signal.aborted) {
      await this.spool.remove();
      throw new DownloadError('下載已取消。');
    }
    return this.collect(await this.spool.close());
  }

  /**
   * The download as one Blob (on disk when the spool is a DiskSpool) plus the position of
   * every segment in it, in playback order.
   */
  collect(blob) {
    const spool = this.spool;
    return {
      store: { blob, entries: this.entries, remove: () => spool.remove() },
      container: guessContainer(this.media),
    };
  }
}

/** Read one segment back from the download. */
async function readEntry(store, entry) {
  return new Uint8Array(await store.blob.slice(entry.offset, entry.offset + entry.length).arrayBuffer());
}

/**
 * Turn the downloaded segments into files.
 * Returns an array of { blob, ext, duration }: usually one file, but a video whose
 * codec settings change midway (for example an inserted ad) becomes several files,
 * because one MP4 file can only hold one set of settings.
 * result: { store, container } from MediaDownloader.download(); container is 'ts' | 'fmp4' | 'aac' | 'mp3'.
 * wantMp4: convert MPEG-TS into MP4 (needed by most Android gallery apps).
 * Transmuxer: mux.js's Transmuxer class; without it, TS stays TS.
 * isAudio: the segments belong to a separate audio track.
 * makeSpool(type, label): where converted files are written (see spool.js); memory by default.
 * onStage(text): reports progress of the conversion.
 */
export async function assemble(
  { store, container },
  { wantMp4 = true, Transmuxer = null, isAudio = false, onLog = () => {}, makeSpool = async (type) => new MemorySpool(type), onStage = () => {} } = {},
) {
  const { entries } = store;
  if (!entries.length) throw new DownloadError('沒有下載到任何片段，所以沒有檔案可以儲存。');
  const mime = isAudio ? 'audio/mp4' : 'video/mp4';
  const ext = isAudio ? 'm4a' : 'mp4';
  const total = entries.reduce((sum, e) => sum + (e.segment.duration || 0), 0);
  const stage = (i) => {
    if (i % 20 === 0) onStage(`正在整理影片檔案（${Math.round((i / entries.length) * 100)}%）…`);
  };
  // The downloaded file itself, with another type. A Blob made of a Blob does not copy it.
  const rawFile = (type, fileExt) => [{ blob: new Blob([store.blob], { type }), ext: fileExt, duration: total }];

  if (container === 'fmp4') {
    // A new EXT-X-MAP with different bytes means new codec settings: start a new file.
    const groups = [];
    for (const e of entries) {
      const last = groups[groups.length - 1];
      if (e.init && (!last || !sameBytes(e.init.data, last.init))) groups.push({ init: e.init.data, entries: [e], duration: 0 });
      else if (last) last.entries.push(e);
      else continue; // fMP4 media data without an init segment cannot play
      groups[groups.length - 1].duration += e.segment.duration || 0;
    }
    const files = [];
    const writers = [];
    try {
      // Rewrite each group as a regular MP4 with an index, so that players can jump to any time.
      let n = 0;
      for (const g of groups) {
        const writer = new ProgressiveWriter(await makeSpool('', 'mp4'));
        writers.push(writer);
        writer.start(g.init);
        for (const e of g.entries) {
          stage(n++);
          await writer.add(await readEntry(store, e));
        }
        files.push({ blob: await writer.finish(mime), ext, duration: g.duration });
      }
      await store.remove();
      return files;
    } catch (err) {
      for (const w of writers) await w.discard();
      onLog(`工具未能為影片建立跳轉索引（${err.message}），所以部分播放器可能不能跳轉到指定時間，但是影片仍然可以播放。`);
      // Keep the fragments as they are: the init segment (with the real length) and the media data.
      return groups.map((g) => ({
        blob: new Blob([setMp4Duration(g.init, g.duration), ...g.entries.map((e) => store.blob.slice(e.offset, e.offset + e.length))], { type: mime }),
        ext,
        duration: g.duration,
      }));
    }
  }

  if (container === 'aac') return rawFile('audio/aac', 'aac');
  if (container === 'mp3') return rawFile('audio/mpeg', 'mp3');

  if (wantMp4 && Transmuxer) {
    const conv = new TsToMp4(Transmuxer, async () => new ProgressiveWriter(await makeSpool('', 'mp4')));
    try {
      for (let i = 0; i < entries.length; i++) {
        stage(i);
        await conv.push({ data: await readEntry(store, entries[i]), segment: entries[i].segment });
      }
      const files = await conv.finish();
      if (files) {
        await store.remove();
        return files.map((f) => ({ blob: isAudio ? new Blob([f.blob], { type: mime }) : f.blob, ext, duration: f.duration }));
      }
      onLog('轉換成 MP4 失敗（例如影片是 HEVC 編碼，工具未能轉換），所以改為儲存原本的 TS 檔。TS 檔可以用 VLC 或 MX Player 播放。');
    } catch (err) {
      await conv.discard();
      onLog(`轉換成 MP4 失敗（${err.message}），所以改為儲存原本的 TS 檔。TS 檔可以用 VLC 或 MX Player 播放。`);
    }
  }
  // TS carries its codec settings inside the stream, so one TS file can hold an ad
  // and the main video even when their settings differ.
  return rawFile('video/mp2t', 'ts');
}
