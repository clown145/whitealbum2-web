// This directory contains only replaceable range data. Keep saves elsewhere.
const directoryName = 'wa2-pak-ranges-v1';
const filenamePattern = /^([a-f0-9]{64})\.(\d+)\.(\d+)\.(\d+)\.([a-f0-9]{64})$/;
const pageSize = 16 * 1024;
const hashBatch = 16;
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

async function makeIndex(bytes) {
  const index = new Uint8Array(indexSize(bytes.length));
  if (index.length) {
    const pages = Math.ceil(bytes.length / pageSize);
    for (let first = 0; first < pages; first += hashBatch) {
      const count = Math.min(hashBatch, pages - first);
      const digests = await Promise.all(Array.from({ length: count }, (_, i) => {
        const offset = (first + i) * pageSize;
        return sha256(bytes.subarray(offset, offset + pageSize));
      }));
      for (let i = 0; i < count; i++) {
        index.set(digests[i], (first + i) * digestSize);
      }
    }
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

function buildIndex(entries) {
  const byKey = new Map();
  for (const entry of entries) {
    let bucket = byKey.get(entry.key);
    if (!bucket) byKey.set(entry.key, bucket = new Map());
    bucket.set(entry.name, entry);
  }
  return byKey;
}

function matchingEntries(byKey, key, start, end) {
  const bucket = byKey.get(key);
  if (!bucket) return [];
  const matches = [];
  for (const entry of bucket.values()) {
    if (entry.start < end && entry.end > start) matches.push(entry);
  }
  return matches;
}

function removeFromIndex(byKey, entry) {
  const bucket = byKey?.get(entry.key);
  if (!bucket) return;
  bucket.delete(entry.name);
  if (!bucket.size) byKey.delete(entry.key);
}

// The name authenticates a single page directly, or the table of hashes
// preceding a longer payload. Read and hash only pages intersecting the query.
async function verifiedBytes(directory, entry, from, to, signal) {
  signal?.throwIfAborted();
  let file;
  try {
    file = await (await directory.getFileHandle(entry.name)).getFile();
  } catch {
    return null;
  }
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
  const pageCount = Math.ceil(bytes.length / pageSize);
  for (let batchStart = 0; batchStart < pageCount; batchStart += hashBatch) {
    signal?.throwIfAborted();
    const count = Math.min(hashBatch, pageCount - batchStart);
    const digests = await Promise.all(Array.from({ length: count }, (_, i) => {
      const offset = (batchStart + i) * pageSize;
      return sha256(bytes.subarray(offset, offset + pageSize));
    }));
    for (let i = 0; i < count; i++) {
      const actual = digests[i];
      if (index) {
        const indexOffset = (firstPage + batchStart + i) * digestSize;
        if (!actual.every((value, j) => value === index[indexOffset + j])) return null;
      } else if (hex(actual) !== entry.hash) {
        return null;
      }
    }
  }
  return bytes.subarray(relative - first, relative - first + to - from);
}

export class OpfsRangeCache {
  #directory;
  #locks;
  #maxBytes;
  #maxEntries;
  #keys = new Map();
  #index = null;
  #channel = null;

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
    // Keep cross-tab directory indices coherent on real browser OPFS mounts.
    if (storage && storage === globalThis.navigator?.storage && typeof globalThis.BroadcastChannel === 'function') {
      try {
        this.#channel = new globalThis.BroadcastChannel(directoryName);
        this.#channel.onmessage = () => { this.#index = null; };
      } catch { /* Optional cross-tab invalidation. */ }
    }
  }

  dispose() {
    this.#channel?.close();
    this.#channel = null;
    this.#index = null;
  }

  async #objectKey(identity) {
    let key = this.#keys.get(identity);
    if (key) return key;
    key = hex(await sha256(new TextEncoder().encode(identity)));
    if (this.#keys.size >= 1024) this.#keys.delete(this.#keys.keys().next().value);
    this.#keys.set(identity, key);
    return key;
  }

  async find(identity, start, end, signal) {
    return (await this.#ranges(identity, start, end, signal, true))[0] ?? null;
  }

  findAll(identity, start, end, signal, requiredEnd = end) {
    return this.#ranges(identity, start, end, signal, false, requiredEnd);
  }

  // Keep a per-session directory index so cold misses avoid both lock
  // contention and O(N) OPFS directory scans. Verified reads share the lock.
  async #ranges(identity, start, end, signal, firstOnly, requiredEnd = end) {
    const directory = await this.#directory;
    if (!directory || end <= start) return [];
    const key = await this.#objectKey(identity);
    if (this.#index !== null && !matchingEntries(this.#index, key, start, end).length) return [];
    const corrupt = [];
    const hits = await this.#locks.request(directoryName, { mode: 'shared', ...(signal && { signal }) }, async () => {
      let byKey = this.#index;
      if (byKey === null) {
        byKey = buildIndex(await listRanges(directory, signal));
        this.#index = byKey;
      }
      const entries = matchingEntries(byKey, key, start, end);
      if (!entries.length) return [];
      entries.sort((a, b) => Math.max(start, a.start) - Math.max(start, b.start) || b.end - a.end);
      const found = [];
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
          found.push({ start: from, bytes });
          cursor = from + bytes.length;
          if (firstOnly || cursor >= limit) break;
        } else {
          corrupt.push(entry);
          removeFromIndex(this.#index, entry);
        }
      }
      return found;
    });
    if (corrupt.length) {
      await this.#locks.request(directoryName, { mode: 'exclusive' }, async () => {
        for (const entry of corrupt) {
          await directory.removeEntry(entry.name).catch(() => {});
          removeFromIndex(this.#index, entry);
        }
      }).catch(() => {});
      try { this.#channel?.postMessage('dirty'); } catch {}
    }
    return hits;
  }

  async put(identity, start, bytes, signal) {
    const directory = await this.#directory;
    const size = bytes.length + indexSize(bytes.length);
    if (!directory || !bytes.length || size > this.#maxBytes) return;
    // Compute the page-hash index outside the exclusive Web Lock so background
    // persistence never blocks concurrent foreground reads.
    const [key, { index, hash }] = await Promise.all([this.#objectKey(identity), makeIndex(bytes)]);
    signal?.throwIfAborted();
    const end = start + bytes.length;
    await this.#locks.request(directoryName, { mode: 'exclusive', ...(signal && { signal }) }, async () => {
      const entries = [];
      const superseded = [];
      const current = await listRanges(directory, signal);
      // Another tab may have populated this interval while we fetched.
      for (const entry of current) {
        if (entry.key === key && entry.start <= start && entry.end >= end) {
          if (await verifiedBytes(directory, entry, start, end, signal)) {
            this.#index = buildIndex(current);
            return;
          }
          await directory.removeEntry(entry.name);
        } else if (key === entry.key && start <= entry.start && end >= entry.end) {
          superseded.push(entry.name);
        } else {
          entries.push(entry);
        }
      }
      entries.sort((a, b) => a.time - b.time);
      let total = entries.reduce((sum, entry) => sum + entry.size, 0);
      let keepFrom = 0;
      for (; keepFrom < entries.length; keepFrom++) {
        signal?.throwIfAborted();
        if (total + size <= this.#maxBytes && entries.length - keepFrom < this.#maxEntries) break;
        await directory.removeEntry(entries[keepFrom].name);
        total -= entries[keepFrom].size;
      }
      const created = Date.now();
      const name = `${key}.${start}.${end}.${created}.${hash}`;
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
        this.#index = null;
        throw error;
      }
      for (const old of superseded) await directory.removeEntry(old).catch(() => {});
      const retained = entries.slice(keepFrom);
      retained.push({ name, key, start, end, time: created, hash, size });
      this.#index = buildIndex(retained);
      try { this.#channel?.postMessage('dirty'); } catch {}
    });
  }
}
