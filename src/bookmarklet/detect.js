// Finds streams that the page has loaded:
// 1. Resource Timing entries (every URL the page fetched, including .m3u8 files).
// 2. <video> and <source> elements with a normal (non-blob) file URL.
// 3. Requests made after the panel opens (fetch / XMLHttpRequest hooks), which also
//    catch playlists whose URL has no .m3u8 extension.
// Cross-origin iframes cannot be read, so they are returned as a list for the user
// to open in a new tab.

const HLS_RE = /\.m3u8(?:[?#]|$)/i;
const FILE_RE = /\.(mp4|m4v|webm|mov|mkv)(?:[?#]|$)/i;

// Container type → file extension and MIME type, used to name a downloaded file.
const FILE_TYPES = [
  { ext: 'mp4', mime: 'video/mp4', types: ['video/mp4'] },
  { ext: 'm4v', mime: 'video/x-m4v', types: ['video/x-m4v'] },
  { ext: 'webm', mime: 'video/webm', types: ['video/webm'] },
  { ext: 'mov', mime: 'video/quicktime', types: ['video/quicktime'] },
  { ext: 'mkv', mime: 'video/x-matroska', types: ['video/x-matroska', 'video/matroska', 'application/x-matroska', 'video/mkv'] },
];

/**
 * Decide the extension for a direct video file.
 * 1. The Content-Type the server sent, when it names a video type (for example
 *    video/x-matroska → mkv). Servers that do not know the type send
 *    application/octet-stream, which says nothing, so it is skipped.
 * 2. The extension in the URL (for example .../clip.mkv?token=1 → mkv).
 * 3. Otherwise mp4, the most common type.
 */
export function fileTypeFor(url, contentType) {
  const type = String(contentType || '').split(';')[0].trim().toLowerCase();
  const byType = FILE_TYPES.find((t) => t.types.includes(type));
  if (byType) return { ext: byType.ext, mime: byType.mime };
  const m = String(url).match(FILE_RE);
  const byUrl = m && FILE_TYPES.find((t) => t.ext === m[1].toLowerCase());
  if (byUrl) return { ext: byUrl.ext, mime: byUrl.mime };
  return { ext: 'mp4', mime: 'video/mp4' };
}
const HLS_TYPES = /mpegurl/i;

export function classify(url) {
  if (!url || /^(blob|data):/i.test(url)) return null;
  if (HLS_RE.test(url)) return 'hls';
  if (FILE_RE.test(url)) return 'file';
  return null;
}

export class StreamDetector {
  constructor(win, onChange) {
    this.win = win;
    this.onChange = onChange;
    this.streams = new Map(); // url -> { url, kind, source, time }
    this.crossOriginFrames = new Set();
    this.unhooks = [];
    this.nativeFetch = win.fetch.bind(win);
  }

  add(url, kind, source) {
    if (!kind || this.streams.has(url)) return;
    this.streams.set(url, { url, kind, source, time: Date.now() });
    this.onChange();
  }

  scanWindow(win, source) {
    try {
      for (const entry of win.performance.getEntriesByType('resource')) {
        this.add(entry.name, classify(entry.name), source);
      }
      for (const el of win.document.querySelectorAll('video, audio, video source, audio source')) {
        const src = el.currentSrc || el.src;
        this.add(src, classify(src) || (src && /^https?:/i.test(src) && el.tagName === 'VIDEO' ? 'file' : null), source);
      }
      for (const frame of win.document.querySelectorAll('iframe')) {
        let child = null;
        try {
          child = frame.contentWindow;
          void child.location.href; // throws for cross-origin frames
        } catch {
          child = null;
        }
        if (child) this.scanWindow(child, 'iframe');
        else if (frame.src && /^https?:/i.test(frame.src)) this.crossOriginFrames.add(frame.src);
      }
    } catch {
      /* ignore windows we cannot read */
    }
  }

  scan() {
    this.scanWindow(this.win, 'page');
    this.onChange();
  }

  /** Watch requests made from now on. */
  start() {
    const win = this.win;
    try {
      // The browser stops recording after 250 entries by default. Video pages
      // reach that quickly because every segment is one entry.
      win.performance.setResourceTimingBufferSize(10000);
    } catch {}

    try {
      const observer = new win.PerformanceObserver((list) => {
        for (const entry of list.getEntries()) this.add(entry.name, classify(entry.name), 'network');
      });
      observer.observe({ type: 'resource', buffered: false });
      this.unhooks.push(() => observer.disconnect());
    } catch {}

    const self = this;
    const originalFetch = win.fetch;
    win.fetch = function (...args) {
      const promise = originalFetch.apply(this, args);
      promise
        .then((res) => {
          const type = res.headers.get('content-type') || '';
          if (HLS_TYPES.test(type)) self.add(res.url, 'hls', 'network');
        })
        .catch(() => {});
      return promise;
    };
    this.unhooks.push(() => {
      win.fetch = originalFetch;
    });

    const XHR = win.XMLHttpRequest && win.XMLHttpRequest.prototype;
    if (XHR) {
      const originalSend = XHR.send;
      XHR.send = function (...args) {
        this.addEventListener('load', function () {
          try {
            const type = this.getResponseHeader('content-type') || '';
            if (HLS_TYPES.test(type)) self.add(this.responseURL, 'hls', 'network');
          } catch {}
        });
        return originalSend.apply(this, args);
      };
      this.unhooks.push(() => {
        XHR.send = originalSend;
      });
    }
  }

  stop() {
    for (const unhook of this.unhooks.splice(0)) unhook();
  }

  list() {
    // Show HLS first, then direct files; newest first within each kind.
    return [...this.streams.values()].sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === 'hls' ? -1 : 1;
      return b.time - a.time;
    });
  }
}
