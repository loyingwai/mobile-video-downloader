// Converts MPEG-TS segments into one fragmented MP4 without re-encoding.
// Uses the Transmuxer class from mux.js (Apache-2.0), which supports H.264 video and AAC audio.
// The caller passes the class in: the full build bundles it, the lite build loads it
// from jsDelivr only when a conversion is needed (see src/bookmarklet/mux-*.js).

const ONE_SECOND_IN_TS = 90000;

/**
 * items: [{ data: Uint8Array, segment: { duration, discontinuity } }] in playback order.
 * Transmuxer: mux.js's mp4 Transmuxer class.
 * Returns an array of Uint8Array parts (init segment first), or null when the
 * conversion lost data (for example HEVC video, which mux.js cannot read).
 */
export function transmuxTsToMp4(items, Transmuxer) {
  const parts = [];
  let init = null;
  let transmuxer = null;

  // After an EXT-X-DISCONTINUITY (for example an inserted ad), the timestamps in the
  // TS restart. mux.js only reads the start time when it first sees the tracks, so a
  // new transmuxer starts each section, placed right after the previous section.
  const startSection = (startSeconds) => {
    transmuxer = new Transmuxer({
      remux: true,
      keepOriginalTimestamps: false,
      baseMediaDecodeTime: Math.round(startSeconds * ONE_SECOND_IN_TS),
    });
    transmuxer.on('data', (out) => {
      if (!init && out.initSegment && out.initSegment.byteLength) init = out.initSegment;
      if (out.data && out.data.byteLength) parts.push(new Uint8Array(out.data));
    });
  };

  let elapsed = 0;
  let inputBytes = 0;
  startSection(0);
  for (const item of items) {
    if (item.segment.discontinuity && elapsed > 0) startSection(elapsed);
    transmuxer.push(item.data);
    transmuxer.flush();
    elapsed += item.segment.duration || 0;
    inputBytes += item.data.byteLength;
  }

  if (!init || !parts.length) return null;
  const outputBytes = parts.reduce((sum, p) => sum + p.byteLength, 0);
  // TS packets carry about 2–10% overhead. If the MP4 is much smaller than the TS,
  // a track was dropped, so the caller keeps the TS file instead.
  if (outputBytes < inputBytes * 0.6) return null;
  return [init, ...parts];
}
