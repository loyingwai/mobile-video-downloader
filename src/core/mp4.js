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
 * Converts MPEG-TS segments into regular MP4 files, one segment at a time:
 *
 *   const conv = new TsToMp4(Transmuxer, makeWriter);
 *   await conv.push({ data, segment }); // in playback order
 *   const files = await conv.finish();  // [{ blob, duration }] or null
 *
 * makeWriter(): returns a new ProgressiveWriter (see progressive.js) for each output file.
 *
 * An MP4 file stores the codec settings (resolution, profile, audio sample rate) once.
 * Inserted ads often use other settings than the main video, so a single MP4 would play
 * the ad and then break. So consecutive sections (parts between EXT-X-DISCONTINUITY tags)
 * with the same settings become one file, and each change of settings starts a new file.
 *
 * finish() returns null when the conversion lost data (for example HEVC video, which
 * mux.js cannot read); the caller then keeps the TS file.
 */
export class TsToMp4 {
  constructor(Transmuxer, makeWriter) {
    this.Transmuxer = Transmuxer;
    this.makeWriter = makeWriter;
    this.group = null; // { init, writer, elapsed, started }
    this.files = [];
    this.writers = [];
    this.transmuxer = null;
    this.outputs = [];
    this.inputBytes = 0;
    this.outputBytes = 0;
  }

  async push(item) {
    if (!this.transmuxer || item.segment.discontinuity) {
      // A new section: read its codec settings from its first segment.
      const init = initOf([item], this.Transmuxer);
      if (!this.group || (init && !sameBytes(init, this.group.init))) {
        await this.closeGroup();
        const writer = await this.makeWriter();
        this.writers.push(writer);
        this.group = { init, writer, elapsed: 0, started: false };
      }
      // After EXT-X-DISCONTINUITY the TS timestamps restart, and mux.js only reads the
      // start time when it first sees the tracks, so each section gets its own
      // transmuxer, placed after the previous section of the same file.
      this.transmuxer = newTransmuxer(this.Transmuxer, this.group.elapsed, (out) => this.outputs.push(out));
    }
    this.transmuxer.push(item.data);
    this.transmuxer.flush();
    this.inputBytes += item.data.byteLength;
    const group = this.group;
    for (const out of this.outputs.splice(0)) {
      if (!group.started && out.initSegment && out.initSegment.byteLength) {
        group.writer.start(out.initSegment);
        group.started = true;
      }
      if (group.started && out.data && out.data.byteLength) {
        this.outputBytes += out.data.byteLength;
        await group.writer.add(new Uint8Array(out.data));
      }
    }
    group.elapsed += item.segment.duration || 0;
  }

  async closeGroup() {
    const group = this.group;
    this.group = null;
    if (!group) return;
    if (!group.started || !group.writer.samples) {
      await group.writer.discard();
      return;
    }
    const blob = await group.writer.finish('video/mp4');
    this.files.push({ blob, duration: group.elapsed });
  }

  async finish() {
    await this.closeGroup();
    // TS packets carry about 2–10% overhead. If the MP4 is much smaller than the TS,
    // a track was dropped, so the caller keeps the TS file instead.
    if (!this.files.length || this.outputBytes < this.inputBytes * 0.6) {
      await this.discard();
      return null;
    }
    return this.files;
  }

  /** Deletes every file this conversion wrote, for example after an error. */
  async discard() {
    for (const w of this.writers) await w.discard();
    this.files = [];
  }
}
