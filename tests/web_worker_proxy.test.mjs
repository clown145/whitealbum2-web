import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorker } from '../hosts/web-worker/worker.mjs';

const origin = 'https://play.example.org';
const dataset = 'example/asset-fixture';
const hub = 'https://huggingface.co/datasets/' + dataset + '/resolve/';
const active = '1'.repeat(40), old = '2'.repeat(40), assets = '3'.repeat(40);
const large = 'IC/VOICE.PAK', small = 'grp/a b.tga';
const assetUrl = (path) => hub + assets + '/' + path.split('/').map(encodeURIComponent).join('/');
const pathUrl = (path, revision = active) =>
  '/assets/' + revision + '/' + path.split('/').map(encodeURIComponent).join('/');
const entries = [{ path: large, size: 1840000000, etag: '"voice"', url: assetUrl(large) }, {
  path: small,
  size: 300,
  etag: '"a,b"',
  url: assetUrl(small),
}];
const sample = (start, length) => Uint8Array.from({ length }, (_, i) => (start + i) % 239);

function fixture(extra = {}) {
  const records = new Map(), calls = [], staticCalls = [];
  const cache = {
    async match(key) {
      assert.equal(new URL(key.url).origin, origin);
      assert.equal(key.headers.has('Range'), false);
      const saved = records.get(key.url);
      return saved ? new Response(saved.bytes, { headers: saved.headers }) : undefined;
    },
    async put(key, response) {
      assert.equal(key.method, 'GET');
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('Content-Range'), null);
      assert.match(response.headers.get('Cache-Control'), /max-age=31536000/);
      const bytes = new Uint8Array(await response.arrayBuffer());
      records.set(key.url, { bytes, headers: new Headers(response.headers) });
    },
  };
  const upstream = async (url, init) => {
    calls.push({ url, range: init.headers.Range });
    assert.equal(init.redirect, 'manual');
    assert.deepEqual(
      Object.keys(init.headers).sort(),
      init.headers.Range ? ['Accept-Encoding', 'Range'] : ['Accept-Encoding'],
    );
    assert.equal(init.headers['Accept-Encoding'], 'identity');
    if (url.endsWith('/manifest.json')) {
      if (extra.catalog) return extra.catalog(url);
      return Response.json({ version: 1, files: entries });
    }
    const file = entries.find((f) => f.url === url);
    if (file) {
      return new Response(null, {
        status: 302,
        headers: {
          Location: extra.redirect ??
            'https://us.aws.cdn.hf.co/blob/' + entries.indexOf(file) + '?signature=secret',
        },
      });
    }
    const entry = entries[Number(new URL(url).pathname.split('/').at(-1))];
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
    const start = Number(a), n = Number(b) - start + 1;
    const headers = {
      ETag: entry.etag,
      'Content-Length': String(n),
      'Content-Range': 'bytes ' + a + '-' + b + '/' + entry.size,
    };
    if (extra.remote) return extra.remote({ start, n, headers });
    return new Response(sample(start, n), { status: 206, headers });
  };
  const env = {
    HF_DATASET: dataset,
    HF_MANIFEST_REVISION: active,
    ASSETS: {
      fetch: async (req) => {
        staticCalls.push(req.url);
        return new Response('static', { headers: { 'Content-Type': 'text/html' } });
      },
    },
  };
  const make = () => createWorker({ upstream, getCache: () => extra.cache ?? cache });
  const worker = make();
  async function request(path, init = {}, instance = worker) {
    const pending = [];
    const response = await instance.fetch(new Request(origin + path, init), env, {
      waitUntil: (p) => pending.push(p),
    });
    return { response, finish: () => Promise.all(pending) };
  }
  async function read(path, range, init = {}, instance = worker) {
    const { response, finish } = await request(path, {
      ...init,
      headers: { ...init.headers, ...(range && { Range: range }) },
    }, instance);
    const bytes = new Uint8Array(await response.arrayBuffer());
    await finish();
    return { response, bytes };
  }
  return { read, request, env, records, calls, make, staticCalls };
}

test('without an explicit Hub dataset and revision the Worker makes no upstream request', async () => {
  const f = fixture();
  delete f.env.HF_DATASET;
  const incomplete = await f.read('/assets/manifest.json');
  assert.equal(incomplete.response.status, 503);
  assert.equal(incomplete.response.headers.get('X-WA2-Error'), 'configuration');
  f.env.HF_DATASET = 'example/asset-fixture?x=y';
  assert.equal((await f.read('/assets/manifest.json')).response.status, 503);
  delete f.env.HF_DATASET;
  delete f.env.HF_MANIFEST_REVISION;
  const absent = await f.read('/assets/manifest.json');
  assert.equal(absent.response.status, 503);
  assert.equal(absent.response.headers.get('X-WA2-Error'), 'not-configured');
  assert.equal(f.calls.length, 0);
});

test('catalog validators and cached metadata are scoped to the configured dataset', async () => {
  const f = fixture({ catalog: url => {
    const base = url.slice(0, url.lastIndexOf('/resolve/') + '/resolve/'.length);
    return Response.json({ version: 1, files: entries.map(file => ({ ...file, url: file.url.replace(hub, base) })) });
  } });
  const { response: initial } = await f.read('/assets/manifest.json');
  assert.equal(initial.status, 200);
  f.env.HF_DATASET = 'example/another-fixture';
  const headers = { 'If-None-Match': initial.headers.get('ETag') };
  const { response: alternate } = await f.read('/assets/manifest.json', undefined, { headers });
  assert.equal(alternate.status, 200);
  assert.notEqual(alternate.headers.get('ETag'), initial.headers.get('ETag'));
  assert.match(f.calls[1].url, /\/datasets\/example\/another-fixture\//);
  assert.equal(f.records.size, 2);
  assert.equal((await f.read('/assets/manifest.json', undefined, {}, f.make())).response.status, 200);
  assert.equal(f.calls.length, 2);
});

test('a pinned manifest exposes only canonical same-origin object paths; static fallback retains isolation', async () => {
  const f = fixture();
  const { response, bytes } = await f.read('/assets/manifest.json');
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)).files.map((f) => f.url), [
    pathUrl(large),
    pathUrl(small),
  ]);
  assert.equal(f.calls.length, 1);
  const conditional = await f.read('/assets/manifest.json', undefined, {
    headers: { 'If-None-Match': response.headers.get('ETag') },
  });
  assert.equal(conditional.response.status, 304);
  assert.equal((await f.read('/assets/manifest.json', undefined, { method: 'HEAD' }, f.make())).bytes.length, 0);
  assert.equal(f.calls.length, 1);
  const home = await f.read('/');
  assert.equal(new TextDecoder().decode(home.bytes), 'static');
  assert.equal(home.response.headers.get('Cross-Origin-Opener-Policy'), 'same-origin');
  assert.equal(home.response.headers.get('Cross-Origin-Embedder-Policy'), 'require-corp');
  assert.equal(f.staticCalls.length, 1);
});

test('real 206 bytes are cached as complete private-keyed 200s, then returned as discrete public 206s', async () => {
  const f = fixture(), path = pathUrl(large);
  const first = await f.read(path, 'bytes=12-45', {
    headers: { Authorization: 'Bearer private', Cookie: 'key=value' },
  });
  assert.equal(first.response.status, 206);
  assert.equal(first.response.headers.get('Content-Range'), 'bytes 12-45/1840000000');
  assert.equal(first.response.headers.get('Content-Length'), '34');
  assert.equal(first.response.headers.get('ETag'), '"voice"');
  assert.equal(first.response.headers.get('X-WA2-Cache'), 'MISS');
  assert.deepEqual(first.bytes, sample(12, 34));
  assert.equal(f.calls.length, 3);
  const warm = await f.read(path + '?ignore=1', 'bytes=12-45', {}, f.make());
  assert.equal(warm.response.headers.get('X-WA2-Cache'), 'HIT');
  assert.deepEqual(warm.bytes, first.bytes);
  assert.equal(f.calls.length, 3);
  const overlap = await f.read(path, 'bytes=13-44');
  assert.equal(overlap.response.headers.get('X-WA2-Cache'), 'MISS');
  assert.deepEqual(overlap.bytes, sample(13, 32));
  assert.equal(f.calls.length, 5);
  assert.equal(f.records.size, 3);
  assert.ok([...f.records.keys()].every((k) => !k.includes('?') && !k.includes('secret')));
});

test('range syntax, bounded full reads, HEAD and validators work without an object fetch', async () => {
  const f = fixture(), a = pathUrl(large), b = pathUrl(small);
  const head = await f.read(a, undefined, { method: 'HEAD' });
  assert.equal(head.response.headers.get('Content-Length'), '1840000000');
  assert.equal(head.bytes.length, 0);
  const partialHead = await f.read(a, 'bytes=2-15', { method: 'HEAD' });
  assert.equal(partialHead.response.status, 206);
  assert.equal(partialHead.response.headers.get('Content-Length'), '14');
  for (const range of ['bytes=1840000000-', 'bytes=9-3', 'bits=0-1', 'bytes=-0', 'bytes=0-4,8-10']) {
    const r = await f.read(a, range);
    assert.equal(r.response.status, 416);
    assert.equal(r.response.headers.get('Content-Range'), 'bytes */1840000000');
  }
  assert.equal((await f.read(a)).response.status, 413);
  assert.equal((await f.read(a, 'bytes=10-')).response.status, 413);
  assert.equal((await f.read(a, 'bytes=0-7', { headers: { 'If-Range': '"wrong"' } })).response.status, 413);
  assert.equal(
    (await f.read(b, 'bytes=0-7', { headers: { 'If-None-Match': '"other", W/"a,b"' } })).response.status,
    304,
  );
  assert.equal((await f.read(b, 'bytes=0-7', { headers: { 'If-Match': 'W/"a,b"' } })).response.status, 412);
  assert.equal((await f.read(b, undefined, { method: 'POST' })).response.status, 405);
  assert.equal(f.calls.length, 1);
  const suffix = await f.read(b, 'bytes=-8');
  assert.deepEqual(suffix.bytes, sample(292, 8));
  const clamped = await f.read(b, 'bytes=292-999999999999999999999999');
  assert.equal(clamped.response.headers.get('Content-Range'), 'bytes 292-299/300');
  assert.equal(clamped.response.headers.get('X-WA2-Cache'), 'HIT');
  const full = await f.read(b, 'bytes=22-49', { headers: { 'If-Range': '"obsolete"' } });
  assert.equal(full.response.status, 200);
  assert.equal(full.response.headers.get('Content-Range'), null);
  assert.deepEqual(full.bytes, sample(0, 300));
  assert.equal((await f.read(b, 'bytes=0-299')).response.headers.get('X-WA2-Cache'), 'HIT');
});

test('only configured revisions, canonical paths, pinned assets and Hub-owned redirect hosts are accepted', async () => {
  const f = fixture();
  for (
    const bad of [
      pathUrl(large, old),
      '/assets/.edge-cache/v1/foo',
      '/assets/' + active + '/IC%2FVOICE.PAK',
      '/assets/' + active + '/https%3A%2F%2Fexample.com',
      '/assets/' + active + '/%25foo',
    ]
  ) {
    assert.equal((await f.read(bad, 'bytes=0-0')).response.status, 404);
  }
  assert.equal(f.calls.length, 0);
  assert.equal((await f.read(pathUrl('not-listed'), 'bytes=0-0')).response.status, 404);
  assert.equal(f.calls.length, 1);
  f.env.HF_PREVIOUS_MANIFEST_REVISIONS = old;
  assert.equal((await f.read(pathUrl(large, old), 'bytes=0-0')).response.status, 206);
  assert.ok(f.calls[1].url === hub + old + '/manifest.json');
  for (
    const redirect of [
      'https://cdn.hf.co.attacker.test/thing',
      'http://us.aws.cdn.hf.co/blob',
      'https://huggingface.co:444/',
      'https://person@huggingface.co/secret',
      'https://127.0.0.1/',
    ]
  ) {
    const x = fixture({ redirect });
    assert.equal((await x.read(pathUrl(large), 'bytes=0-7')).response.status, 502);
    assert.equal(x.calls.length, 2);
  }
  for (
    const bad of [
      'https://evil.test/a',
      'https://huggingface.co/datasets/other/resolve/' + assets + '/a',
      hub + 'main/IC/VOICE.PAK',
      assetUrl(large) + '?download=1',
    ]
  ) {
    const x = fixture({ catalog: () => Response.json({ version: 1, files: [{ ...entries[0], url: bad }] }) });
    assert.equal((await x.read('/assets/manifest.json')).response.status, 502);
    assert.equal(x.records.size, 0);
  }
});

test('bad upstream status/identity/length/encoding and oversized manifests never seed the cache', async () => {
  for (
    const change of [(h) => {
      h.ETag = 'W/"voice"';
    }, (h) => {
      h['Content-Range'] = 'bytes 2-18/100';
    }, (h) => {
      h['Content-Encoding'] = 'gzip';
    }, (h) => {
      delete h['Content-Length'];
    }]
  ) {
    const f = fixture({
      remote: ({ n, headers }) => {
        change(headers);
        return new Response(new Uint8Array(n), { status: 206, headers });
      },
    });
    assert.equal((await f.read(pathUrl(large), 'bytes=1-10')).response.status, 502);
    assert.equal(f.records.size, 1);
  }
  let cancelled = false;
  const f = fixture({
    remote: () =>
      new Response(
        new ReadableStream({
          cancel() {
            cancelled = true;
          },
        }),
      ),
  });
  assert.equal((await f.read(pathUrl(large), 'bytes=1-10')).response.status, 502);
  assert.equal(cancelled, true);
  const big = fixture({ catalog: () => new Response(new Uint8Array(513 * 1024)) });
  assert.equal((await big.read('/assets/manifest.json')).response.status, 502);
  assert.equal(big.records.size, 0);
});

test('truncated or overlong streamed payloads fail both the response and cache put; unavailable cache still serves data', async () => {
  for (const amount of [9, 11]) {
    const f = fixture({
      remote: ({ headers }) => new Response(new Uint8Array(amount), { status: 206, headers }),
    });
    const { response, finish } = await f.request(pathUrl(large), { headers: { Range: 'bytes=10-19' } });
    await assert.rejects(response.arrayBuffer());
    await finish();
    assert.equal(f.records.size, 1);
  }
  for (
    const put of [async () => {
      throw Error('disabled');
    }, async () => {}]
  ) {
    const f = fixture({ cache: { match: async () => undefined, put } });
    const res = await f.read(pathUrl(large), 'bytes=20-29');
    assert.deepEqual(res.bytes, sample(20, 10));
  }
});
