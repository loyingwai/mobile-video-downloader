import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePlaylist, buildIv, guessContainer, detectDrm } from '../src/core/m3u8.js';
import { MediaDownloader, assemble } from '../src/core/engine.js';
import { classify, fileTypeFor } from '../src/bookmarklet/detect.js';

const MASTER = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="aud",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360,CODECS="avc1.4d401e,mp4a.40.2",AUDIO="aud"
low/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720,FRAME-RATE=29.970
https://cdn.example.com/high/index.m3u8?token=a,b
`;

test('parses a master playlist and sorts variants by bandwidth', () => {
  const p = parsePlaylist(MASTER, 'https://example.com/video/master.m3u8');
  assert.equal(p.type, 'master');
  assert.equal(p.variants.length, 2);
  assert.equal(p.variants[0].height, 720);
  assert.equal(p.variants[0].uri, 'https://cdn.example.com/high/index.m3u8?token=a,b');
  assert.equal(p.variants[1].uri, 'https://example.com/video/low/index.m3u8');
  assert.equal(p.variants[1].codecs, 'avc1.4d401e,mp4a.40.2');
  assert.equal(p.variants[1].audioGroup, 'aud');
  assert.equal(p.audio[0].uri, 'https://example.com/video/audio/en.m3u8');
  assert.equal(p.audio[0].isDefault, true);
  assert.equal(p.drm, null);
});

const MEDIA = `#EXTM3U
#EXT-X-VERSION:3
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:6.0,
seg100.ts
#EXTINF:6.0,
seg101.ts
#EXT-X-DISCONTINUITY
#EXT-X-KEY:METHOD=AES-128,URI="key2.bin",IV=0x000000000000000000000000000000FF
#EXTINF:4.5,
seg102.ts
#EXT-X-KEY:METHOD=NONE
#EXTINF:2,
seg103.ts
#EXT-X-ENDLIST
`;

test('parses a media playlist with keys, sequence numbers and discontinuities', () => {
  const p = parsePlaylist(MEDIA, 'https://example.com/v/index.m3u8');
  assert.equal(p.type, 'media');
  assert.equal(p.segments.length, 4);
  assert.equal(p.endList, true);
  assert.equal(p.totalDuration, 18.5);
  assert.deepEqual(
    p.segments.map((s) => s.seq),
    [100, 101, 102, 103],
  );
  assert.equal(p.segments[0].key.uri, 'https://example.com/v/key.bin');
  assert.equal(p.segments[2].key.iv, '0x000000000000000000000000000000FF');
  assert.equal(p.segments[2].discontinuity, true);
  assert.equal(p.segments[3].key, null);
  assert.equal(guessContainer(p), 'ts');
  assert.equal(p.drm, null);
});

test('detects DRM keys', () => {
  assert.match(detectDrm({ METHOD: 'SAMPLE-AES', KEYFORMAT: 'com.apple.streamingkeydelivery' }), /SAMPLE-AES/);
  assert.match(detectDrm({ METHOD: 'AES-128', KEYFORMAT: 'urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed' }), /urn:uuid/);
  assert.equal(detectDrm({ METHOD: 'AES-128' }), null);
  const p = parsePlaylist(
    '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://x",KEYFORMAT="com.apple.streamingkeydelivery"\n#EXTINF:4,\na.ts\n',
    'https://e.com/a.m3u8',
  );
  assert.ok(p.drm);
});

test('parses fMP4 maps and byte ranges', () => {
  const p = parsePlaylist(
    `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="main.mp4",BYTERANGE="720@0"
#EXTINF:4,
#EXT-X-BYTERANGE:1000@720
main.mp4
#EXTINF:4,
#EXT-X-BYTERANGE:2000
main.mp4
`,
    'https://e.com/x/play.m3u8',
  );
  assert.equal(guessContainer(p), 'fmp4');
  assert.deepEqual(p.segments[0].map.byterange, { length: 720, offset: 0 });
  assert.deepEqual(p.segments[0].byterange, { length: 1000, offset: 720 });
  assert.deepEqual(p.segments[1].byterange, { length: 2000, offset: 1720 });
  assert.equal(p.endList, false);
});

test('builds AES IVs from the sequence number or the IV attribute', () => {
  assert.deepEqual([...buildIv(null, 258)].slice(-2), [1, 2]);
  assert.equal(buildIv(null, 258)[0], 0);
  const iv = buildIv('0x0102', 0);
  assert.deepEqual([...iv.slice(-2)], [1, 2]);
});

test('rejects text that is not a playlist', () => {
  assert.throws(() => parsePlaylist('<html></html>', 'https://e.com/'));
});

test('downloads, decrypts and assembles AES-128 segments in order', async () => {
  const keyBytes = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt']);
  const plain = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5, 6, 7]), new Uint8Array(40).fill(9)];
  const files = new Map([['https://e.com/key.bin', keyBytes]]);
  for (let i = 0; i < plain.length; i++) {
    const iv = buildIv(null, 10 + i);
    files.set(`https://e.com/s${i}.aac`, new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, plain[i])));
  }
  const media = parsePlaylist(
    `#EXTM3U
#EXT-X-TARGETDURATION:2
#EXT-X-MEDIA-SEQUENCE:10
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:2,
s0.aac
#EXTINF:2,
s1.aac
#EXTINF:2,
s2.aac
#EXT-X-ENDLIST`,
    'https://e.com/a.m3u8',
  );
  let calls = 0;
  const fetcher = async (url) => {
    calls++;
    // Answer out of order to check that the engine sorts the segments.
    await new Promise((r) => setTimeout(r, url.includes('s0') ? 30 : 1));
    const body = files.get(url);
    return new Response(body, { status: 200 });
  };
  const progress = [];
  const dl = new MediaDownloader({ fetcher, playlistUrl: 'https://e.com/a.m3u8', media, concurrency: 3, onProgress: (p) => progress.push(p) });
  const result = await dl.download();
  const [out] = await assemble(result);
  assert.equal(out.ext, 'aac');
  const bytes = new Uint8Array(await out.blob.arrayBuffer());
  assert.deepEqual([...bytes], [...plain[0], ...plain[1], ...plain[2]]);
  assert.equal(calls, 4); // 3 segments + 1 key (the key is cached)
  assert.equal(progress.at(-1).done, 3);
});

test('retries a failed segment', async () => {
  const media = parsePlaylist('#EXTM3U\n#EXTINF:1,\na.mp3\n#EXT-X-ENDLIST', 'https://e.com/p.m3u8');
  let tries = 0;
  const fetcher = async () => {
    tries++;
    if (tries < 2) throw new TypeError('network error');
    return new Response(new Uint8Array([7]));
  };
  const dl = new MediaDownloader({ fetcher, playlistUrl: 'https://e.com/p.m3u8', media, retries: 2 });
  const [out] = await assemble(await dl.download());
  assert.equal(out.ext, 'mp3');
  assert.equal(tries, 2);
});

test('detects MKV files and names them .mkv', () => {
  assert.equal(classify('https://e.com/movie.mkv?token=1'), 'file');
  assert.equal(classify('https://e.com/movie.MKV'), 'file');
  assert.deepEqual(fileTypeFor('https://e.com/movie.mkv', 'application/octet-stream'), { ext: 'mkv', mime: 'video/x-matroska' });
  assert.deepEqual(fileTypeFor('https://e.com/play?id=3', 'video/x-matroska'), { ext: 'mkv', mime: 'video/x-matroska' });
  assert.deepEqual(fileTypeFor('https://e.com/play?id=3', 'video/webm; codecs=vp9'), { ext: 'webm', mime: 'video/webm' });
  assert.deepEqual(fileTypeFor('https://e.com/clip.mp4', null), { ext: 'mp4', mime: 'video/mp4' });
  assert.deepEqual(fileTypeFor('https://e.com/play?id=3', ''), { ext: 'mp4', mime: 'video/mp4' });
});

test('fMP4: a new init segment with other bytes starts a new file', async () => {
  const seg = (d, disc = false) => ({ duration: d, discontinuity: disc });
  const initA = { id: 'a', data: new Uint8Array([1, 1]) };
  const initA2 = { id: 'a2', data: new Uint8Array([1, 1]) }; // same bytes, other URL
  const initB = { id: 'b', data: new Uint8Array([2, 2, 2]) };
  const items = [
    { init: initA, data: new Uint8Array([10]), segment: seg(2) },
    { init: initA2, data: new Uint8Array([11]), segment: seg(2, true) },
    { init: initB, data: new Uint8Array([20]), segment: seg(4, true) },
  ];
  // Store the items the way MediaDownloader does: one Blob plus the position of each segment.
  let offset = 0;
  const entries = items.map((i) => {
    const e = { offset, length: i.data.byteLength, segment: i.segment, init: i.init };
    offset += i.data.byteLength;
    return e;
  });
  const store = { blob: new Blob(items.map((i) => i.data)), entries, remove: async () => {} };
  const logs = [];
  // These fake fragments have no moof box, so the tool keeps them as a fragmented MP4 and says why.
  const files = await assemble({ store, container: 'fmp4' }, { onLog: (m) => logs.push(m) });
  assert.match(logs.join(), /跳轉索引/);
  assert.equal(files.length, 2);
  assert.deepEqual([...new Uint8Array(await files[0].blob.arrayBuffer())], [1, 1, 10, 11]);
  assert.deepEqual([...new Uint8Array(await files[1].blob.arrayBuffer())], [2, 2, 2, 20]);
  assert.equal(files[0].duration, 4);
  assert.equal(files[1].duration, 4);
});

test('writes the real length into the MP4 headers instead of "unknown"', async () => {
  const { setMp4Duration } = await import('../src/core/mp4.js');
  // Build a minimal moov: mvhd v0 (timescale 90000), one trak with tkhd v0 and mdhd v1 (48000).
  const box = (type, ...parts) => {
    const body = parts.reduce((a, b) => new Uint8Array([...a, ...b]), new Uint8Array());
    const out = new Uint8Array(8 + body.length);
    new DataView(out.buffer).setUint32(0, out.length);
    out.set([...type].map((c) => c.charCodeAt(0)), 4);
    out.set(body, 8);
    return out;
  };
  const u32 = (n) => { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n); return b; };
  const u64 = (n) => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n)); return b; };
  const mvhd = box('mvhd', u32(0), u32(0), u32(0), u32(90000), u32(0xffffffff), new Uint8Array(80));
  const tkhd = box('tkhd', u32(0), u32(0), u32(0), u32(1), u32(0), u32(0xffffffff), new Uint8Array(60));
  const mdhd = box('mdhd', u32(0x01000000), u64(0), u64(0), u32(48000), u64(0xffffffff), u32(0));
  const init = box('moov', mvhd, box('trak', tkhd, box('mdia', mdhd)));
  const out = setMp4Duration(init, 2220.5); // 37 minutes 0.5 seconds
  const dv = new DataView(out.buffer, out.byteOffset);
  const mvhdAt = 8, tkhdAt = mvhdAt + mvhd.length + 8, mdhdAt = tkhdAt + tkhd.length + 8;
  assert.equal(dv.getUint32(mvhdAt + 8 + 16), 2220.5 * 90000);
  assert.equal(dv.getUint32(tkhdAt + 8 + 20), 2220.5 * 90000);
  assert.equal(Number(dv.getBigUint64(mdhdAt + 8 + 24)), 2220.5 * 48000);
  assert.equal(new DataView(init.buffer).getUint32(mvhdAt + 8 + 16), 0xffffffff); // the original is unchanged
});
