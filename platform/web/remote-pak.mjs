import { createAudioReadAhead } from './bgm-read-ahead.mjs';
import { createResourceReadAhead } from './kcap-read-ahead.mjs';

// Half-open offsets throughout. Only HTTP Range headers use an inclusive end.
const MiB = 1024 * 1024;
const foregroundJoinMs = 350;
const foregroundFinishMs = 150;
const foregroundIdleMs = 1000;
const bgmRetryMs = 300;
const maxCacheWrites = 16;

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

function validHit(hit, start, end) {
  return hit && Number.isSafeInteger(hit.start) && hit.start >= start &&
    hit.bytes instanceof Uint8Array && hit.bytes.length > 0 && hit.bytes.length <= end - hit.start;
}

function discard(response) {
  response.body?.cancel().catch(() => {});
}

async function readResponse(response, size, progress) {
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
      if (value.length) progress(value.length);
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
  #mediaTimer;
  #mediaStopped = false;
  #musicBank;
  #cacheWrites = Promise.resolve();
  #cacheWriteCount = 0;
  #cacheWriteBytes = 0;
  #lastDemand = -Infinity;
  #lastMovie = -Infinity;
  #prefetch = { networkBytes: 0, networkRequests: 0, demandBytesFromHints: 0, joined: 0, interrupted: 0 };
  #networkBytes = 0;
  #networkRequests = 0;
  #fetchAttempts = 0;
  #abortedAttempts = 0;
  #failedAttempts = 0;
  #active = 0;
  #waiters = [];
  #movieSerial = 0;
  #fetch;
  #persistent;
  #startup;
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
      const musicBank = /^(?:IC\/)?bgm\.pak$/i.test(file.path);
      const audioEnabled = options.audioReadAhead || (options.bgmReadAhead && musicBank);
      const audio = audioEnabled ? createAudioReadAhead(file.path, file.size, !!options.audioReadAhead) : undefined;
      const kcap = !audio && options.archiveReadAhead ? createResourceReadAhead(file.path, file.size) : undefined;
      this.#files.set(file.path, { ...file, key: JSON.stringify([file.url, file.etag, file.size]), movie, movieCursors: movie ? [] : undefined, kcap, audio, musicBank });
      // The VM may go straight to a saved scene, probing individual directory
      // rows instead of reading the full table. Give the parser the verified
      // contiguous prefix up front. Its observe() ignores bytes past the table.
      const parser = audio ?? kcap;
      if (options.startupCache && parser && /\.pak$/i.test(file.path)) {
        for (let cursor = 0; cursor < file.size;) {
          const span = options.startupCache.lookup(file, cursor, file.size);
          if (span?.start !== cursor || !span.bytes.length) break;
          parser.observe(cursor, span.bytes, file.size);
          cursor += span.bytes.length;
        }
      }
    }
    this.#fetch = options.fetch ?? globalThis.fetch?.bind(globalThis);
    if (typeof this.#fetch !== 'function') throw new TypeError('A fetch implementation is required');
    this.#persistent = options.persistentCache;
    this.#startup = options.startupCache;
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

  prefetchStats() {
    return { ...this.#prefetch, fetchAttempts: this.#fetchAttempts,
      abortedAttempts: this.#abortedAttempts, failedAttempts: this.#failedAttempts };
  }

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
      const cap = file && this.#readAheadLimit(file);
      const plan = this.#entryLimit ? file?.audio?.plan(offset, length, Math.min(cap, 4 * MiB)) : undefined;
      const run = plan?.track.run;
      if (plan) file.currentAudio = plan.track;
      // A new BGM replaces the previous song. Separate voice and sound
      // effect channels can legitimately stream concurrently in one bank.
      if (plan && file.musicBank) {
        this.#musicBank = file;
        const { start, end } = plan.track;
        const stale = job => {
          if (!job) return false;
          if (job.file !== file) return !!job.readyAt && job.file.musicBank;
          const current = job.start >= start && job.end <= end;
          const following = job.start >= plan.followStart && job.end <= plan.followEnd;
          const seek = job.track === plan.track && job.run !== run && (offset < job.start || offset >= job.end);
          return seek || !(current || following);
        };
        for (const job of this.#mediaQueue.values()) if (stale(job)) this.#mediaQueue.delete(job.file);
        if (stale(this.#mediaActive)) this.#mediaActive.controller.abort();
      }
      const bytes = await this.#read(path, offset, length, undefined, plan?.end);
      const nextStart = plan?.nextStart ?? plan?.end;
      if (plan?.next && this.#readAheadLimit(file) && file.currentAudio === plan.track && plan.track.run === run &&
          this.#entryLimit >= 2 && plan.block + plan.next - nextStart <= this.#byteLimit) {
        this.#prefetchMedia(file, nextStart, plan.next, plan.track);
      }
      return bytes;
    } finally {
      --this.#foreground;
      this.#runMediaQueue();
    }
  }

  // Return the requested bytes plus any immediately following contiguous bytes
  // already verified in RAM (startup bundles or LRU cache), with zero extra IO.
  async readBuffered(path, offset, length, maxBuffer = length) {
    const exact = await this.read(path, offset, length);
    if (!length || maxBuffer <= length) return exact;
    const file = this.#files.get(path);
    if (!file) return exact;
    const limit = Math.min(file.size, offset + maxBuffer);
    let cursor = offset + length;
    if (cursor >= limit) return exact;
    const extra = [];
    while (cursor < limit) {
      let chunk;
      const bundled = this.#startup?.lookup(file, cursor, limit);
      if (bundled?.start === cursor && bundled.bytes.length) {
        chunk = bundled.bytes.subarray(0, Math.min(limit - cursor, bundled.bytes.length));
      } else {
        let best;
        for (const interval of this.#cached.keys()) {
          if (interval.key !== file.key || interval.start > cursor || interval.end <= cursor) continue;
          if (!best || interval.end > best.end) best = interval;
        }
        if (best) {
          chunk = best.bytes.subarray(cursor - best.start, Math.min(limit, best.end) - best.start);
        }
      }
      if (!chunk?.length) break;
      extra.push(chunk);
      cursor += chunk.length;
    }
    if (!extra.length) return exact;
    const combined = new Uint8Array(cursor - offset);
    combined.set(exact, 0);
    let pos = exact.length;
    for (const part of extra) {
      combined.set(part, pos);
      pos += part.length;
    }
    return combined;
  }

  #readAheadLimit(file) {
    if (file.retryAfter > performance.now()) {
      if (file.exactBytes > 0) return 0;
      return Math.min(file.windowLimit, this.#byteLimit);
    }
    return Math.min(this.#chunkSize, this.#byteLimit);
  }

  #prioritize(file, offset, end, covering) {
    let spareSlots = this.#concurrency - 1;
    for (const range of this.#pending) {
      if (!range.hint || range.claimed || range.controller.signal.aborted) continue;
      if (range === covering) {
        const needed = Math.min(end, range.end) - offset;
        const size = range.end - range.start;
        const oversized = size >= 64 * 1024 && needed * 4 < size;
        // Ordinary speculative probes can yield immediately. A resolved member
        // or media block gets a short chance to finish and avoid a second GET.
        if (!oversized || range.member || range.media || needed > 4096) {
          range.claimed = true;
          ++this.#prefetch.joined;
          this.#watchClaim(range, oversized, size);
          continue;
        }
      }
      // The single streaming follow-up can coexist with demand. Cancelling
      // it on every unrelated texture or script makes the next refill late.
      if (range !== covering && spareSlots &&
          (range.member || (range.media && (range.key !== file.key || !file.movie)))) {
        --spareSlots;
        continue;
      }
      this.#interrupt(range);
    }
  }

  #watchClaim(range, oversized, size) {
    if (oversized) {
      range.deadline = setTimeout(() => {
        if (range.bytesLeft <= size / 8 && performance.now() - range.lastByte < foregroundFinishMs) {
          range.deadline = setTimeout(() => this.#interrupt(range), foregroundFinishMs);
        } else this.#interrupt(range);
      }, foregroundJoinMs);
      return;
    }
    const joinedAt = performance.now();
    const check = () => {
      const remaining = foregroundIdleMs - (performance.now() - Math.max(joinedAt, range.lastByte ?? -Infinity));
      if (remaining > 0) range.deadline = setTimeout(check, remaining);
      else this.#interrupt(range);
    };
    range.deadline = setTimeout(check, foregroundIdleMs);
  }

  #interrupt(range) {
    if (range.controller.signal.aborted) return;
    range.controller.abort();
    ++this.#prefetch.interrupted;
  }

  async readAhead(path, offset, length, signal, picture = false, member = false) {
    signal?.throwIfAborted();
    if (this.#foreground) throw new DOMException('Foreground read in progress', 'AbortError');
    return this.#read(path, offset, length, { signal, picture, member });
  }

  async settleCacheWrites(signal) {
    if (signal?.aborted) return;
    if (!signal) return await this.#cacheWrites;
    let release;
    const interrupted = new Promise(resolve => { release = resolve; });
    signal.addEventListener('abort', release, { once: true });
    try { await Promise.race([this.#cacheWrites, interrupted]); }
    finally { signal.removeEventListener('abort', release); }
  }

  // One low-priority follow-up at a time. A new read can interrupt it via the
  // normal range arbitration and all cached or pending intervals are reused.
  #prefetchMedia(file, start, end, track) {
    if (this.#mediaStopped || !this.#entryLimit || start >= end || end - start > Math.min(this.#chunkSize, this.#byteLimit)) return;
    const active = this.#mediaActive;
    if (active?.file === file && !active.controller.signal.aborted && active.start === start && active.end === end) return;
    const queued = this.#mediaQueue.get(file);
    const job = { file, start, end, track, run: track?.run, readyAt: 0 };
    if ((queued?.start === start && queued.end === end && queued.run === job.run) || this.#mediaCached(job)) return;
    this.#mediaQueue.set(file, job);
    this.#runMediaQueue();
  }

  #mediaCached({ file, start, end }) {
    for (const range of this.#cached.keys()) {
      if (range.key === file.key && range.start <= start && range.end >= end) return true;
    }
    return false;
  }

  #runMediaQueue() {
    clearTimeout(this.#mediaTimer);
    if (this.#mediaStopped || this.#foreground || this.#mediaActive || !this.#mediaQueue.size) return;
    const now = performance.now();
    let planned;
    let nextRetry = Infinity;
    for (const job of this.#mediaQueue.values()) {
      if (this.#mediaCached(job)) { this.#mediaQueue.delete(job.file); continue; }
      if (job.readyAt <= now) { planned = job; break; }
      nextRetry = Math.min(nextRetry, job.readyAt);
    }
    if (!planned) {
      if (nextRetry < Infinity) this.#mediaTimer = setTimeout(() => this.#runMediaQueue(), nextRetry - now);
      return;
    }
    this.#mediaQueue.delete(planned.file);
    const controller = new AbortController();
    this.#mediaActive = { ...planned, controller };
    this.#read(planned.file.path, planned.start, planned.end - planned.start,
      { signal: controller.signal, media: true })
      .catch(error => {
        // Release the media slot during backoff, even if no later decoder
        // read arrives to offer this window again.
        if (planned.file === this.#musicBank && !planned.readyAt && !controller.signal.aborted &&
            error?.name !== 'AbortError' && !(error instanceof ProtocolError) && !this.#mediaQueue.has(planned.file)) {
          this.#mediaQueue.set(planned.file, { ...planned, readyAt: performance.now() + bgmRetryMs });
        }
      })
      .finally(() => { this.#mediaActive = undefined; this.#runMediaQueue(); });
  }

  stopMediaReadAhead() {
    this.#mediaStopped = true;
    clearTimeout(this.#mediaTimer);
    this.#mediaQueue.clear();
    this.#mediaActive?.controller.abort();
  }

  async #read(path, offset, length, hint, audioEnd = 0) {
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
    const cap = this.#readAheadLimit(file);
    if (!hint && file.exactBytes > 0) file.exactBytes = Math.max(0, file.exactBytes - length);
    if (!hint && this.#entryLimit) {
      readAhead = file.kcap?.window(offset, length, cap) || file.audio?.directoryWindow(offset, length, cap) || 0;
    }
    let movieCursor;
    if (!hint && file.movie && length) {
      // Movie playback runs independent video and audio readers on the same
      // mv*.pak file. Track up to two cursors so interleaved reads do not reset
      // each stream's sequential run or proactive next-window prefetch.
      const cursors = file.movieCursors;
      let sequential = false;
      for (const candidate of cursors) {
        if (offset <= candidate.next && candidate.next - offset <= 1023 && end > candidate.next) {
          movieCursor = candidate;
          sequential = true;
          break;
        }
      }
      if (movieCursor) {
        movieCursor.runBytes += end - movieCursor.next;
        movieCursor.next = end;
        movieCursor.lastUsed = ++this.#movieSerial;
      } else {
        movieCursor = { next: end, runBytes: length, prefetchOffset: undefined, lastUsed: ++this.#movieSerial };
        if (cursors.length >= 2) {
          const evict = cursors[0].lastUsed <= cursors[1].lastUsed ? 0 : 1;
          cursors[evict] = movieCursor;
        } else {
          cursors.push(movieCursor);
        }
      }
      const streamBlock = Math.min(4 * MiB, cap, Math.floor(this.#byteLimit / 2));
      // Even the short opening movie should deliver its first packets before
      // waiting for the whole clip on a slow connection.
      if (sequential && movieCursor.runBytes >= 16 * 1024 && this.#entryLimit) {
        readAhead = Math.min(movieCursor.runBytes < 128 * 1024 ? 256 * 1024 : streamBlock, cap);
        if (movieCursor.runBytes >= 128 * 1024 && this.#entryLimit >= 2) nextMovieWindow = streamBlock;
      }
    }
    let cursor = offset;
    let exact = false;
    while (cursor < end) {
      hint?.signal?.throwIfAborted();
      // Reserve holes before awaiting I/O. Concurrent readers can join a pending
      // interval even when their requested start or end differs from its owner.
      let covering;
      let next = exact ? end : Math.max(end, audioEnd, offset + Math.min(readAhead, file.size - offset));
      // Startup bundles are verified against the mounted object's identity
      // and outlive the ordinary LRU. Copy a hit directly or stop the next
      // range at its boundary, including for speculative reads.
      const bundled = this.#startup?.lookup(file, cursor, next);
      if (bundled) {
        if (bundled.start === cursor) {
          const part = bundled.bytes.subarray(0, Math.min(end - cursor, bundled.bytes.length));
          output.set(part, cursor - offset);
          file.audio?.observe(cursor, part);
          file.kcap?.observe(cursor, part, file.size);
          cursor += part.length;
          continue;
        }
        next = Math.min(next, bundled.start);
      }
      const wide = !exact && (audioEnd > end || readAhead > length || hint?.member || hint?.media);
      for (const interval of this.#cached.keys()) {
        if (interval.key !== file.key || interval.end <= cursor) continue;
        if (interval.start > cursor) { if (!wide) next = Math.min(next, interval.start); }
        else if (!covering || interval.end > covering.end) covering = interval;
      }
      // Verified bytes always win over a wider pending interval.
      if (!covering) for (const interval of this.#pending) {
        if (interval.controller?.signal.aborted || interval.key !== file.key || interval.end <= cursor) continue;
        const hit = !hint && interval.cacheHits?.find(part => part.start <= cursor && part.end > cursor);
        if (hit) { covering = hit; break; }
        if (interval.start > cursor) next = Math.min(next, interval.start);
        else if (!covering || interval.end > covering.end) covering = interval;
      }
      if (!hint && !covering?.bytes) this.#prioritize(file, cursor, end, covering);
      if (covering?.controller?.signal.aborted) { exact = true; continue; }
      if (!hint && covering?.cacheLookup) {
        await covering.cacheLookup;
        if (covering.controller.signal.aborted) exact = true;
        continue;
      }
      if (!covering) {
        if (hint && this.#foreground) throw new DOMException('Foreground read in progress', 'AbortError');
        const limit = hint && !hint.media && !hint.member ? Math.min(this.#chunkSize, 512 * 1024) : this.#chunkSize;
        const stop = cursor + Math.min(next - cursor, limit);
        covering = this.#reserve(file, cursor, stop, stop > end, hint, Math.min(end, stop));
      }
      if (hint?.picture) covering.picture = true;
      if (this.#cached.delete(covering)) this.#cached.set(covering, true);
      let bytes;
      try {
        bytes = covering.bytes ?? await covering.promise;
      } catch (error) {
        // Failed speculation must never fail an overlapping foreground read.
        if (covering.hint && !hint) {
          exact = true;
          continue;
        }
        if (!covering.speculative) throw error;
        // A server may accept the needed bytes but reject the wider range.
        // Retry with exactly the caller's request, retaining ETag validation.
        file.exactBytes = 64 * 1024;
        file.windowLimit = Math.max(1, Math.floor((covering.end - covering.start) / 2));
        file.retryAfter = performance.now() + 30000;
        exact = true;
        continue;
      }
      const stop = Math.min(end, covering.end);
      if (stop <= cursor) continue; // An OPFS hit may have shortened the planned range.
      if (!hint) {
        if (covering.hint) this.#prefetch.demandBytesFromHints += stop - cursor;
        if (covering.picture && this.#cached.has(covering)) this.#touchImage(covering);
      }
      output.set(bytes.subarray(cursor - covering.start, stop - covering.start), cursor - offset);
      cursor = stop;
      if (!exact && nextMovieWindow && movieCursor && cursor === end && covering.end < file.size &&
          covering.end - end <= nextMovieWindow / 2 && movieCursor.prefetchOffset !== covering.end) {
        movieCursor.prefetchOffset = covering.end;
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

  #reserve(file, start, end, speculative, hint, requiredEnd) {
    const interval = { member: !!hint?.member, media: !!hint?.media, key: file.key, start, end, speculative, hint: !!hint,
      requiredEnd: hint ? end : requiredEnd,
      picture: hint?.picture || /(?:^|\/)(?:(?:bak|char)\.pak$|(?:bak|char)\/)/i.test(file.path),
      controller: hint ? new AbortController() : undefined };
    const cancel = () => { if (!interval.claimed) interval.controller.abort(); };
    hint?.signal?.addEventListener('abort', cancel, { once: true });
    let finishLookup;
    if (hint && this.#persistent) interval.cacheLookup = new Promise(resolve => { finishLookup = resolve; });
    this.#pending.add(interval);
    interval.promise = this.#load(file, start, end, interval, finishLookup)
      .then(bytes => {
        interval.end = start + bytes.length;
        file.audio?.observe(start, bytes);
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
        finishLookup?.();
        interval.cacheHits = undefined;
        interval.cacheLookup = undefined;
        clearTimeout(interval.deadline);
        hint?.signal?.removeEventListener('abort', cancel);
        if (!hint || interval.claimed) this.#lastDemand = performance.now();
        this.#pending.delete(interval);
      });
    return interval;
  }

  #waitForNetworkSlot(interval, signal) {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const index = this.#waiters.indexOf(waiter);
        if (index >= 0) this.#waiters.splice(index, 1);
        reject(signal.reason);
      };
      const waiter = { interval, wake() { signal?.removeEventListener('abort', cancel); resolve(); } };
      signal?.throwIfAborted();
      signal?.addEventListener('abort', cancel, { once: true });
      this.#waiters.push(waiter);
    });
  }

  #releaseNetworkSlot() {
    const priority = this.#waiters.findIndex(({ interval: waiting }) => !waiting.hint || waiting.claimed);
    const [next] = this.#waiters.splice(Math.max(0, priority), 1);
    if (next) next.wake();
    else this.#active--;
  }

  async #load(file, start, end, interval, finishLookup) {
    const signal = interval.controller?.signal;
    signal?.throwIfAborted();
    const hits = [];
    for (const range of this.#cached.keys()) {
      if (range.key !== file.key || range.start >= end || range.end <= start) continue;
      const from = Math.max(start, range.start);
      hits.push({ start: from, bytes: range.bytes.subarray(from - range.start, Math.min(end, range.end) - range.start) });
    }
    if (this.#persistent) {
      try {
        if (this.#persistent.findAll) {
          hits.push(...await this.#persistent.findAll(file.key, start, end, signal, interval.requiredEnd));
        } else {
          for (let at = start; at < end;) {
            const hit = await this.#persistent.find(file.key, at, end, signal);
            if (!validHit(hit, at, end)) break;
            hits.push(hit);
            at = hit.start + hit.bytes.length;
          }
        }
      } catch { /* OPFS is an optional cache. */ }
    }
    signal?.throwIfAborted();
    if (!hits.length && !this.#persistent) {
      interval.bytesLeft = end - start;
      if (this.#active >= this.#concurrency) await this.#waitForNetworkSlot(interval, signal);
      else this.#active++;
      try {
        return await this.#download(file, start, end, interval);
      } finally {
        this.#releaseNetworkSlot();
      }
    }
    const checked = hits.filter(hit => validHit(hit, start, end)).sort((a, b) => a.start - b.start);
    if (finishLookup) {
      interval.cacheHits = checked.map(hit => ({ ...hit, end: hit.start + hit.bytes.length }));
      interval.cacheLookup = undefined;
      finishLookup();
    }
    const result = new Uint8Array(end - start);
    const gaps = [];
    let cursor = start;
    for (const hit of checked) {
      if (hit.start > cursor) gaps.push([cursor, hit.start]);
      result.set(hit.bytes, hit.start - start);
      cursor = Math.max(cursor, hit.start + hit.bytes.length);
    }
    if (cursor < end) gaps.push([cursor, end]);
    // A verified prefix that satisfies this read can be returned without
    // downloading any widened tail. The next demand can plan it afresh.
    if (gaps.length && gaps[0][0] >= interval.requiredEnd) return result.slice(0, gaps[0][0] - start);
    if (!gaps.length) return result;
    // Old versions persisted 4 KiB holes. Keep up to seven substantial
    // cached islands, then bridge the tiny ones. This caps sparse requests
    // while preserving multi-MiB hits even when only a few bytes are missing.
    if (gaps.length > 2) {
      const islands = gaps.slice(1).map(([from], i) => ({ i: i + 1, bytes: from - gaps[i][1] }));
      const keep = new Set(islands.filter(({ bytes }) => bytes >= 64 * 1024)
        .sort((a, b) => b.bytes - a.bytes).slice(0, 7).map(({ i }) => i));
      const merged = [gaps[0]];
      for (let i = 1; i < gaps.length; i++) {
        if (keep.has(i)) merged.push(gaps[i]);
        else merged.at(-1)[1] = gaps[i][1];
      }
      gaps.splice(0, gaps.length, ...merged);
    }
    interval.bytesLeft = gaps.reduce((total, [from, to]) => total + to - from, 0);
    if (this.#active >= this.#concurrency) await this.#waitForNetworkSlot(interval, signal);
    else this.#active++;
    try {
      for (const [from, to] of gaps) {
        const bytes = await this.#download(file, from, to, interval);
        result.set(bytes, from - start);
        signal?.throwIfAborted();
        this.#persist(file.key, from, bytes);
      }
      signal?.throwIfAborted();
      return result;
    } finally {
      this.#releaseNetworkSlot();
    }
  }

  #persist(key, start, bytes) {
    if (!this.#persistent || this.#cacheWriteCount >= maxCacheWrites ||
        this.#cacheWriteBytes + bytes.length > Math.max(this.#byteLimit, this.#chunkSize)) return;
    ++this.#cacheWriteCount;
    this.#cacheWriteBytes += bytes.length;
    this.#cacheWrites = this.#cacheWrites.then(() => this.#persistent.put(key, start, bytes))
      .catch(() => { /* Quota or unsupported. */ })
      .finally(() => { --this.#cacheWriteCount; this.#cacheWriteBytes -= bytes.length; });
  }

  async #download(file, start, end, interval) {
    for (let attempt = 0; ; attempt++) {
      const signal = interval.controller?.signal;
      signal?.throwIfAborted();
      const controller = new AbortController();
      const abort = () => controller.abort();
      signal?.addEventListener('abort', abort, { once: true });
      const timeout = new DOMException('Timed out fetching a PAK range', 'TimeoutError');
      let timer;
      const progress = (bytes = 0) => {
        clearTimeout(timer);
        if (bytes) {
          interval.bytesLeft -= bytes;
          interval.lastByte = performance.now();
        }
        timer = setTimeout(() => controller.abort(timeout), this.#timeout);
      };
      progress();
      try {
        ++this.#fetchAttempts;
        const response = await this.#fetch(file.url, {
          headers: { Range: `bytes=${start}-${end - 1}` }, signal: controller.signal, cache: 'no-store',
          ...(interval.hint && !interval.claimed && { priority: 'low' }),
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
        const bytes = await readResponse(response, end - start, progress);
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
        if (signal?.aborted) { ++this.#abortedAttempts; throw signal.reason; }
        ++this.#failedAttempts;
        if (interval.hint || interval.speculative || error instanceof ProtocolError || attempt >= this.#retries)
          throw controller.signal.reason === timeout ? timeout : error;
      } finally {
        signal?.removeEventListener('abort', abort);
        clearTimeout(timer);
      }
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt));
    }
  }
}
