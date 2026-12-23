// A spool collects the bytes of one file piece by piece and returns them as a Blob.
//
// Why: a 40-minute video is often 500 MB to 1 GB. Kept in the tab's memory, it needs
// two or three copies at once (downloaded segments, the converted MP4 and the final Blob),
// so Android can close the tab or Chrome can fail to save the file. The disk spool writes
// every piece into the browser's private storage for the page (the origin private file
// system, OPFS) as soon as it arrives, and the returned File is read from disk.
//
// The memory spool is the fallback, for example in an incognito tab, where the private
// storage is small. It still hands its pieces to the browser as Blobs every 16 MB, so the
// tab's own memory holds at most about 16 MB of a file at a time.

const PREFIX = 'vdl-';
const MEMORY_BATCH = 16 * 1024 * 1024;

export class MemorySpool {
  constructor(type = '') {
    this.type = type;
    this.blobs = [];
    this.pending = [];
    this.pendingBytes = 0;
    this.size = 0;
    this.onDisk = false;
  }

  async append(data) {
    this.pending.push(data);
    this.pendingBytes += data.byteLength;
    this.size += data.byteLength;
    if (this.pendingBytes >= MEMORY_BATCH) this.flushPending();
  }

  flushPending() {
    if (!this.pending.length) return;
    this.blobs.push(new Blob(this.pending));
    this.pending = [];
    this.pendingBytes = 0;
  }

  async close() {
    this.flushPending();
    return new Blob(this.blobs, { type: this.type });
  }

  async remove() {
    this.blobs = [];
    this.pending = [];
  }
}

export class DiskSpool {
  static async create(type = '', label = 'part') {
    const dir = await navigator.storage.getDirectory();
    const name = `${PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}-${label}`;
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    return new DiskSpool(dir, name, handle, writable, type);
  }

  constructor(dir, name, handle, writable, type) {
    this.dir = dir;
    this.name = name;
    this.handle = handle;
    this.writable = writable;
    this.type = type;
    this.size = 0;
    this.onDisk = true;
  }

  async append(data) {
    try {
      await this.writable.write(data);
    } catch (err) {
      throw new Error(
        err && err.name === 'QuotaExceededError'
          ? '手機的儲存空間不足，或者 Chrome 只准許這個網站用很少空間（例如在無痕分頁），所以工具未能暫存影片'
          : `工具未能把影片暫存到手機（${err && err.message ? err.message : err}）`,
      );
    }
    this.size += data.byteLength;
  }

  async close() {
    await this.writable.close();
    this.writable = null;
    const file = await this.handle.getFile();
    // Give the File the right type without copying it: a Blob made of a File refers to the file on disk.
    return new Blob([file], { type: this.type });
  }

  async remove() {
    try {
      if (this.writable) await this.writable.abort();
    } catch {}
    try {
      await this.dir.removeEntry(this.name);
    } catch {}
  }
}

/**
 * Decides once per download whether pieces go to disk or memory.
 * expectedBytes: the estimated size of the download (null when unknown, for example a live stream).
 * Returns { makeSpool(type, label), onDisk, reason }.
 */
export async function chooseSpools(expectedBytes, onLog = () => {}) {
  const memory = (reason) => ({ makeSpool: async (type) => new MemorySpool(type), onDisk: false, reason });
  if (!navigator.storage || !navigator.storage.getDirectory) return memory('這個瀏覽器不支援暫存檔案');
  try {
    const { quota = 0, usage = 0 } = (await navigator.storage.estimate?.()) || {};
    // The download and the converted MP4 exist on disk at the same time for a moment.
    const need = expectedBytes ? expectedBytes * 2.2 : 500 * 1024 * 1024;
    if (quota && quota - usage < need) {
      return memory(`Chrome 只准許這個網站暫存 ${Math.round((quota - usage) / 1048576)} MB（例如在無痕分頁），不夠暫存這條影片`);
    }
    const probe = await DiskSpool.create('', 'probe');
    await probe.remove();
  } catch (err) {
    return memory(`工具未能使用手機的暫存空間（${err && err.message ? err.message : err}）`);
  }
  const spools = [];
  return {
    onDisk: true,
    makeSpool: async (type, label) => {
      try {
        const spool = await DiskSpool.create(type, label);
        spools.push(spool);
        return spool;
      } catch (err) {
        onLog(`工具未能建立暫存檔（${err.message}），所以改為把這個檔案放在記憶體。`);
        return new MemorySpool(type);
      }
    },
  };
}

/**
 * Deletes the tool's temporary files in this site's private storage, except the names in keep.
 * Files are left behind when a tab closes before the panel does, so the next download cleans up.
 */
export async function removeSpools(keep = new Set()) {
  try {
    const dir = await navigator.storage.getDirectory();
    for await (const name of dir.keys()) {
      if (name.startsWith(PREFIX) && !keep.has(name)) {
        try {
          await dir.removeEntry(name);
        } catch {}
      }
    }
  } catch {}
}
