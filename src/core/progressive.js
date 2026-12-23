// Rewrites a fragmented MP4 (an init segment, then many moof + mdat fragments) as a
// regular MP4: one moov with a complete sample index, then one mdat.
//
// Why: a fragmented MP4 has no index at the start of the file, so some players (for
// example MX Player and Android's built-in MediaExtractor) can play it but cannot jump
// to a chosen time. A regular MP4 lists the size, time and keyframe flag of every sample
// in moov, so every player can seek.
//
// The sample data is written to a spool (see spool.js) fragment by fragment, so the
// whole video never has to be in memory.

const TKHD_DURATION = [20, 28]; // byte offset in the box body for version 0 / version 1
const HEADER_DURATION = [16, 24]; // mvhd and mdhd
const HEADER_TIMESCALE = [12, 20];

function fourcc(buf, p) {
  return String.fromCharCode(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
}

function view(buf) {
  return new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
}

/** Lists the boxes between start and end: { type, start, body, end }. */
function children(buf, start = 0, end = buf.byteLength) {
  const dv = view(buf);
  const out = [];
  let p = start;
  while (p + 8 <= end) {
    let size = dv.getUint32(p);
    let header = 8;
    if (size === 1) {
      size = Number(dv.getBigUint64(p + 8));
      header = 16;
    } else if (size === 0) size = end - p;
    if (size < header || p + size > end) throw new Error(`broken ${fourcc(buf, p + 4)} box`);
    out.push({ type: fourcc(buf, p + 4), start: p, body: p + header, end: p + size });
    p += size;
  }
  return out;
}

const find = (list, type) => list.find((b) => b.type === type);

function readTime(dv, at, version) {
  return version === 1 ? Number(dv.getBigUint64(at)) : dv.getUint32(at);
}

// ---------- writing boxes ----------

function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.byteLength;
  }
  return out;
}

function box(type, ...parts) {
  const body = concat(parts);
  const out = new Uint8Array(8 + body.byteLength);
  view(out).setUint32(0, out.byteLength);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(body, 8);
  return out;
}

function fullBox(type, version, flags, ...parts) {
  return box(type, u32((version << 24) | flags), ...parts);
}

function u32(n) {
  const b = new Uint8Array(4);
  view(b).setUint32(0, n >>> 0);
  return b;
}

function u64(n) {
  const b = new Uint8Array(8);
  view(b).setBigUint64(0, BigInt(n));
  return b;
}

function i32(n) {
  const b = new Uint8Array(4);
  view(b).setInt32(0, n);
  return b;
}

function ascii(s) {
  return Uint8Array.from(s, (c) => c.charCodeAt(0));
}

function u32Table(values) {
  const out = new Uint8Array(values.length * 4);
  const dv = view(out);
  values.forEach((v, i) => dv.setUint32(i * 4, v >>> 0));
  return out;
}

/** Copy of a box with its duration field replaced. */
function withDuration(buf, b, offsets, value) {
  const out = buf.slice(b.start, b.end);
  const version = out[b.body - b.start];
  const at = b.body - b.start + offsets[version === 1 ? 1 : 0];
  if (version === 1) view(out).setBigUint64(at, BigInt(Math.round(value)));
  else view(out).setUint32(at, Math.min(Math.round(value), 0xfffffffe));
  return out;
}

// ---------- reading the init segment ----------

function readInit(init) {
  const dv = view(init);
  const moov = find(children(init), 'moov');
  if (!moov) throw new Error('no moov box');
  const moovKids = children(init, moov.body, moov.end);
  const mvhd = find(moovKids, 'mvhd');
  const mvhdVersion = init[mvhd.body];
  const movieScale = dv.getUint32(mvhd.body + HEADER_TIMESCALE[mvhdVersion === 1 ? 1 : 0]);

  const trex = new Map();
  const mvex = find(moovKids, 'mvex');
  if (mvex) {
    for (const b of children(init, mvex.body, mvex.end)) {
      if (b.type !== 'trex') continue;
      trex.set(dv.getUint32(b.body + 4), {
        sdi: dv.getUint32(b.body + 8),
        duration: dv.getUint32(b.body + 12),
        size: dv.getUint32(b.body + 16),
        flags: dv.getUint32(b.body + 20),
      });
    }
  }

  const tracks = new Map();
  for (const trak of moovKids.filter((b) => b.type === 'trak')) {
    const trakKids = children(init, trak.body, trak.end);
    const tkhd = find(trakKids, 'tkhd');
    const id = dv.getUint32(tkhd.body + (init[tkhd.body] === 1 ? 20 : 12));
    const mdia = find(trakKids, 'mdia');
    const mdiaKids = children(init, mdia.body, mdia.end);
    const mdhd = find(mdiaKids, 'mdhd');
    const timescale = dv.getUint32(mdhd.body + HEADER_TIMESCALE[init[mdhd.body] === 1 ? 1 : 0]);
    const minf = find(mdiaKids, 'minf');
    const minfKids = children(init, minf.body, minf.end);
    const stbl = find(minfKids, 'stbl');
    const stsd = find(children(init, stbl.body, stbl.end), 'stsd');
    if (!stsd) throw new Error('no stsd box');
    tracks.set(id, {
      id,
      timescale,
      defaults: trex.get(id) || { sdi: 1, duration: 0, size: 0, flags: 0 },
      boxes: { trakKids, tkhd, mdia, mdiaKids, mdhd, minf, minfKids, stsd },
      // Filled from the fragments:
      sizes: [],
      durations: [],
      ctos: [],
      sync: [],
      chunks: [], // { data: Uint8Array, samples, sdi }
      firstTime: null,
      nextTime: null,
    });
  }
  return { moovKids, mvhd, movieScale, tracks };
}

// ---------- reading the fragments ----------

function readFragment(buf, moof, tracks) {
  const dv = view(buf);
  let previousTrafEnd = moof.start;
  for (const traf of children(buf, moof.body, moof.end).filter((b) => b.type === 'traf')) {
    const kids = children(buf, traf.body, traf.end);
    const tfhd = find(kids, 'tfhd');
    const tfhdFlags = dv.getUint32(tfhd.body) & 0xffffff;
    const track = tracks.get(dv.getUint32(tfhd.body + 4));
    if (!track) throw new Error('fragment for an unknown track');
    let p = tfhd.body + 8;
    let base;
    if (tfhdFlags & 0x1) {
      // An absolute offset into the whole file; the parts are read one by one, so this is not handled.
      throw new Error('absolute base-data-offset');
    }
    const d = { ...track.defaults };
    if (tfhdFlags & 0x2) { d.sdi = dv.getUint32(p); p += 4; }
    if (tfhdFlags & 0x8) { d.duration = dv.getUint32(p); p += 4; }
    if (tfhdFlags & 0x10) { d.size = dv.getUint32(p); p += 4; }
    if (tfhdFlags & 0x20) { d.flags = dv.getUint32(p); p += 4; }
    base = tfhdFlags & 0x20000 ? moof.start : previousTrafEnd;

    const tfdt = find(kids, 'tfdt');
    if (tfdt) {
      const time = readTime(dv, tfdt.body + 4, buf[tfdt.body]);
      if (track.firstTime === null) track.firstTime = time;
      // Close a gap or an overlap between fragments by changing the length of the previous sample.
      else if (track.durations.length && time !== track.nextTime) {
        const last = track.durations.length - 1;
        const fixed = track.durations[last] + (time - track.nextTime);
        if (fixed > 0) {
          track.durations[last] = fixed;
          track.nextTime = time;
        }
      }
      if (track.nextTime === null) track.nextTime = time;
    } else if (track.firstTime === null) {
      track.firstTime = 0;
      track.nextTime = 0;
    }

    let dataPos = base;
    for (const trun of kids.filter((b) => b.type === 'trun')) {
      const version = buf[trun.body];
      const flags = dv.getUint32(trun.body) & 0xffffff;
      const count = dv.getUint32(trun.body + 4);
      let q = trun.body + 8;
      if (flags & 0x1) { dataPos = base + dv.getInt32(q); q += 4; }
      let firstFlags = null;
      if (flags & 0x4) { firstFlags = dv.getUint32(q); q += 4; }
      let runBytes = 0;
      for (let i = 0; i < count; i++) {
        let duration = d.duration;
        let size = d.size;
        let sampleFlags = i === 0 && firstFlags !== null ? firstFlags : d.flags;
        let cto = 0;
        if (flags & 0x100) { duration = dv.getUint32(q); q += 4; }
        if (flags & 0x200) { size = dv.getUint32(q); q += 4; }
        if (flags & 0x400) { sampleFlags = dv.getUint32(q); q += 4; }
        if (flags & 0x800) { cto = version === 1 ? dv.getInt32(q) : dv.getUint32(q); q += 4; }
        track.sizes.push(size);
        track.durations.push(duration);
        track.ctos.push(cto);
        track.sync.push(!(sampleFlags & 0x10000));
        track.nextTime += duration;
        runBytes += size;
      }
      if (dataPos < 0 || dataPos + runBytes > buf.byteLength) throw new Error('sample data outside its part');
      if (count) track.chunks.push({ data: buf.subarray(dataPos, dataPos + runBytes), samples: count, sdi: d.sdi });
      dataPos += runBytes;
    }
    previousTrafEnd = dataPos;
  }
}

// ---------- writing the regular MP4 ----------

function runLength(values) {
  const out = [];
  for (const v of values) {
    const last = out[out.length - 1];
    if (last && last[1] === v) last[0]++;
    else out.push([1, v]);
  }
  return out;
}

function sampleTable(track, chunkOffsets, useCo64) {
  const stts = runLength(track.durations);
  const parts = [
    track.raw.stsd,
    fullBox('stts', 0, 0, u32(stts.length), u32Table(stts.flat())),
  ];
  if (track.ctos.some((c) => c !== 0)) {
    const ctts = runLength(track.ctos);
    const negative = track.ctos.some((c) => c < 0);
    parts.push(fullBox('ctts', negative ? 1 : 0, 0, u32(ctts.length), concat(ctts.map(([n, c]) => concat([u32(n), negative ? i32(c) : u32(c)])))));
  }
  if (track.sync.some((s) => !s)) {
    const syncNumbers = [];
    track.sync.forEach((s, i) => s && syncNumbers.push(i + 1));
    parts.push(fullBox('stss', 0, 0, u32(syncNumbers.length), u32Table(syncNumbers)));
  }
  const stsc = [];
  track.chunks.forEach((c, i) => {
    const last = stsc[stsc.length - 1];
    if (!last || last[1] !== c.samples || last[2] !== c.sdi) stsc.push([i + 1, c.samples, c.sdi]);
  });
  parts.push(fullBox('stsc', 0, 0, u32(stsc.length), u32Table(stsc.flat())));
  const sameSize = track.sizes.every((s) => s === track.sizes[0]);
  parts.push(
    sameSize
      ? fullBox('stsz', 0, 0, u32(track.sizes[0] || 0), u32(track.sizes.length))
      : fullBox('stsz', 0, 0, u32(0), u32(track.sizes.length), u32Table(track.sizes)),
  );
  parts.push(
    useCo64
      ? fullBox('co64', 0, 0, u32(chunkOffsets.length), concat(chunkOffsets.map(u64)))
      : fullBox('stco', 0, 0, u32(chunkOffsets.length), u32Table(chunkOffsets)),
  );
  return box('stbl', ...parts);
}

function buildMoov(init, info, offsetsByTrack, useCo64) {
  const { moovKids, mvhd, movieScale, tracks } = info;
  const all = [...tracks.values()].filter((t) => t.sizes.length);
  // When tracks start at different times (for example audio starts 0.02 s after video),
  // an edit list delays the later track so that sound and picture stay in sync.
  const startOf = (t) => {
    const firstCtos = t.ctos.slice(0, 100);
    t.mediaStart = Math.min(...firstCtos);
    return (t.firstTime + t.mediaStart) / t.timescale;
  };
  const globalStart = Math.min(...all.map(startOf));

  let movieDuration = 0;
  const traks = all.map((t) => {
    const mediaUnits = t.durations.reduce((a, b) => a + b, 0);
    const delay = (t.firstTime + t.mediaStart) / t.timescale - globalStart;
    const playSeconds = (mediaUnits - t.mediaStart) / t.timescale;
    const trackSeconds = playSeconds + delay;
    movieDuration = Math.max(movieDuration, trackSeconds);

    const b = t.boxes;
    const stbl = sampleTable(t, offsetsByTrack.get(t.id), useCo64);
    const minf = box('minf', ...b.minfKids.filter((k) => k.type !== 'stbl').map((k) => init.slice(k.start, k.end)), stbl);
    const mdia = box(
      'mdia',
      ...b.mdiaKids.map((k) =>
        k.type === 'mdhd' ? withDuration(init, k, HEADER_DURATION, mediaUnits) : k.type === 'minf' ? minf : init.slice(k.start, k.end),
      ),
    );
    const edits = [];
    if (delay > 0.001) edits.push(concat([u32(Math.round(delay * movieScale)), i32(-1), u32(0x00010000)]));
    if (edits.length || t.mediaStart !== 0) edits.push(concat([u32(Math.round(playSeconds * movieScale)), i32(t.mediaStart), u32(0x00010000)]));
    const edts = edits.length ? [box('edts', fullBox('elst', 0, 0, u32(edits.length), ...edits))] : [];
    return box(
      'trak',
      ...b.trakKids
        .filter((k) => k.type !== 'edts')
        .flatMap((k) =>
          k.type === 'tkhd'
            ? [withDuration(init, k, TKHD_DURATION, trackSeconds * movieScale), ...edts]
            : k.type === 'mdia'
              ? [mdia]
              : [init.slice(k.start, k.end)],
        ),
    );
  });

  // Keep the other moov children (for example udta), but drop mvex: it marks the file as fragmented.
  const others = moovKids.filter((k) => !['mvhd', 'trak', 'mvex'].includes(k.type)).map((k) => init.slice(k.start, k.end));
  return box('moov', withDuration(init, mvhd, HEADER_DURATION, movieDuration * movieScale), ...traks, ...others);
}

/**
 * Writes a regular MP4 piece by piece: the sample data goes into a spool as each
 * fragment arrives, and the index (moov) is written last, after the data.
 * A moov at the end is valid MP4; players on a phone read the local file's end at once.
 *
 *   const w = new ProgressiveWriter(spool);
 *   w.start(initSegment);
 *   await w.add(fragmentBytes); // moof + mdat pairs, any number of times
 *   const blob = await w.finish('video/mp4');
 *
 * add() throws when the fragments have a layout this code does not handle.
 */
export class ProgressiveWriter {
  constructor(spool) {
    this.spool = spool;
    this.info = null;
    this.init = null;
    this.dataBytes = 0;
  }

  start(init) {
    this.init = init;
    this.info = readInit(init);
    for (const t of this.info.tracks.values()) t.raw = { stsd: init.slice(t.boxes.stsd.start, t.boxes.stsd.end) };
  }

  async add(part) {
    if (!this.info) throw new Error('no init segment');
    for (const b of children(part)) {
      if (b.type !== 'moof') continue;
      const before = new Map([...this.info.tracks.values()].map((t) => [t.id, t.chunks.length]));
      readFragment(part, b, this.info.tracks);
      for (const t of this.info.tracks.values()) {
        for (let i = before.get(t.id); i < t.chunks.length; i++) {
          const chunk = t.chunks[i];
          chunk.offset = this.dataBytes; // position inside the mdat payload
          await this.spool.append(chunk.data);
          this.dataBytes += chunk.data.byteLength;
          chunk.data = null; // the bytes are in the spool now
        }
      }
    }
  }

  get samples() {
    return this.info ? [...this.info.tracks.values()].reduce((n, t) => n + t.sizes.length, 0) : 0;
  }

  async finish(type) {
    if (!this.samples) throw new Error('no samples');
    const ftyp = box('ftyp', ascii('isom'), u32(512), ascii('isom'), ascii('iso2'), ascii('avc1'), ascii('mp41'));
    // Always a 64-bit mdat header, so the size can be any value.
    const mdat = new Uint8Array(16);
    const dv = view(mdat);
    dv.setUint32(0, 1);
    mdat.set(ascii('mdat'), 4);
    dv.setBigUint64(8, BigInt(this.dataBytes + 16));
    const base = ftyp.byteLength + 16;
    const useCo64 = base + this.dataBytes > 0xffffffff;
    const offsets = new Map([...this.info.tracks.values()].map((t) => [t.id, t.chunks.map((c) => base + c.offset)]));
    const moov = buildMoov(this.init, this.info, offsets, useCo64);
    const payload = await this.spool.close();
    return new Blob([ftyp, mdat, payload, moov], { type });
  }

  async discard() {
    await this.spool.remove();
  }
}
