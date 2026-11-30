import { BgmDirectory } from './bgm-read-ahead.mjs';
import { KcapReadAhead } from './kcap-read-ahead.mjs';

// Half-open offsets throughout. Only HTTP Range headers use an inclusive end.
const MiB = 1024 * 1024;

function integer(value, name, min, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`Invalid ${name}`);
  }
  return value;
}

function validPath(path) {
  if (typeof path !== 'string' || /[\\:%?#\x00-\x1f\x7f]/u.test(path)) return false;
  return path.split('/').every(part => part && part !== '.' && part !== '..');
}

export function normalizeManifest(manifest, baseUrl = globalThis.location?.href) {
  if (manifest?.version !== 1 || !Array.isArray(manifest.files)) {
    throw new TypeError('Expected a version 1 PAK manifest with a files array');
  }
  const paths = new Set();
  const files = manifest.files.map(entry => {
    if (!validPath(entry?.path) || paths.has(entry.path)) {
      throw new TypeError('Unsafe or duplicate PAK path');
    }
    paths.add(entry.path);
    const size = integer(entry.size, 'PAK size', 0);
    if (typeof entry.etag !== 'string' || !/^"[\x21\x23-\x7e\x80-\xff]*"$/u.test(entry.etag)) {
      throw new TypeError(`A strong quoted ETag is required for ${entry.path}`);
    }
    if (typeof entry.url !== 'string' || !entry.url.trim()) {
      throw new TypeError(`Missing object URL for ${entry.path}`);
    }
    const url = new URL(entry.url, baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
      throw new TypeError(`Invalid object URL for ${entry.path}`);
    }
    return Object.freeze({ path: entry.path, url: url.href, size, etag: entry.etag });
  });
  return Object.freeze({ version: 1, files: Object.freeze(files) });
}

class ProtocolError extends Error {}

function discard(response) {
  response.body?.cancel().catch(() => {});
}

async function readResponse(response, size) {
  if (!response.body) throw new Error('Range response has no body');
  const output = new Uint8Array(size);
  const reader = response.body.getReader();
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.length > size - received) {
        void reader.cancel().catch(() => {});
        throw new ProtocolError('Range response exceeds the requested length');
      }
      output.set(value, received);
      received += value.length;
    }
  } finally {
    reader.releaseLock();
  }
  if (received !== size) throw new Error('Truncated Range response');
  return output;
}

export class RemotePakStore {
  #files = new Map();
  #cached = new Map();
  #pending = new Set();
  #cacheBytes = 0;
  #recentImages = new Map();
  #recentImageBytes = 0;
  #foreground = 0;
  #mediaQueue = new Map();
  #mediaActive;
  #mediaStopped = false;
  #lastDemand = -Infinity;
  #lastMovie = -Infinity;
  #prefetch = { networkBytes: 0, networkRequests: 0, demandBytesFromHints: 0, joined: 0, interrupted: 0 };
  #networkBytes = 0;
  #networkRequests = 0;
  #active = 0;
  #waiters = [];
  #fetch;
  #persistent;
  #chunkSize;
  #byteLimit;
  #entryLimit;
  #concurrency;
  #timeout;
  #retries;

  constructor(manifest, options = {}) {
    this.manifest = normalizeManifest(manifest, options.baseUrl);
    for (const file of this.manifest.files) {
      const movie = options.movieReadAhead === true && /^(?:IC\/)?mv[0-9]{3}\.pak$/i.test(file.path);
      const kcap = options.archiveReadAhead && /^(?:IC\/)?(?:ck-gal|fon|fnt|grp|char|bak|script)\.pak$/i.test(file.path)
        ? new KcapReadAhead(file.path) : undefined;
      const bgm = options.bgmReadAhead === true && /^(?:IC\/)?BGM\.PAK$/i.test(file.path) ? new BgmDirectory(file.size) : undefined;
      this.#files.set(file.path, { ...file, key: JSON.stringify([file.url, file.etag, file.size]), movie, kcap, bgm });
    }
    this.#fetch = options.fetch ?? globalThis.fetch?.bind(globalThis);
    if (typeof this.#fetch !== 'function') throw new TypeError('A fetch implementation is required');
    this.#persistent = options.persistentCache;
    this.#chunkSize = integer(options.maxRangeBytes ?? MiB, 'maxRangeBytes', 1, 16 * MiB);
    this.#byteLimit = integer(options.maxCacheBytes ?? 16 * MiB, 'maxCacheBytes', 0);
    this.#entryLimit = integer(options.maxCacheEntries ?? 512, 'maxCacheEntries', 0);
    this.#concurrency = integer(options.maxConcurrentRequests ?? 4, 'maxConcurrentRequests', 1, 32);
    this.#timeout = integer(options.timeoutMs ?? 20000, 'timeoutMs', 1, 2147483647);
    this.#retries = integer(options.retries ?? 2, 'retries', 0, 5);
  }

  stats() {
    return { networkBytes: this.#networkBytes, networkRequests: this.#networkRequests };
  }

  prefetchStats() { return { ...this.#prefetch }; }

  idleFor(quietMs, movieQuietMs = quietMs) {
    const now = performance.now();
    return !this.#foreground && now - this.#lastDemand >= quietMs && now - this.#lastMovie >= movieQuietMs;
  }

  // A hint and the eventual game read use the same validated intervals. A
  // demand can take ownership of an overlapping download even if the scene
  // which issued its hint is subsequently discarded.
  async read(path, offset, length) {
    ++this.#foreground;
    try {
      const file = this.#files.get(path);
      if (file?.movie) this.#lastMovie = performance.now();
      const music = this.#entryLimit && file?.bgm?.plan(offset, length, Math.min(this.#chunkSize, this.#byteLimit, MiB));
      if (music) {
        file.currentMusic = music.track;
        const { start, end } = music.track;
        const stale = job => job?.file === file && (job.start < start || job.end > end);
        if (stale(this.#mediaQueue.get(file))) this.#mediaQueue.delete(file);
        if (stale(this.#mediaActive)) this.#mediaActive.controller.abort();
      }
      const bytes = await this.#read(path, offset, length, undefined, music?.end, music?.track);
      file?.bgm?.observe(offset, bytes);
      if (music?.next && !music.track.disabled && file.currentMusic === music.track &&
          this.#entryLimit >= 2 && music.block + music.next - music.end <= this.#byteLimit) {
        this.#prefetchMedia(file, music.end, music.next);
      }
      return bytes;
    } finally {
      --this.#foreground;
      this.#runMediaQueue();
    }
  }

  #prioritize(path, offset, end) {
    for (const range of this.#pending) {
      if (!range.hint || range.claimed || range.controller.signal.aborted) continue;
      const overlap = range.path === path ? Math.min(end, range.end) - Math.max(offset, range.start) : 0;
      const size = range.end - range.start;
      // A tiny header probe should not inherit an entire slow speculative read.
      if (overlap > 0 && (range.media || !(size >= 64 * 1024 && overlap <= 4096 && overlap * 8 < size))) {
        range.claimed = true;
        ++this.#prefetch.joined;
        if (!range.media && size >= 64 * 1024 && overlap * 4 < size) {
          range.deadline = setTimeout(() => { range.controller.abort(); ++this.#prefetch.interrupted; }, 200);
        }
      } else {
        range.controller.abort();
        ++this.#prefetch.interrupted;
      }
    }
  }

  async readAhead(path, offset, length, signal, picture = false) {
    signal?.throwIfAborted();
    if (this.#foreground) throw new DOMException('Foreground read in progress', 'AbortError');
    return this.#read(path, offset, length, { signal, picture });
  }

  // One low-priority follow-up at a time. A new read can interrupt it via the
  // normal range arbitration and all cached or pending intervals are reused.
  #prefetchMedia(file, start, end) {
    if (this.#mediaStopped || !this.#entryLimit || start >= end || end - start > Math.min(this.#chunkSize, this.#byteLimit)) return;
    const active = this.#mediaActive;
    if (active?.file === file && active.start === start && active.end === end) return;
    for (const range of this.#cached.keys()) {
      if (range.key === file.key && range.start <= start && range.end >= end) return;
    }
    this.#mediaQueue.set(file, { file, start, end });
    this.#runMediaQueue();
  }

  #runMediaQueue() {
    if (this.#foreground || this.#mediaActive || !this.#mediaQueue.size) return;
    const planned = this.#mediaQueue.values().next().value;
    this.#mediaQueue.delete(planned.file);
    const controller = new AbortController();
    this.#mediaActive = { ...planned, controller };
    this.#read(planned.file.path, planned.start, planned.end - planned.start,
      { signal: controller.signal, media: true })
      .catch(() => { /* The next foreground read can always fetch this range. */ })
      .finally(() => { this.#mediaActive = undefined; this.#runMediaQueue(); });
  }

  stopMediaReadAhead() {
    this.#mediaStopped = true;
    this.#mediaQueue.clear();
    this.#mediaActive?.controller.abort();
  }

  async #read(path, offset, length, hint, bgmEnd = 0, track) {
    const file = this.#files.get(path);
    if (!file) throw new Error(`Unknown PAK path: ${path}`);
    integer(offset, 'read offset', 0, file.size);
    integer(length, 'read length', 0, file.size - offset);
    const output = new Uint8Array(length);
    const end = offset + length;
    // FFmpeg seeks while probing. Grow the movie buffer only after it has
    // consumed contiguous data and leave room for the following window.
    let readAhead = 0;
    let nextMovieWindow = 0;
    if (!hint && file.kcap && this.#entryLimit) {
      readAhead = Math.min(file.kcap.window(offset, length), this.#chunkSize, this.#byteLimit);
    }
    if (!hint && file.movie && length) {
      const sequential = file.nextMovieOffset === offset;
      file.movieRunBytes = sequential ? file.movieRunBytes + length : length;
      if (!sequential) file.moviePrefetchOffset = undefined;
      if (sequential && length >= 1024 && file.movieRunBytes >= 16 * 1024 && this.#entryLimit) {
        readAhead = Math.min(file.movieRunBytes < 128 * 1024 ? 256 * 1024 : MiB,
          this.#chunkSize, this.#byteLimit);
        if (file.movieRunBytes >= 128 * 1024 && this.#entryLimit >= 2)
          nextMovieWindow = Math.min(MiB, this.#chunkSize, Math.floor(this.#byteLimit / 2));
      }
      file.nextMovieOffset = end;
    }
    let cursor = offset;
    while (cursor < end) {
      hint?.signal?.throwIfAborted();
      // Reserve holes before awaiting I/O. Concurrent readers can join a pending
      // interval even when their requested start or end differs from its owner.
      let covering;
      let next = Math.max(end, bgmEnd, offset + Math.min(readAhead, file.size - offset));
      const consider = interval => {
        if (interval.controller?.signal.aborted || interval.key !== file.key || interval.end <= cursor) return;
        if (interval.start > cursor) next = Math.min(next, interval.start);
        else if (!covering || interval.end > covering.end) covering = interval;
      };
      for (const interval of this.#cached.keys()) consider(interval);
      for (const interval of this.#pending) consider(interval);
      if (!hint && !covering?.bytes) this.#prioritize(path, cursor, end);
      if (covering?.controller?.signal.aborted) continue;
      if (!covering) {
        if (hint && this.#foreground) throw new DOMException('Foreground read in progress', 'AbortError');
        const limit = hint && !hint.media ? Math.min(this.#chunkSize, 512 * 1024) : this.#chunkSize;
        const stop = cursor + Math.min(next - cursor, limit);
        covering = this.#reserve(file, cursor, stop, stop > end, hint, bgmEnd && stop > end ? track : undefined);
      }
      if (hint?.picture) covering.picture = true;
      if (this.#cached.delete(covering)) this.#cached.set(covering, true);
      let bytes;
      try {
        bytes = covering.bytes ?? await covering.promise;
      } catch (error) {
        // Failed speculation must never fail an overlapping foreground read.
        if (covering.hint && !hint) {
          if (covering.media) { bgmEnd = 0; readAhead = 0; }
          continue;
        }
        if (!covering.speculative) throw error;
        // A server may accept the needed bytes but reject the wider range.
        // Retry with exactly the caller's request, retaining ETag validation.
        if (covering.bgmTrack) {
          covering.bgmTrack.disabled = true;
          bgmEnd = 0;
        } else {
          file.movie = false;
          file.kcap = undefined;
          readAhead = 0;
          nextMovieWindow = 0;
        }
        continue;
      }
      const stop = Math.min(end, covering.end);
      if (!hint) {
        if (covering.hint) this.#prefetch.demandBytesFromHints += stop - cursor;
        if (covering.picture && this.#cached.has(covering)) this.#touchImage(covering);
      }
      output.set(bytes.subarray(cursor - covering.start, stop - covering.start), cursor - offset);
      cursor = stop;
      if (nextMovieWindow && cursor === end && covering.end < file.size &&
          covering.end - end <= nextMovieWindow / 2 && file.moviePrefetchOffset !== covering.end) {
        file.moviePrefetchOffset = covering.end;
        this.#prefetchMedia(file, covering.end, Math.min(file.size, covering.end + nextMovieWindow));
      }
    }
    return output;
  }

  // Keep recently displayed backgrounds and portraits ahead of bulk menu
  // warming. The protected portion stays inside the existing 16 MiB limit.
  #touchImage(interval) {
    if (this.#recentImages.delete(interval)) this.#recentImageBytes -= interval.bytes.length;
    this.#recentImages.set(interval, true);
    this.#recentImageBytes += interval.bytes.length;
    while (this.#recentImageBytes > this.#byteLimit / 2 || this.#recentImages.size > Math.ceil(this.#entryLimit / 2)) {
      const oldest = this.#recentImages.keys().next().value;
      this.#recentImages.delete(oldest);
      this.#recentImageBytes -= oldest.bytes.length;
    }
  }

  #reserve(file, start, end, speculative, hint, bgmTrack) {
    const interval = { bgmTrack, media: !!hint?.media, path: file.path, key: file.key, start, end, speculative, hint: !!hint,
      picture: hint?.picture || /(?:^|\/)(?:(?:bak|char)\.pak$|(?:bak|char)\/)/i.test(file.path),
      controller: hint ? new AbortController() : undefined };
    const cancel = () => { if (!interval.claimed) interval.controller.abort(); };
    hint?.signal?.addEventListener('abort', cancel, { once: true });
    this.#pending.add(interval);
    interval.promise = this.#load(file, start, end, interval)
      .then(bytes => {
        file.kcap?.observe(start, bytes, file.size);
        if (bytes.length <= this.#byteLimit && this.#entryLimit > 0) {
          interval.bytes = bytes;
          this.#cached.set(interval, true);
          this.#cacheBytes += bytes.length;
          if ((!hint || interval.claimed) && interval.picture) this.#touchImage(interval);
          while (this.#cacheBytes > this.#byteLimit || this.#cached.size > this.#entryLimit) {
            let oldest;
            for (const candidate of this.#cached.keys()) {
              if (!this.#recentImages.has(candidate)) { oldest = candidate; break; }
            }
            oldest ??= this.#cached.keys().next().value;
            if (this.#recentImages.delete(oldest)) this.#recentImageBytes -= oldest.bytes.length;
            this.#cached.delete(oldest);
            this.#cacheBytes -= oldest.bytes.length;
          }
        }
        return bytes;
      })
      .finally(() => {
        clearTimeout(interval.deadline);
        hint?.signal?.removeEventListener('abort', cancel);
        if (!hint || interval.claimed) this.#lastDemand = performance.now();
        this.#pending.delete(interval);
      });
    return interval;
  }

  async #load(file, start, end, interval) {
    if (this.#active >= this.#concurrency) {
      await new Promise(resolve => this.#waiters.push(resolve));
    } else {
      this.#active++;
    }
    try {
      const signal = interval.controller?.signal;
      signal?.throwIfAborted();
      if (!this.#persistent) return await this.#download(file, start, end, interval);
      const result = new Uint8Array(end - start);
      let cursor = start;
      while (cursor < end) {
        signal?.throwIfAborted();
        let hit;
        try { hit = await this.#persistent.find(file.key, cursor, end, signal); } catch { /* Cache unavailable. */ }
        if (hit && (!Number.isSafeInteger(hit.start) || hit.start < cursor ||
            !(hit.bytes instanceof Uint8Array) || !hit.bytes.length || hit.bytes.length > end - hit.start)) {
          hit = undefined;
        }
        const stop = hit?.start ?? end;
        if (cursor < stop) {
          const bytes = await this.#download(file, cursor, stop, interval);
          result.set(bytes, cursor - start);
          signal?.throwIfAborted();
          try { await this.#persistent.put(file.key, cursor, bytes, signal); } catch { /* Quota or unsupported. */ }
          cursor = stop;
        }
        if (hit) {
          result.set(hit.bytes, cursor - start);
          cursor += hit.bytes.length;
        }
      }
      signal?.throwIfAborted();
      return result;
    } finally {
      const next = this.#waiters.shift();
      if (next) next();
      else this.#active--;
    }
  }

  async #download(file, start, end, interval) {
    for (let attempt = 0; ; attempt++) {
      const signal = interval.controller?.signal;
      signal?.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const timeout = new DOMException('Timed out fetching a PAK range', 'TimeoutError');
      const timer = setTimeout(() => controller.abort(timeout), this.#timeout);
      try {
        const response = await this.#fetch(file.url, {
          headers: { Range: `bytes=${start}-${end - 1}` }, signal: controller.signal, cache: 'no-store',
          ...(interval.hint && { priority: 'low' }),
        });
        if (response.status !== 206) {
          discard(response);
          if ([408, 429, 500, 502, 503, 504].includes(response.status)) {
            throw new Error(`Range server returned HTTP ${response.status}`);
          }
          throw new ProtocolError(`Expected HTTP 206, got ${response.status} for ${file.path}`);
        }
        const headers = response.headers;
        const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(headers.get('Content-Range') ?? '');
        const encoding = (headers.get('Content-Encoding') ?? 'identity').toLowerCase();
        const length = headers.get('Content-Length');
        if (!range || Number(range[1]) !== start || Number(range[2]) !== end - 1 ||
            Number(range[3]) !== file.size || headers.get('ETag') !== file.etag ||
            encoding !== 'identity' || (length !== null && (!/^\d+$/.test(length) || Number(length) !== end - start))) {
          discard(response);
          throw new ProtocolError(`Unexpected Range, length, encoding or ETag for ${file.path}`);
        }
        const bytes = await readResponse(response, end - start);
        // Count completed payloads once. A failed attempt contributes nothing;
        // a later successful retry contributes only its validated payload.
        this.#networkBytes += bytes.length;
        this.#networkRequests++;
        if (interval.hint) {
          ++this.#prefetch.networkRequests;
          this.#prefetch.networkBytes += bytes.length;
        }
        return bytes;
      } catch (error) {
        if (controller.signal.reason === timeout && (interval.hint || interval.bgmTrack || attempt >= this.#retries)) throw timeout;
        if (interval.hint || interval.bgmTrack || error instanceof ProtocolError || attempt >= this.#retries) throw error;
      } finally {
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
      }
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}
