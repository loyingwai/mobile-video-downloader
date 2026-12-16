// Converts MPEG-TS segments into fragmented MP4 without re-encoding.
// Uses the Transmuxer class from mux.js (Apache-2.0), which supports H.264 video and AAC audio.
// The caller passes the class in: the full build bundles it, the lite build loads it
// from jsDelivr only when a conversion is needed (see src/bookmarklet/mux-*.js).

const ONE_SECOND_IN_TS = 90000;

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
    files.push({ parts: [init, ...parts], duration: elapsed });
  }

  if (!files.length) return null;
  // TS packets carry about 2–10% overhead. If the MP4 is much smaller than the TS,
  // a track was dropped, so the caller keeps the TS file instead.
  if (outputBytes < inputBytes * 0.6) return null;
  return files;
}
