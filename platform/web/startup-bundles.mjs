const MiB = 1024 * 1024;
const maxIndexBytes = 128 * 1024;
const cacheName = 'wa2-startup-bundles-v1';
const digestPattern = /^[a-f0-9]{64}$/;
const revisionPattern = /^[a-f0-9]{40}$/;
const hubPattern = /^https:\/\/huggingface\.co\/datasets\/[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*\/resolve\/$/;

async function sha256(bytes) {
  return Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('');
}

function sourceUrl(file, origin, profile, expected) {
  if (!file || !file.path || typeof file.url !== 'string') return;
  const name = file.path.split('/').map(encodeURIComponent).join('/');
  let url;
  try {
    url = new URL(file.url, origin).href;
  } catch {
    return;
  }
  if (
    url === origin + '/assets/' + profile.manifestRevision + '/' + name ||
    (profile.hub && url === profile.hub + profile.assetRevision + '/' + name)
  ) {
    if (!expected || file.etag === expected.etag) return url;
    return;
  }
  if (
    ['localhost', '127.0.0.1', '[::1]'].includes(new URL(origin).hostname) && url === origin + '/local/' + name &&
    (!expected || file.etag === '"' + expected.localSha256 + '"')
  ) return url;
}

function validateIndex(bytes, profile) {
  const index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (
    index.version !== 1 || index.manifestRevision !== profile.manifestRevision ||
    index.assetRevision !== profile.assetRevision || !Array.isArray(index.files) || !index.files.length ||
    index.files.length > 256 || !Array.isArray(index.bundles) || !index.bundles.length || index.bundles.length > 8
  ) {
    throw Error('Invalid startup index');
  }
  const known = new Set();
  const spans = index.files.map(() => []);
  let total = 0;
  for (const file of index.files) {
    if (
      typeof file.path !== 'string' || known.has(file.path) || !Number.isSafeInteger(file.size) ||
      file.size < 1 || typeof file.etag !== 'string' || !digestPattern.test(file.localSha256)
    ) throw Error('Invalid startup file');
    known.add(file.path);
  }
  known.clear();
  for (const bundle of index.bundles) {
    if (
      !digestPattern.test(bundle.sha256) || known.has(bundle.sha256) || !Number.isInteger(bundle.size) ||
      bundle.size < 1 || bundle.size > 8 * MiB || !Array.isArray(bundle.spans) ||
      (bundle.encoding !== undefined && (bundle.encoding !== 'gzip' || !Number.isInteger(bundle.wireSize) ||
        bundle.wireSize < 1 || bundle.wireSize > bundle.size))
    ) throw Error('Invalid startup bundle');
    known.add(bundle.sha256);
    let used = 0;
    for (const [file, start, length] of bundle.spans) {
      if (
        !Number.isInteger(file) || !index.files[file] || !Number.isSafeInteger(start) || start < 0 ||
        !Number.isSafeInteger(length) || length < 1 || length > index.files[file].size - start
      ) throw Error('Invalid startup span');
      spans[file].push([start, start + length]);
      used += length;
    }
    if (used !== bundle.size) throw Error('Startup bundle size mismatch');
    total += used;
  }
  if (total > 32 * MiB) throw Error('Startup profile exceeds the pinned memory budget');
  for (const list of spans) {
    list.sort((a, b) => a[0] - b[0]);
    if (list.some((r, i) => i > 0 && r[0] < list[i - 1][1])) throw Error('Overlapping startup spans');
  }
  return index;
}

async function bodyBytes(response, limit, exact, signal, update) {
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    throw Error('Unexpected startup response');
  }
  const declared = response.headers.get('Content-Length');
  if (
    declared !== null && !response.headers.get('Content-Encoding') &&
    (!/^\d+$/.test(declared) || Number(declared) > limit || (exact && Number(declared) !== limit))
  ) {
    await response.body.cancel();
    throw Error('Unexpected startup size');
  }
  const bytes = new Uint8Array(limit);
  const reader = response.body.getReader();
  let at = 0;
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  signal.addEventListener('abort', abort, { once: true });
  try {
    for (;;) {
      signal.throwIfAborted();
      const { done, value } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      if (value.length > limit - at) {
        await reader.cancel();
        throw Error('Oversized startup response');
      }
      bytes.set(value, at);
      at += value.length;
      update?.(at);
    }
  } finally {
    signal.removeEventListener('abort', abort);
    reader.releaseLock();
  }
  if (exact && at !== limit) throw Error('Truncated startup bundle');
  return bytes.subarray(0, at);
}

async function download(url, limit, exact, signal, fetcher, update, cacheMode) {
  const controller = new AbortController();
  const abort = () => controller.abort(signal.reason);
  signal.throwIfAborted();
  signal.addEventListener('abort', abort, { once: true });
  let timer;
  const touch = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => controller.abort(new DOMException('Startup download stalled', 'TimeoutError')),
      45000,
    );
  };
  try {
    touch();
    const response = await fetcher(url, { signal: controller.signal, redirect: 'error', cache: cacheMode });
    if (response.status !== 200) {
      await response.body?.cancel();
      throw Object.assign(Error('HTTP ' + response.status), { status: response.status });
    }
    return await bodyBytes(response, limit, exact, controller.signal, (loaded) => {
      touch();
      update?.(loaded);
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', abort);
  }
}

async function inflateGzip(compressed, limit, signal) {
  if (typeof globalThis.DecompressionStream !== 'function') {
    throw Error('Browser lacks DecompressionStream for compressed startup bundles');
  }
  const stream = new Response(compressed).body.pipeThrough(new globalThis.DecompressionStream('gzip'));
  return await bodyBytes(new Response(stream), limit, true, signal);
}

// Persist the index under its pinned digest as well, so reopening
// a previously verified build does not need to revalidate even that small URL.
async function verifiedContent({ disk, locks, key, address, hash, limit, wireLimit, encoding, exact, signal, fetcher, progress }) {
  const expectedWire = wireLimit ?? limit;
  const acquire = async () => {
    const cached = await disk?.match(key).catch(() => undefined);
    if (cached) {
      try {
        const bytes = await bodyBytes(cached, limit, exact, signal);
        if (await sha256(bytes) === hash) {
          signal.throwIfAborted();
          progress?.({ loaded: expectedWire, cached: expectedWire, downloaded: 0 });
          return bytes;
        }
      } catch {
        signal.throwIfAborted();
      }
      await disk.delete(key).catch(() => {});
    }
    const downloaded = await download(
      address,
      expectedWire,
      exact,
      signal,
      fetcher,
      (loaded) => progress?.({ loaded, cached: 0, downloaded: loaded }),
      exact ? 'no-store' : 'no-cache',
    );
    const bytes = encoding === 'gzip' ? await inflateGzip(downloaded, limit, signal) : downloaded;
    if (await sha256(bytes) !== hash) {
      throw Object.assign(Error('Startup content digest mismatch'), { badDigest: true });
    }
    signal.throwIfAborted();
    if (disk) {
      try {
        await disk.put(key, new Response(bytes));
      } catch { /* Optional persistent cache. */ }
    }
    return bytes;
  };
  // Tabs own separate JS heaps. Recheck persistent bytes under the same
  // content-addressed lock after a previous tab finishes writing.
  if (!disk || !locks?.request) return acquire();
  let entered = false;
  try {
    return await locks.request(cacheName + ':' + hash, { signal }, () => {
      entered = true;
      return acquire();
    });
  } catch (error) {
    signal.throwIfAborted();
    if (entered) throw error;
    return acquire(); // Embedded browsers may allow storage but deny locks.
  }
}

// One transfer per immutable URL even if a launch is retried concurrently.
// An aborted launch releases its own subscription; other callers keep reading.
function share(jobs, key, work, signal, progress) {
  signal?.throwIfAborted();
  let job = jobs.get(key);
  if (!job) {
    job = { controller: new AbortController(), listeners: new Set() };
    const active = job;
    job.done = Promise.resolve().then(() =>
      work(active.controller.signal, (snapshot) => {
        active.snapshot = snapshot;
        for (const listener of active.listeners) listener(snapshot);
      })
    ).finally(() => {
      if (jobs.get(key) === active) jobs.delete(key);
    });
    jobs.set(key, job);
  }
  return new Promise((resolve, reject) => {
    const listener = (update) => progress?.(update);
    const cleanup = () => {
      job.listeners.delete(listener);
      signal?.removeEventListener('abort', abort);
    };
    const abort = () => {
      cleanup();
      if (!job.listeners.size) {
        if (jobs.get(key) === job) jobs.delete(key);
        job.controller.abort();
      }
      reject(signal.reason);
    };
    job.listeners.add(listener);
    signal?.addEventListener('abort', abort, { once: true });
    if (job.snapshot) listener(job.snapshot);
    job.done.then((value) => {
      cleanup();
      resolve(value);
    }, (error) => {
      cleanup();
      reject(error);
    });
  });
}

function result(status, files = new Map(), details = {}) {
  return {
    status,
    ...details,
    lookup(file, start, end) {
      const entry = files.get(file.path);
      if (!entry || entry.url !== file.url || entry.size !== file.size || entry.etag !== file.etag) return;
      for (const span of entry.spans) {
        if (span.start >= end) return;
        if (span.end <= start) continue;
        const from = Math.max(start, span.start);
        return {
          start: from,
          bytes: span.bytes.subarray(from - span.start, Math.min(end, span.end) - span.start),
        };
      }
    },
  };
}

export function createStartupBundleLoader(
  {
    profile,
    fetcher = (...args) => fetch(...args),
    openCache = () => globalThis.caches?.open(cacheName),
    locks = globalThis.navigator?.locks,
  } = {},
) {
  if (
    !profile ||
    ![profile.manifestRevision, profile.assetRevision].every((value) => typeof value === 'string' && revisionPattern.test(value)) ||
    typeof profile.indexHash !== 'string' || !digestPattern.test(profile.indexHash) ||
    (profile.hub !== undefined && (typeof profile.hub !== 'string' || !hubPattern.test(profile.hub)))
  ) throw new TypeError('Invalid startup bundle profile');

  const jobs = new Map();
  const verified = new Map();
  let lastIndex;

  async function readIndex(url, disk, signal) {
    if (lastIndex?.url === url.href) return lastIndex.value;
    return share(jobs, url.href, async (sharedSignal) => {
      const key = new URL(url);
      key.searchParams.set('sha256', profile.indexHash);
      const bytes = await verifiedContent({
        disk,
        locks,
        key: key.href,
        address: url.href,
        hash: profile.indexHash,
        limit: maxIndexBytes,
        exact: false,
        signal: sharedSignal,
        fetcher,
      });
      try {
        const value = validateIndex(bytes, profile);
        lastIndex = { url: url.href, value };
        return value;
      } catch (error) {
        error.badIndex = true;
        throw error;
      }
    }, signal);
  }

  function readBundle(bundle, address, disk, signal, progress) {
    const expectedWire = bundle.wireSize ?? bundle.size;
    const memory = verified.get(bundle.sha256);
    if (memory) {
      progress({ loaded: expectedWire, cached: expectedWire, downloaded: 0 });
      return memory;
    }
    return share(
      jobs,
      address,
      async (sharedSignal, publish) => {
        const bytes = await verifiedContent({
          disk,
          locks,
          key: address,
          address,
          hash: bundle.sha256,
          limit: bundle.size,
          wireLimit: expectedWire,
          encoding: bundle.encoding,
          exact: true,
          signal: sharedSignal,
          fetcher,
          progress: publish,
        });
        sharedSignal.throwIfAborted();
        verified.set(bundle.sha256, bytes);
        return bytes;
      },
      signal,
      progress,
    );
  }

  return async function loadStartupBundles(
    manifest,
    { indexUrl = new URL('./startup/index.json', globalThis.location.href), signal, onProgress } = {},
  ) {
    signal?.throwIfAborted();
    const url = new URL(indexUrl, globalThis.location?.href);
    const origin = url.origin;
    if (globalThis.location && origin !== globalThis.location.origin) {
      return result('unavailable', undefined, { reason: 'invalid-index' });
    }
    const mounted = new Map(manifest.files.map((file) => [file.path, file]));
    if (![...mounted.values()].some((f) => sourceUrl(f, origin, profile))) return result('incompatible');
    let disk;
    try {
      disk = await openCache();
    } catch { /* Verified in-memory bundles also work without Cache Storage. */ }
    signal?.throwIfAborted();
    let index;
    try {
      index = await readIndex(url, disk, signal);
    } catch (error) {
      signal?.throwIfAborted();
      let reason = 'index-fetch';
      if (error.status === 404) reason = 'index-missing';
      else if (error.badIndex || error.badDigest) reason = 'invalid-index';
      return result('unavailable', undefined, { reason });
    }
    const files = new Map();
    for (const entry of index.files) {
      const source = mounted.get(entry.path);
      const matched = sourceUrl(source, origin, profile, entry);
      if (!matched || source.size !== entry.size) return result('incompatible');
      files.set(entry.path, { ...entry, url: matched, etag: source.etag, spans: [] });
    }
    const total = index.bundles.reduce((n, b) => n + (b.wireSize ?? b.size), 0);
    const errors = [];
    const progress = index.bundles.map(() => ({ loaded: 0, downloaded: 0, cached: 0, ready: false }));
    const report = () =>
      onProgress?.({
        total,
        bundleCount: progress.length,
        loaded: progress.reduce((n, p) => n + p.loaded, 0),
        downloaded: progress.reduce((n, p) => n + p.downloaded, 0),
        cached: progress.reduce((n, p) => n + p.cached, 0),
        bundlesReady: progress.filter((p) => p.ready).length,
      });
    report();
    await Promise.all(index.bundles.map(async (bundle, i) => {
      const suffix = bundle.encoding === 'gzip' ? '.bin.gz' : '.bin';
      const address = new URL(bundle.sha256 + suffix, url).href;
      const state = progress[i];
      let bytes;
      try {
        bytes = await readBundle(bundle, address, disk, signal, (snapshot) => {
          Object.assign(state, snapshot);
          report();
        });
      } catch (error) {
        signal?.throwIfAborted();
        errors.push({ bundle: bundle.sha256, error: error.message });
        state.loaded = 0;
        report();
        return;
      }
      let cursor = 0;
      for (const [file, start, length] of bundle.spans) {
        files.get(index.files[file].path).spans.push({
          start,
          end: start + length,
          bytes: bytes.subarray(cursor, cursor + length),
        });
        cursor += length;
      }
      state.ready = true;
      state.loaded = bundle.wireSize ?? bundle.size;
      report();
    }));
    signal?.throwIfAborted();
    for (const file of files.values()) file.spans.sort((a, b) => a.start - b.start);
    return result(errors.length ? 'partial' : 'ready', files, { errors, total });
  };
}
