// Converts MPEG-TS segments into fragmented MP4 without re-encoding.
// Uses the Transmuxer class from mux.js (Apache-2.0), which supports H.264 video and AAC audio.
// The caller passes the class in: the full build bundles it, the lite build loads it
// from jsDelivr only when a conversion is needed (see src/bookmarklet/mux-*.js).

const ONE_SECOND_IN_TS = 90000;
const CONTAINER_BOXES = new Set(['moov', 'trak', 'mdia', 'mvex']);

/**
 * Write the real length into an MP4 init segment.
 * mux.js writes 0xFFFFFFFF ("unknown") as the length in mvhd, tkhd and mdhd. Some players,
 * for example MX Player, read that number as a real length: 0xFFFFFFFF units of a 48 kHz
 * audio track is 24:51:18. So the tool replaces the length in every header with the total
 * length of the segments. Returns a patched copy; the original bytes stay unchanged.
 */
export function setMp4Duration(init, seconds) {
  if (!init || !(seconds > 0)) return init;
  const out = new Uint8Array(init);
  const dv = new DataView(out.buffer, out.byteOffset, out.byteLength);
  let movieScale = 0;
  const write = (pos, version, value) => {
    const v = Math.round(value);
    if (version === 1) dv.setBigUint64(pos, BigInt(v));
    else dv.setUint32(pos, Math.min(v, 0xfffffffe));
  };
  const walk = (start, end) => {
    let p = start;
    while (p + 8 <= end) {
      let size = dv.getUint32(p);
      const type = String.fromCharCode(out[p + 4], out[p + 5], out[p + 6], out[p + 7]);
      let header = 8;
      if (size === 1) {
        size = Number(dv.getBigUint64(p + 8));
        header = 16;
      } else if (size === 0) size = end - p;
      if (size < header || p + size > end) return;
      const body = p + header;
      const version = out[body];
      // Full-box layouts (ISO/IEC 14496-12): version 1 uses 64-bit times and lengths.
      if (type === 'mvhd') {
        movieScale = dv.getUint32(body + (version === 1 ? 20 : 12));
        write(body + (version === 1 ? 24 : 16), version, seconds * movieScale);
      } else if (type === 'tkhd' && movieScale) {
        write(body + (version === 1 ? 28 : 20), version, seconds * movieScale);
      } else if (type === 'mdhd') {
        const scale = dv.getUint32(body + (version === 1 ? 20 : 12));
        write(body + (version === 1 ? 24 : 16), version, seconds * scale);
      } else if (type === 'mehd' && movieScale) {
        write(body + 4, version, seconds * movieScale);
      } else if (CONTAINER_BOXES.has(type)) {
        walk(body, p + size);
      }
      p += size;
    }
  };
  try {
    walk(0, out.byteLength);
  } catch {
    return init; // an unexpected layout: keep the original bytes
  }
  return out;
}

export function sameBytes(a, b) {
  if (a === b) return true;
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  for (let i = 0; i < a.byteLength; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** Split items at every EXT-X-DISCONTINUITY. */
function sections(items) {
  const out = [];
  for (const item of items) {
    if (!out.length || (item.segment.discontinuity && out[out.length - 1].length)) out.push([]);
    out[out.length - 1].push(item);
  }
  return out;
}

function newTransmuxer(Transmuxer, startSeconds, sink) {
  const t = new Transmuxer({
    remux: true,
    keepOriginalTimestamps: false,
    baseMediaDecodeTime: Math.round(startSeconds * ONE_SECOND_IN_TS),
  });
  t.on('data', sink);
  return t;
}

/** The MP4 init segment (codec settings) that a section produces, read from its first segment. */
function initOf(section, Transmuxer) {
  let init = null;
  const t = newTransmuxer(Transmuxer, 0, (out) => {
    if (!init && out.initSegment && out.initSegment.byteLength) init = out.initSegment;
  });
  for (const item of section) {
    t.push(item.data);
    t.flush();
    if (init) break;
  }
  return init;
}

/**
 * items: [{ data: Uint8Array, segment: { duration, discontinuity } }] in playback order.
 * Transmuxer: mux.js's mp4 Transmuxer class.
 *
 * An MP4 file stores the codec settings (resolution, profile, audio sample rate) once,
 * at the start. Inserted ads often use other settings than the main video, so a single
 * MP4 would play the ad and then break. So consecutive sections with the same settings
 * become one MP4 file, and each change of settings starts a new file.
 *
 * Returns [{ parts: Uint8Array[] (init segment first), duration }] — one entry per
 * output file — or null when the conversion lost data (for example HEVC video, which
 * mux.js cannot read).
 */
export function transmuxTsToMp4(items, Transmuxer) {
  // Pass 1: find the codec settings of every section and group equal neighbours.
  const groups = [];
  for (const section of sections(items)) {
    const init = initOf(section, Transmuxer);
    const last = groups[groups.length - 1];
    if (last && (!init || sameBytes(init, last.init))) last.sections.push(section);
    else groups.push({ init, sections: [section] });
  }

  // Pass 2: convert each group into one file. After an EXT-X-DISCONTINUITY the TS
  // timestamps restart, and mux.js only reads the start time when it first sees the
  // tracks, so each section gets its own transmuxer, placed after the previous one.
  let inputBytes = 0;
  let outputBytes = 0;
  const files = [];
  for (const group of groups) {
    const parts = [];
    let init = null;
    let elapsed = 0;
    for (const section of group.sections) {
      const t = newTransmuxer(Transmuxer, elapsed, (out) => {
        if (!init && out.initSegment && out.initSegment.byteLength) init = out.initSegment;
        if (out.data && out.data.byteLength) parts.push(new Uint8Array(out.data));
      });
      for (const item of section) {
        t.push(item.data);
        t.flush();
        elapsed += item.segment.duration || 0;
        inputBytes += item.data.byteLength;
      }
    }
    if (!init || !parts.length) continue;
    outputBytes += parts.reduce((sum, p) => sum + p.byteLength, 0);
    files.push({ parts: [setMp4Duration(init, elapsed), ...parts], duration: elapsed });
  }

  if (!files.length) return null;
  // TS packets carry about 2–10% overhead. If the MP4 is much smaller than the TS,
  // a track was dropped, so the caller keeps the TS file instead.
  if (outputBytes < inputBytes * 0.6) return null;
  return files;
}
