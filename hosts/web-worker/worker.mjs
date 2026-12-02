import { cloudAuth, cloudSession, purgeCloudAuth } from './cloud-auth.mjs';
import { cloudRepository, cleanupCloudRepository } from './cloud-repository.mjs';

const datasetPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}\/[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/;
const revisionPattern = /^[0-9a-f]{40}$/;
const strongTag = /^"[\x21\x23-\x7e\x80-\xff]*"$/;
const maxManifestBytes = 512 * 1024;
const maxRangeBytes = 16 * 1024 * 1024;
const maxWholeBytes = 1024 * 1024;
const immutable = 'public, max-age=31536000, immutable, no-transform';
const cloudPath = '/api/cloud-save/v1';
const isolation = {
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
};

async function cloudFetch(request, env, path) {
  const error = (status, code) => Response.json({ error: code }, { status });
  let response;
  try {
    if (!env.CLOUD_SAVE_DB || !env.CLOUD_SAVE_BUCKET) response = error(503, 'not-configured');
    else if (path.startsWith('/auth/')) response = await cloudAuth(request, env, path);
    else {
      const user = await cloudSession(request, env);
      if (!user) response = error(401, 'unauthorized');
      else if (request.headers.get('X-WA2-Cloud-Account') !== user.id) response = error(409, 'account-changed');
      else response = await cloudRepository(request, env, path, user);
    }
  } catch {
    response = error(503, 'cloud-unavailable');
  }
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(isolation)) headers.set(key, value);
  headers.set('Cache-Control', 'private, no-store');
  headers.set('Referrer-Policy', 'no-referrer');
  return new Response(response.body, { status: response.status, headers });
}

function failure(status, reason, extra) {
  return new Response(null, {
    status,
    headers: { ...isolation, 'Cache-Control': 'no-store', 'X-WA2-Error': reason, ...extra },
  });
}

function safePath(path) {
  return typeof path === 'string' && path.length <= 1024 && !/[\\:%?#\x00-\x1f\x7f]/u.test(path) &&
    path.split('/').every((part) => part && part !== '.' && part !== '..');
}

function encoded(path) {
  return path.split('/').map(encodeURIComponent).join('/');
}

function parseCatalog(bytes, revision, hub) {
  const source = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (source?.version !== 1 || !Array.isArray(source.files) || source.files.length > 4096) {
    throw Error('Bad catalog');
  }
  const entries = new Map(), publicFiles = [];
  for (const file of source.files) {
    if (
      !safePath(file?.path) || entries.has(file.path) || !Number.isSafeInteger(file.size) || file.size < 0 ||
      typeof file.etag !== 'string' || !strongTag.test(file.etag) || typeof file.url !== 'string' ||
      !file.url.startsWith(hub)
    ) throw Error('Bad catalog entry');
    const assetRevision = file.url.slice(hub.length, hub.length + 40);
    const path = encoded(file.path);
    if (!revisionPattern.test(assetRevision) || file.url !== hub + assetRevision + '/' + path) {
      throw Error('Unpinned object');
    }
    entries.set(file.path, { url: file.url, size: file.size, etag: file.etag });
    publicFiles.push({
      path: file.path,
      url: '/assets/' + revision + '/' + path,
      size: file.size,
      etag: file.etag,
    });
  }
  return { entries, json: new TextEncoder().encode(JSON.stringify({ version: 1, files: publicFiles })) };
}

function trustedRedirect(url) {
  return url.protocol === 'https:' && !url.username && !url.password && !url.port &&
    (url.hostname === 'huggingface.co' || url.hostname.endsWith('.hf.co') ||
      /^cdn-lfs(?:-[a-z0-9-]+)?\.huggingface\.co$/.test(url.hostname));
}

async function fetchHub(url, headers, signal, upstream) {
  signal = AbortSignal.any([signal, AbortSignal.timeout(120000)]);
  for (let hop = 0; hop <= 5; hop++) {
    // Build fresh headers even on the first hop. Never forward origin
    // cookies, Authorization, Host or client-supplied routing headers.
    const response = await upstream(url, { headers, redirect: 'manual', signal, cache: 'no-store' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    await response.body?.cancel();
    const location = response.headers.get('Location');
    if (!location) throw Error('Missing Hub redirect');
    const next = new URL(location, url);
    if (!trustedRedirect(next)) throw Error('Unexpected Hub redirect');
    url = next.href;
  }
  throw Error('Too many Hub redirects');
}

async function catalogBytes(response) {
  if (
    response.status !== 200 || !response.body || Number(response.headers.get('Content-Length')) > maxManifestBytes
  ) {
    await response.body?.cancel();
    throw Error('Invalid manifest response');
  }
  const chunks = [], reader = response.body.getReader();
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxManifestBytes) {
        await reader.cancel();
        throw Error('Oversized manifest');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const result = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    result.set(chunk, at);
    at += chunk.byteLength;
  }
  return result;
}

function cacheKey(origin, dataset, route) {
  // No Range, cookies, query, or conditional headers on these internal keys.
  return new Request(origin + '/assets/.edge-cache/v2/' + dataset + '/' + route);
}

async function cached(cache, key) {
  try {
    return await cache?.match(key);
  } catch {
    return undefined;
  }
}

function condition(request, etag) {
  const matches = (value, weak) =>
    value.trim() === '*' ||
    (value.match(/(?:W\/)?"[^"]*"/g) ?? []).some((tag) => (weak ? tag.replace(/^W\//, '') : tag) === etag);
  const match = request.headers.get('If-Match'), none = request.headers.get('If-None-Match');
  if (match !== null && !matches(match, false)) return 412;
  if (none !== null && matches(none, true)) return 304;
  return 0;
}

function selectRange(value, size) {
  // A single range is the transport used by the game. Clamp the inclusive
  // HTTP end to EOF before converting to a half-open JS interval.
  const match = /^bytes=(\d*)-(\d*)$/i.exec(value.trim());
  if (!match || (!match[1] && !match[2]) || !size) return;
  if (!match[1]) {
    const length = Number(match[2]);
    return length ? [Math.max(0, size - length), size] : undefined;
  }
  const start = Number(match[1]);
  const end = match[2] ? Math.min(size, Number(match[2]) + 1) : size;
  if (start < end) return [start, end];
}

// Stream with bounded buffering and verify the actual length, including EOF.
// The cache and client advance together. A failed/disabled cache sink drops
// out without interrupting the client. Workers uses FixedLengthStream to
// retain Content-Length on the wire and to reject incomplete cache entries.
function streamRange(source, size, etag, key, cache, ctx, FixedStream) {
  const makePipe = () => FixedStream ? new FixedStream(size) : new TransformStream();
  const client = makePipe(), writer = client.writable.getWriter(), reader = source.getReader();
  let disk, cacheFinished;
  if (cache) {
    const storage = makePipe();
    const sink = storage.writable.getWriter();
    disk = sink;
    const stored = new Response(storage.readable, {
      headers: {
        'Content-Type': 'application/octet-stream',
        'Cache-Control': immutable,
        'Content-Length': String(size),
        ETag: etag,
      },
    });
    // Some caches decline a put without consuming its stream. Unblock its
    // writer whether the cache committed, declined or raised an exception.
    cacheFinished = Promise.resolve().then(() => cache.put(key, stored)).catch(() => {}).finally(async () => {
      disk = undefined;
      if (!storage.readable.locked) await storage.readable.cancel().catch(() => {});
      await sink.abort().catch(() => {});
    });
    ctx.waitUntil(cacheFinished);
  }
  ctx.waitUntil((async () => {
    let received = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.byteLength;
        if (received > size) throw Error('Oversized object range');
        const cacheWrite = disk && Promise.race([
          disk.write(value).catch(() => {
            disk = undefined;
          }),
          cacheFinished,
        ]);
        await Promise.all([writer.write(value), cacheWrite]);
      }
      if (received !== size) throw Error('Truncated object range');
      await Promise.all([writer.close(), disk?.close().catch(() => {})]);
    } catch (error) {
      await Promise.allSettled([writer.abort(error), disk?.abort(error), reader.cancel(error)]);
    } finally {
      reader.releaseLock();
    }
  })());
  return client.readable;
}

export function createWorker(
  { upstream = fetch, getCache = () => globalThis.caches?.default, fixedStream = globalThis.FixedLengthStream } =
    {},
) {
  // Immutable, bounded, public catalog metadata only. Never retain a Request,
  // Response, Stream or request-scoped promise across Worker invocations.
  const catalogs = new Map();

  async function catalog(origin, dataset, revision, cache, request) {
    const identity = dataset + '/' + revision;
    const known = catalogs.get(identity);
    if (known) return known;
    const hub = 'https://huggingface.co/datasets/' + dataset + '/resolve/';
    const key = cacheKey(origin, dataset, 'catalog/' + revision);
    const hit = await cached(cache, key);
    let value;
    if (hit) {
      try {
        value = parseCatalog(await catalogBytes(hit), revision, hub);
      } catch { /* Reload invalid metadata. */ }
    }
    if (!value) {
      const response = await fetchHub(
        hub + revision + '/manifest.json',
        { 'Accept-Encoding': 'identity' },
        request.signal,
        upstream,
      );
      const raw = await catalogBytes(response);
      value = parseCatalog(raw, revision, hub);
      try {
        await cache?.put(
          key,
          new Response(raw, { headers: { 'Content-Type': 'application/json', 'Cache-Control': immutable } }),
        );
      } catch { /* Future isolates can still load the pinned Hub manifest. */ }
    }
    if (catalogs.size >= 9) catalogs.delete(catalogs.keys().next().value);
    catalogs.set(identity, value);
    return value;
  }

  return {
    async fetch(request, env, ctx) {
      const url = new URL(request.url);
      if (url.pathname.startsWith(cloudPath + '/')) return cloudFetch(request, env, url.pathname.slice(cloudPath.length));
      if (!url.pathname.startsWith('/assets/')) {
        const asset = await env.ASSETS.fetch(request);
        const headers = new Headers(asset.headers);
        for (const [key, value] of Object.entries(isolation)) headers.set(key, value);
        return new Response(asset.body, { status: asset.status, statusText: asset.statusText, headers });
      }
      if (!['GET', 'HEAD'].includes(request.method)) return failure(405, 'method', { Allow: 'GET, HEAD' });
      const { HF_DATASET: dataset, HF_MANIFEST_REVISION: current, HF_PREVIOUS_MANIFEST_REVISIONS: previousList } = env;
      if (dataset === undefined && current === undefined && previousList === undefined)
        return failure(503, 'not-configured');
      if (typeof dataset !== 'string' || !datasetPattern.test(dataset) ||
          typeof current !== 'string' || !revisionPattern.test(current) ||
          (previousList !== undefined && typeof previousList !== 'string')) return failure(503, 'configuration');
      const previous = (previousList ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      if (previous.length > 8 || !previous.every((s) => revisionPattern.test(s))) return failure(503, 'configuration');
      const listing = url.pathname === '/assets/manifest.json';
      const [, , rev, ...parts] = url.pathname.split('/');
      let path;
      if (!listing) {
        if (rev !== current && !previous.includes(rev)) return failure(404, 'unknown-version');
        try {
          path = parts.map(decodeURIComponent).join('/');
        } catch {
          return failure(404, 'unknown-path');
        }
        if (!safePath(path) || encoded(path) !== parts.join('/')) return failure(404, 'unknown-path');
      }
      const cache = getCache();
      try {
        const result = await catalog(url.origin, dataset, listing ? current : rev, cache, request);
        if (listing) {
          const etag = '"manifest-v1-' + dataset + '-' + current + '"';
          const headers = {
            ...isolation,
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'public, max-age=60, must-revalidate',
            ETag: etag,
          };
          const status = condition(request, etag);
          if (status === 412) return failure(412, 'precondition', { ETag: etag });
          if (status) return new Response(null, { status, headers });
          headers['Content-Length'] = String(result.json.byteLength);
          return new Response(request.method === 'HEAD' ? null : result.json, { headers });
        }
        const file = result.entries.get(path);
        if (!file) return failure(404, 'unknown-path');
        const headers = {
          ...isolation,
          'Content-Type': 'application/octet-stream',
          'Accept-Ranges': 'bytes',
          'Cache-Control': immutable,
          ETag: file.etag,
        };
        const status = condition(request, file.etag);
        if (status === 412) return failure(412, 'precondition', { ETag: file.etag });
        if (status) return new Response(null, { status, headers });
        const range = request.headers.get('Range'), validator = request.headers.get('If-Range');
        const partial = range !== null && (validator === null || validator === file.etag);
        const bounds = partial ? selectRange(range, file.size) : [0, file.size];
        if (!bounds) {
          return failure(416, 'invalid-range', {
            'Content-Range': 'bytes */' + file.size,
            'Accept-Ranges': 'bytes',
            ETag: file.etag,
          });
        }
        const [start, end] = bounds, length = end - start;
        const httpRange = 'bytes ' + start + '-' + (end - 1) + '/' + file.size;
        if (partial) headers['Content-Range'] = httpRange;
        headers['Content-Length'] = String(length);
        const responseStatus = partial ? 206 : 200;
        if (request.method === 'HEAD' || length === 0) {
          return new Response(null, {
            status: responseStatus,
            headers,
          });
        }
        if (length > (partial ? maxRangeBytes : maxWholeBytes)) {
          return failure(413, 'bounded-range-required', {
            'Accept-Ranges': 'bytes',
            ETag: file.etag,
          });
        }
        const key = cacheKey(url.origin, dataset, 'range/' + rev + '/' + start + '-' + end + '/' + encoded(path));
        const hit = await cached(cache, key);
        if (
          hit?.status === 200 && hit.body && hit.headers.get('Content-Length') === String(length) &&
          hit.headers.get('ETag') === file.etag
        ) {
          headers['X-WA2-Cache'] = 'HIT';
          return new Response(hit.body, { status: responseStatus, headers });
        }
        await hit?.body?.cancel();
        const remote = await fetchHub(
          file.url,
          { 'Accept-Encoding': 'identity', Range: 'bytes=' + start + '-' + (end - 1) },
          request.signal,
          upstream,
        );
        const encoding = remote.headers.get('Content-Encoding');
        if (
          remote.status !== 206 || !remote.body || remote.headers.get('ETag') !== file.etag ||
          remote.headers.get('Content-Range') !== httpRange ||
          remote.headers.get('Content-Length') !== String(length) ||
          (encoding && encoding.toLowerCase() !== 'identity')
        ) {
          await remote.body?.cancel();
          return failure(502, 'upstream-range');
        }
        headers['X-WA2-Cache'] = 'MISS';
        return new Response(streamRange(remote.body, length, file.etag, key, cache, ctx, fixedStream), {
          status: responseStatus,
          headers,
        });
      } catch {
        return failure(502, 'upstream-unavailable');
      }
    },
  };
}

export default {
  ...createWorker(),
  async scheduled(_controller, env) {
    if (!env.CLOUD_SAVE_DB || !env.CLOUD_SAVE_BUCKET) return;
    await Promise.all([purgeCloudAuth(env), cleanupCloudRepository(env)]);
  },
};
