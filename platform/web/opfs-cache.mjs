// This directory contains only replaceable range data. Keep saves elsewhere.
const directoryName = 'wa2-pak-ranges-v1';
const filenamePattern = /^([a-f0-9]{64})\.(\d+)\.(\d+)\.(\d+)\.([a-f0-9]{64})$/;
const pageSize = 16 * 1024;
const localReadAhead = 512 * 1024;
const digestSize = 32;

function indexSize(length) {
  return length <= pageSize ? 0 : Math.ceil(length / pageSize) * digestSize;
}

async function sha256(bytes) {
  return new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
}

function hex(bytes) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function objectKey(identity) {
  return hex(await sha256(new TextEncoder().encode(identity)));
}

async function makeIndex(bytes) {
  const index = new Uint8Array(indexSize(bytes.length));
  for (let offset = 0; index.length && offset < bytes.length; offset += pageSize) {
    const page = bytes.subarray(offset, offset + pageSize);
    index.set(await sha256(page), offset / pageSize * digestSize);
  }
  return { index, hash: hex(await sha256(index.length ? index : bytes)) };
}

async function listRanges(directory, signal) {
  const entries = [];
  for await (const name of directory.keys()) {
    signal?.throwIfAborted();
    const match = filenamePattern.exec(name);
    if (!match) continue;
    const [, key, from, to, created, hash] = match;
    const start = Number(from), end = Number(to), time = Number(created);
    if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && end > start &&
        Number.isSafeInteger(time)) {
      const length = end - start;
      entries.push({ name, key, start, end, time, hash, size: length + indexSize(length) });
    }
  }
  return entries;
}

// The name authenticates a single page directly, or the table of hashes
// preceding a longer payload. Read and hash only pages intersecting the query.
async function verifiedBytes(directory, entry, from, to, signal) {
  signal?.throwIfAborted();
  const file = await (await directory.getFileHandle(entry.name)).getFile();
  if (file.size !== entry.size) return null;
  const length = entry.end - entry.start;
  const header = indexSize(length);
  let index;
  if (header) {
    index = new Uint8Array(await file.slice(0, header).arrayBuffer());
    if (index.length !== header || hex(await sha256(index)) !== entry.hash) return null;
  }
  const relative = from - entry.start;
  const firstPage = Math.floor(relative / pageSize);
  const first = firstPage * pageSize;
  const last = Math.min(length, Math.ceil((to - entry.start) / pageSize) * pageSize);
  const bytes = new Uint8Array(await file.slice(header + first, header + last).arrayBuffer());
  if (bytes.length !== last - first) return null;
  for (let offset = 0; offset < bytes.length; offset += pageSize) {
    signal?.throwIfAborted();
    const actual = await sha256(bytes.subarray(offset, offset + pageSize));
    if (index) {
      const indexOffset = (firstPage + offset / pageSize) * digestSize;
      if (!actual.every((value, i) => value === index[indexOffset + i])) return null;
    } else if (hex(actual) !== entry.hash) {
      return null;
    }
  }
  return bytes.subarray(relative - first, relative - first + to - from);
}

export class OpfsRangeCache {
  #directory;
  #locks;
  #maxBytes;
  #maxEntries;

  constructor({ maxBytes = 128 * 1024 * 1024, maxEntries = 1024,
    storage = globalThis.navigator?.storage, locks = globalThis.navigator?.locks } = {}) {
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 ||
        !Number.isSafeInteger(maxEntries) || maxEntries < 0) {
      throw new RangeError('Invalid OPFS cache limits');
    }
    this.#maxBytes = maxBytes;
    this.#maxEntries = maxEntries;
    this.#locks = locks;
    this.#directory = locks && storage?.getDirectory && globalThis.crypto?.subtle && maxBytes && maxEntries
      ? storage.getDirectory().then(root => root.getDirectoryHandle(directoryName, { create: true }))
        .catch(() => null)
      : Promise.resolve(null);
  }

  async find(identity, start, end, signal) {
    return (await this.#ranges(identity, start, end, signal, true))[0] ?? null;
  }

  findAll(identity, start, end, signal, requiredEnd = end) {
    return this.#ranges(identity, start, end, signal, false, requiredEnd);
  }

  // Enumerate the directory once per planned window, even for data saved by
  // older builds that persisted one file for every decoder read.
  async #ranges(identity, start, end, signal, firstOnly, requiredEnd = end) {
    const directory = await this.#directory;
    if (!directory || end <= start) return [];
    const key = await objectKey(identity);
    return this.#locks.request(directoryName, { mode: 'exclusive', ...(signal && { signal }) }, async () => {
      const entries = (await listRanges(directory, signal)).filter(entry =>
        entry.key === key && entry.start < end && entry.end > start);
      entries.sort((a, b) => Math.max(start, a.start) - Math.max(start, b.start) || b.end - a.end);
      const hits = [];
      let cursor = start;
      let limit = requiredEnd;
      for (const entry of entries) {
        if (entry.end <= cursor) continue;
        signal?.throwIfAborted();
        const from = Math.max(cursor, entry.start);
        // If there is a hole in the required prefix, verify the rest of the
        // window too so the caller can reuse cached islands on either side.
        if (from > cursor) limit = end;
        const localEnd = limit === end ? end : Math.min(end, limit + localReadAhead);
        const bytes = await verifiedBytes(directory, entry, from, Math.min(localEnd, entry.end), signal);
        if (bytes) {
          hits.push({ start: from, bytes });
          cursor = from + bytes.length;
          if (firstOnly || cursor >= limit) break;
        } else await directory.removeEntry(entry.name);
      }
      return hits;
    });
  }

  async put(identity, start, bytes, signal) {
    const directory = await this.#directory;
    const size = bytes.length + indexSize(bytes.length);
    if (!directory || !bytes.length || size > this.#maxBytes) return;
    const key = await objectKey(identity);
    const end = start + bytes.length;
    await this.#locks.request(directoryName, { mode: 'exclusive', ...(signal && { signal }) }, async () => {
      const entries = [];
      const superseded = [];
      // Another tab may have populated this interval while we fetched.
      for (const entry of await listRanges(directory, signal)) {
        if (entry.key === key && entry.start <= start && entry.end >= end) {
          if (await verifiedBytes(directory, entry, start, end, signal)) return;
          await directory.removeEntry(entry.name);
        } else if (key === entry.key && start <= entry.start && end >= entry.end) {
          superseded.push(entry.name);
        } else {
          entries.push(entry);
        }
      }
      entries.sort((a, b) => a.time - b.time);
      let total = entries.reduce((sum, entry) => sum + entry.size, 0);
      for (let i = 0; i < entries.length; i++) {
        signal?.throwIfAborted();
        if (total + size <= this.#maxBytes && entries.length - i < this.#maxEntries) break;
        await directory.removeEntry(entries[i].name);
        total -= entries[i].size;
      }
      const { index, hash } = await makeIndex(bytes);
      signal?.throwIfAborted();
      const name = `${key}.${start}.${end}.${Date.now()}.${hash}`;
      const handle = await directory.getFileHandle(name, { create: true });
      let writer;
      try {
        // createWritable commits on close. Interrupted empty records fail size validation.
        writer = await handle.createWritable();
        if (index.length) await writer.write(index);
        await writer.write(bytes);
        await writer.close();
      } catch (error) {
        await writer?.abort().catch(() => {});
        await directory.removeEntry(name).catch(() => {});
        throw error;
      }
      for (const old of superseded) await directory.removeEntry(old).catch(() => {});
    });
  }
}
