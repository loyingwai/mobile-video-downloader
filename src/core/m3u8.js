// M3U8 (HLS playlist) parser.
// Works in the browser and in Node (used by tests/parser.test.mjs).

/** Resolve a possibly-relative URI against the playlist URL. */
export function resolveUrl(uri, baseUrl) {
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return uri;
  }
}

/** Parse an attribute list such as: BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2" */
export function parseAttributes(str) {
  const attrs = {};
  const re = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    let value = m[2];
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    attrs[m[1]] = value;
  }
  return attrs;
}

/** Parse "length[@offset]" from EXT-X-BYTERANGE or a BYTERANGE attribute. */
function parseByteRange(value, fallbackOffset) {
  const [len, off] = value.split('@');
  const length = parseInt(len, 10);
  const offset = off !== undefined ? parseInt(off, 10) : fallbackOffset;
  return { length, offset };
}

/**
 * Returns a DRM description if the key uses DRM (Widevine, FairPlay, PlayReady,
 * SAMPLE-AES), otherwise null. Plain AES-128 with the default key format is not DRM.
 */
export function detectDrm(keyAttrs) {
  if (!keyAttrs) return null;
  const method = (keyAttrs.METHOD || 'NONE').toUpperCase();
  const keyformat = (keyAttrs.KEYFORMAT || 'identity').toLowerCase();
  if (method === 'NONE') return null;
  if (method.startsWith('SAMPLE-AES')) return `${method}（${keyformat}）`;
  if (keyformat !== 'identity') return `${method}（${keyformat}）`;
  return null;
}

/**
 * Parse an M3U8 text.
 * Returns { type: 'master', variants, audio, subtitles, drm }
 *      or { type: 'media', segments, targetDuration, mediaSequence, endList, drm, totalDuration }
 */
export function parsePlaylist(text, baseUrl) {
  const lines = text
    .replace(/^﻿/, '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (!lines.length || !lines[0].startsWith('#EXTM3U')) {
    throw new Error('這個檔案不是有效的 M3U8 播放清單。');
  }
  if (lines.some((l) => l.startsWith('#EXT-X-STREAM-INF'))) {
    return parseMaster(lines, baseUrl);
  }
  return parseMedia(lines, baseUrl);
}

function parseMaster(lines, baseUrl) {
  const variants = [];
  const audio = [];
  const subtitles = [];
  let drm = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const a = parseAttributes(line.slice('#EXT-X-STREAM-INF:'.length));
      // The URI is the next line that is not a tag.
      let j = i + 1;
      while (j < lines.length && lines[j].startsWith('#')) j++;
      if (j >= lines.length) break;
      const [w, h] = (a.RESOLUTION || '').split('x').map((n) => parseInt(n, 10));
      variants.push({
        uri: resolveUrl(lines[j], baseUrl),
        bandwidth: parseInt(a.BANDWIDTH || '0', 10),
        averageBandwidth: a['AVERAGE-BANDWIDTH'] ? parseInt(a['AVERAGE-BANDWIDTH'], 10) : null,
        width: Number.isFinite(w) ? w : null,
        height: Number.isFinite(h) ? h : null,
        codecs: a.CODECS || '',
        frameRate: a['FRAME-RATE'] ? parseFloat(a['FRAME-RATE']) : null,
        audioGroup: a.AUDIO || null,
        name: a.NAME || null,
      });
      i = j;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const a = parseAttributes(line.slice('#EXT-X-MEDIA:'.length));
      const rendition = {
        type: a.TYPE,
        groupId: a['GROUP-ID'] || '',
        name: a.NAME || '',
        language: a.LANGUAGE || '',
        isDefault: a.DEFAULT === 'YES',
        uri: a.URI ? resolveUrl(a.URI, baseUrl) : null,
      };
      if (a.TYPE === 'AUDIO') audio.push(rendition);
      else if (a.TYPE === 'SUBTITLES') subtitles.push(rendition);
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      drm = drm || detectDrm(parseAttributes(line.slice('#EXT-X-SESSION-KEY:'.length)));
    }
  }
  variants.sort((x, y) => y.bandwidth - x.bandwidth);
  return { type: 'master', variants, audio, subtitles, drm };
}

function parseMedia(lines, baseUrl) {
  const segments = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let endList = false;
  let playlistType = null;
  let drm = null;

  let key = null; // current EXT-X-KEY
  let map = null; // current EXT-X-MAP
  let duration = 0;
  let title = '';
  let byterange = null;
  let discontinuity = false;
  const lastRangeEnd = new Map(); // uri -> end offset, for byte ranges without @offset
  let seq = null;

  for (const line of lines) {
    if (line.startsWith('#EXT-X-TARGETDURATION:')) {
      targetDuration = parseFloat(line.split(':')[1]);
    } else if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      mediaSequence = parseInt(line.split(':')[1], 10);
    } else if (line.startsWith('#EXT-X-PLAYLIST-TYPE:')) {
      playlistType = line.split(':')[1];
    } else if (line === '#EXT-X-ENDLIST') {
      endList = true;
    } else if (line.startsWith('#EXTINF:')) {
      const rest = line.slice('#EXTINF:'.length);
      const comma = rest.indexOf(',');
      duration = parseFloat(comma >= 0 ? rest.slice(0, comma) : rest);
      title = comma >= 0 ? rest.slice(comma + 1) : '';
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      byterange = line.slice('#EXT-X-BYTERANGE:'.length);
    } else if (line === '#EXT-X-DISCONTINUITY') {
      discontinuity = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      const a = parseAttributes(line.slice('#EXT-X-KEY:'.length));
      const method = (a.METHOD || 'NONE').toUpperCase();
      drm = drm || detectDrm(a);
      key =
        method === 'NONE'
          ? null
          : {
              method,
              uri: a.URI ? resolveUrl(a.URI, baseUrl) : null,
              iv: a.IV || null,
              keyformat: a.KEYFORMAT || 'identity',
            };
    } else if (line.startsWith('#EXT-X-MAP:')) {
      const a = parseAttributes(line.slice('#EXT-X-MAP:'.length));
      map = {
        uri: resolveUrl(a.URI, baseUrl),
        byterange: a.BYTERANGE ? parseByteRange(a.BYTERANGE, 0) : null,
      };
    } else if (!line.startsWith('#')) {
      if (seq === null) seq = mediaSequence;
      const uri = resolveUrl(line, baseUrl);
      let range = null;
      if (byterange) {
        range = parseByteRange(byterange, lastRangeEnd.get(uri) || 0);
        lastRangeEnd.set(uri, range.offset + range.length);
      }
      segments.push({
        uri,
        duration,
        title,
        seq,
        key,
        map,
        byterange: range,
        discontinuity,
      });
      seq++;
      duration = 0;
      title = '';
      byterange = null;
      discontinuity = false;
    }
  }

  const totalDuration = segments.reduce((sum, s) => sum + (s.duration || 0), 0);
  return {
    type: 'media',
    segments,
    targetDuration,
    mediaSequence,
    endList,
    playlistType,
    drm,
    totalDuration,
  };
}

/** Build the 16-byte IV for AES-128: the explicit IV, or the media sequence number. */
export function buildIv(ivAttr, seq) {
  const iv = new Uint8Array(16);
  if (ivAttr) {
    let hex = ivAttr.replace(/^0x/i, '');
    hex = hex.padStart(32, '0').slice(-32);
    for (let i = 0; i < 16; i++) iv[i] = parseInt(hex.substr(i * 2, 2), 16);
  } else {
    // Big-endian sequence number in the last bytes.
    let n = BigInt(seq);
    for (let i = 15; i >= 0 && n > 0n; i--) {
      iv[i] = Number(n & 0xffn);
      n >>= 8n;
    }
  }
  return iv;
}

/** Guess the container of the segments: 'fmp4', 'ts', 'aac', 'mp3' or 'unknown'. */
export function guessContainer(media) {
  if (media.segments.some((s) => s.map)) return 'fmp4';
  const first = media.segments[0];
  if (!first) return 'unknown';
  const path = (() => {
    try {
      return new URL(first.uri).pathname.toLowerCase();
    } catch {
      return first.uri.toLowerCase();
    }
  })();
  if (path.endsWith('.aac')) return 'aac';
  if (path.endsWith('.mp3')) return 'mp3';
  if (path.endsWith('.m4s') || path.endsWith('.mp4') || path.endsWith('.m4a')) return 'fmp4';
  return 'ts';
}
