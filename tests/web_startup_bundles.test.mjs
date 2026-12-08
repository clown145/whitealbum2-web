import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createStartupBundleLoader } from '../platform/web/startup-bundles.mjs';
import { normalizeManifest, RemotePakStore } from '../platform/web/remote-pak.mjs';

const digest = (data) => createHash('sha256').update(data).digest('hex');
const origin = 'https://game.example', rev = '1'.repeat(40), objects = '2'.repeat(40);
const fixtureHub = 'https://huggingface.co/datasets/example/asset-fixture/resolve/';
const name = 'test.pak', localHash = 'a'.repeat(64);
const address = origin + '/startup/index.json';
const fileUrl = (host) => host + '/assets/' + rev + '/' + name;
const entry = { path: name, size: 24, etag: '"sample"', localSha256: localHash };
const manifest = { version: 1, files: [{ ...entry, url: fileUrl(origin) }] };
function fixture() {
  const sections = [Buffer.from([0, 1, 2, 3]), Buffer.from([8, 9, 10, 11])];
  const bundles = sections.map((bytes, i) => ({
    sha256: digest(bytes),
    size: bytes.length,
    spans: [[0, i * 8, 4]],
  }));
  const index = Buffer.from(
    JSON.stringify({ version: 1, assetRevision: objects, manifestRevision: rev, files: [entry], bundles }),
  );
  const profile = { manifestRevision: rev, assetRevision: objects, indexHash: digest(index) };
  const paths = new Map(bundles.map((b, i) => [b.sha256 + '.bin', sections[i]]));
  paths.set('index.json', index);
  const calls = [], values = new Map();
  const disk = {
    async match(key) {
      const bytes = values.get(key);
      return bytes ? new Response(bytes) : undefined;
    },
    async put(key, response) {
      values.set(key, new Uint8Array(await response.arrayBuffer()));
    },
    async delete(key) {
      return values.delete(key);
    },
  };
  const options = {
    profile,
    openCache: async () => disk,
    fetcher: async (url, opts) => {
      calls.push(url);
      const filename = new URL(url).pathname.split('/').at(-1);
      if (options.intercept) {
        const alt = await options.intercept(filename, opts);
        if (alt) return alt;
      }
      const body = paths.get(filename);
      if (!body) return new Response(null, { status: 404 });
      const mid = Math.ceil(body.length / 2);
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(body.subarray(0, mid));
          controller.enqueue(body.subarray(mid));
          controller.close();
        },
      });
      return new Response(stream, { headers: { 'Content-Length': String(body.length) } });
    },
  };
  return {
    options,
    sections,
    bundles,
    index,
    paths,
    calls,
    values,
    disk,
    make: () => createStartupBundleLoader(options),
  };
}

test('one verified copy survives ordinary RAM eviction and only actual gaps use Range', async () => {
  const f = fixture(), progress = [];
  const boot = await f.make()(manifest, { indexUrl: address, onProgress: (p) => progress.push(p) });
  assert.equal(boot.status, 'ready');
  assert.equal(f.calls.length, 3);
  assert.deepEqual(progress.at(-1), {
    total: 8,
    bundleCount: 2,
    loaded: 8,
    downloaded: 8,
    cached: 0,
    bundlesReady: 2,
  });
  assert.ok(progress.some((p) => p.loaded > 0 && p.loaded < 8 && p.bundlesReady < 2));
  const net = [];
  const store = new RemotePakStore(manifest, {
    startupCache: boot,
    maxCacheBytes: 3,
    maxCacheEntries: 1,
    fetch: async (url, init) => {
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range), start = Number(a), end = Number(b) + 1;
      net.push([start, end]);
      return new Response(Uint8Array.from({ length: end - start }, (_, i) => start + i), {
        status: 206,
        headers: { ETag: entry.etag, 'Content-Range': 'bytes ' + a + '-' + b + '/24' },
      });
    },
  });
  const bytes = await store.read(name, 0, 12);
  assert.deepEqual(Array.from(bytes), Array.from({ length: 12 }, (_, i) => i));
  bytes.fill(0xff);
  await store.read(name, 16, 4);
  assert.deepEqual(Array.from(await store.read(name, 8, 4)), [8, 9, 10, 11]);
  assert.deepEqual(net, [[4, 8], [16, 20]]);
  const warm = [];
  const reloaded = await f.make()(manifest, { indexUrl: address, onProgress: (p) => warm.push(p) });
  assert.equal(reloaded.status, 'ready');
  assert.equal(f.calls.length, 3);
  assert.equal(warm.at(-1).cached, 8);
  assert.equal(warm.at(-1).downloaded, 0);
});

test('a corrupt or interrupted bundle stays unavailable and retries only the missing bytes', async () => {
  const f = fixture(), fail = f.bundles[1].sha256 + '.bin';
  f.options.intercept = async (name) => name === fail ? new Response(Buffer.from([255, 255, 255, 255])) : null;
  const load = f.make();
  const failed = await load(manifest, { indexUrl: address });
  assert.equal(failed.status, 'partial');
  assert.equal(failed.errors.length, 1);
  assert.equal(failed.lookup(manifest.files[0], 8, 12), undefined);
  assert.ok(failed.lookup(manifest.files[0], 0, 4));
  assert.equal(f.values.size, 2);
  delete f.options.intercept;
  const stats = [];
  assert.equal((await load(manifest, { indexUrl: address, onProgress: (p) => stats.push(p) })).status, 'ready');
  assert.equal(f.calls.length, 4);
  assert.equal(stats.at(-1).cached, 4);
  assert.equal(stats.at(-1).downloaded, 4);
  f.values.set(new URL(fail, address).href, Buffer.alloc(4));
  assert.equal((await f.make()(manifest, { indexUrl: address })).status, 'ready');
  assert.equal(f.calls.length, 5);
  f.options.intercept = async (n) => n === fail ? new Response(Buffer.alloc(3)) : undefined;
  f.values.clear();
  assert.equal((await f.make()(manifest, { indexUrl: address })).status, 'partial');
});

test('immutable remote and loopback whole-file identities are distinct; incompatible objects never receive startup bytes', async () => {
  const f = fixture();
  const hubFile = { ...entry, url: fixtureHub + objects + '/' + name };
  assert.equal((await f.make()({ version: 1, files: [hubFile] }, { indexUrl: address })).status, 'incompatible');
  assert.equal(f.calls.length, 0);
  f.options.profile.hub = fixtureHub;
  const load = f.make();
  for (
    const [host, url, tag, expected] of [
      ['http://localhost:8081', 'http://localhost:8081/local/test.pak', '"' + localHash + '"', 'ready'],
      ['http://127.0.0.1:8081', 'http://127.0.0.1:8081/local/test.pak', '"incorrect"', 'incompatible'],
      [origin, origin + '/local/test.pak', '"' + localHash + '"', 'incompatible'],
      [origin, fileUrl(origin), '"' + localHash + '"', 'incompatible'],
      [origin, fileUrl(origin), entry.etag, 'ready'],
      [
        origin,
        hubFile.url,
        entry.etag,
        'ready',
      ],
      [origin, 'https://similar.example/assets/' + rev + '/' + name, entry.etag, 'incompatible'],
    ]
  ) {
    const file = { ...entry, url, etag: tag };
    const boot = await load({ version: 1, files: [file] }, { indexUrl: host + '/startup/index.json' });
    assert.equal(boot.status, expected);
    assert.equal(!!boot.lookup(file, 0, 4), expected === 'ready');
    assert.equal(boot.lookup({ ...file, etag: '"else"' }, 0, 4), undefined);
  }
  const unknown = await load({ version: 1, files: [] }, { indexUrl: address });
  assert.equal(unknown.status, 'incompatible');
  for (
    const [response, reason] of [[new Response(null, { status: 404 }), 'index-missing'], [
      new Response(null, { status: 502 }),
      'index-fetch',
    ], [new Response('bad-index'), 'invalid-index']]
  ) {
    f.values.clear();
    f.options.intercept = async () => response;
    assert.equal((await f.make()(manifest, { indexUrl: address })).reason, reason);
  }
});

test('the startup loader requires explicit immutable revisions, digest, and an optional canonical Hub URL', () => {
  const { profile } = fixture().options;
  assert.throws(() => createStartupBundleLoader(), /Invalid startup bundle profile/);
  for (const invalid of [{ manifestRevision: 'main' }, { assetRevision: 'main' }, { indexHash: '' },
    { hub: 'https://example.org/datasets/owner/repo/resolve/' }, { hub: fixtureHub + '?download=1' }]) {
    assert.throws(() => createStartupBundleLoader({ profile: { ...profile, ...invalid } }), /Invalid startup bundle profile/);
  }
});

test('concurrent loads coalesce each index and binary, and one subscriber can cancel independently', async () => {
  const f = fixture();
  let resolve;
  const held = new Promise((r) => {
    resolve = r;
  });
  let started;
  const firstStarted = new Promise((r) => {
    started = r;
  });
  f.options.intercept = async (n) => {
    if (n !== 'index.json') {
      started();
      await held;
    }
  };
  const load = f.make(), a = new AbortController(), b = new AbortController();
  const first = load(manifest, { indexUrl: address, signal: a.signal });
  const second = load(manifest, { indexUrl: address, signal: b.signal });
  await firstStarted;
  a.abort();
  await assert.rejects(first, { name: 'AbortError' });
  resolve();
  assert.equal((await second).status, 'ready');
  assert.equal(f.calls.length, 3);
});

test('independent tabs use the persistent content-addressed lock before fetching each bundle', async () => {
  const f = fixture(), locks = new Map();
  f.options.locks = {
    async request(key, options, fn) {
      const previous = locks.get(key) ?? Promise.resolve();
      const work = previous.catch(() => {}).then(() => {
        options.signal.throwIfAborted();
        return fn();
      });
      locks.set(key, work);
      return work;
    },
  };
  f.options.intercept = async () => {
    await delay(2);
  };
  const output = await Promise.all([
    f.make()(manifest, { indexUrl: address }),
    f.make()(manifest, { indexUrl: address }),
  ]);
  assert.ok(output.every((r) => r.status === 'ready'));
  assert.equal(f.calls.filter((u) => u.endsWith('.bin')).length, 2);
});

test(
  'both captured startup demand traces and the nine common UI assets replay byte-for-byte without PAK HTTP requests',
  {
    skip: !process.env.WA2_STARTUP_TRACE || !process.env.WA2_STARTUP_LOOP_TRACE || !process.env.WA2_AUDIO_ROOT ||
      !process.env.WA2_STARTUP_SITE,
  },
  async () => {
    const { readFile, open } = await import('node:fs/promises'), { resolve } = await import('node:path');
    const { pathToFileURL } = await import('node:url');
    const { uiPrefetchCandidates, createPrefetchResolver } = await import('../platform/web/prefetch-assets.mjs');
    const site = process.env.WA2_STARTUP_SITE, root = process.env.WA2_AUDIO_ROOT;
    const readJson = async (f) => JSON.parse(await readFile(f, 'utf8'));
    const idx = await readJson(resolve(site, 'startup/index.json'));
    const mounted = normalizeManifest({
      version: 1,
      files: idx.files.map((f) => ({ ...f, url: '/local/' + f.path, etag: '"' + f.localSha256 + '"' })),
    }, 'http://localhost');
    const { siteConfig } = await import(pathToFileURL(resolve(site, 'site-config.mjs')).href);
    const load = createStartupBundleLoader({
      profile: siteConfig.startup,
      fetcher: async (url) => new Response(await readFile(resolve(site, 'startup', new URL(url).pathname.split('/').at(-1)))),
    });
    const boot = await load(mounted, { indexUrl: 'http://localhost/startup/index.json' });
    assert.equal(boot.status, 'ready');
    const unexpected = [];
    const store = new RemotePakStore(mounted, {
      startupCache: boot,
      maxRangeBytes: 8 * 1024 * 1024,
      maxCacheBytes: 16 * 1024 * 1024,
      audioReadAhead: true,
      movieReadAhead: true,
      archiveReadAhead: true,
      retries: 0,
      fetch: async (url, o) => {
        unexpected.push([new URL(url).pathname, o.headers.Range]);
        throw Error('Unexpected PAK read: ' + unexpected.at(-1));
      },
    });
    const handles = new Map();
    const exact = async (path, off, n) => {
      let f = handles.get(path);
      if (!f) {
        f = await open(resolve(root, path));
        handles.set(path, f);
      }
      const received = await store.read(path, off, n), expected = Buffer.alloc(n);
      assert.equal((await f.read(expected, 0, n, off)).bytesRead, n);
      assert.ok(expected.equals(received), path + ' @' + off);
      return received;
    };
    try {
      const first = (await readJson(process.env.WA2_STARTUP_TRACE)).log;
      const loop = (await readJson(process.env.WA2_STARTUP_LOOP_TRACE)).reads.filter((r) => r.kind === 'demand');
      for (const r of first) await exact(r.path, r.offset, r.length);
      for (const r of loop) await exact(r.path, r.start, r.end - r.start);
      const resolver = createPrefetchResolver(mounted, exact);
      for (const asset of [...uiPrefetchCandidates('dialogue'), ...uiPrefetchCandidates('sounds')]) {
        const hit = await resolver.resolve(asset);
        assert.ok(hit);
        await exact(hit.path, hit.offset, hit.length);
      }
      await delay(5);
      assert.deepEqual(unexpected, []);
      assert.deepEqual(store.stats(), { networkBytes: 0, networkRequests: 0 });
      t.diagnostic(
        first.length + ' startup + ' + loop.length +
          ' title loop calls + nine common assets; 0 foreground or speculative PAK requests',
      );
    } finally {
      store.stopMediaReadAhead();
      for (const f of handles.values()) await f.close();
    }
  },
);

test('a save can select a new sound or graphic after sparse table probes and still fetch the whole member once', async () => {
  for (const [path, lac] of [['SE.PAK', true], ['grp.pak', false]]) {
    const header = lac ? 8 : 16, stride = lac ? 40 : 44, size = 4352, offset = 256, member = 4096;
    const table = Buffer.alloc(header + stride);
    table.write(lac ? 'LAC\0' : 'KCAP');
    table.writeUInt32LE(1, lac ? 4 : 12);
    if (lac) Buffer.from('SE_0001.wav').forEach((b, i) => table[header + i] = b ^ 255);
    else table.write('sys_00011.tga', header + 4);
    table.writeUInt32LE(offset, header + 36);
    table.writeUInt32LE(member, header + (lac ? 32 : 40));
    const calls = [];
    const store = new RemotePakStore({
      version: 1,
      files: [{ path, size, url: 'https://unit.example/' + path, etag: '"unit"' }],
    }, {
      audioReadAhead: true,
      archiveReadAhead: true,
      maxRangeBytes: 8 * 1024 * 1024,
      startupCache: {
        lookup(file, start, end) {
          if (start >= table.length) return;
          // The format header and its rows can be in distinct verified blobs.
          const stop = Math.min(end, start < header ? header : table.length);
          return { start, bytes: table.subarray(start, stop) };
        },
      },
      fetch: async (_url, init) => {
        const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(init.headers.Range);
        calls.push([Number(a), Number(b) + 1]);
        return new Response(Buffer.alloc(Number(b) - Number(a) + 1), {
          status: 206,
          headers: { ETag: '"unit"', 'Content-Range': 'bytes ' + a + '-' + b + '/' + size },
        });
      },
    });
    await store.read(path, header + 5, 2); // No full table read by the game.
    await store.read(path, offset, 4);
    await store.read(path, offset + 4, 4);
    assert.deepEqual(calls, [[offset, offset + member]]);
  }
});

test('the packer is deterministic and a mismatched local range never replaces the published index', async (t) => {
  const { mkdtemp, mkdir, readFile, writeFile, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const tmp = await mkdtemp(join(tmpdir(), 'wa2-startup-test-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const assets = join(tmp, 'source'), out = join(tmp, 'site', 'startup'), profile = join(tmp, 'ranges.json');
  await mkdir(assets);
  const file = join(assets, name), data = Buffer.from('abcdefghijklmnopqrstuvwx');
  await writeFile(file, data);
  await writeFile(
    profile,
    JSON.stringify({
      version: 1,
      manifestRevision: rev,
      assetRevision: objects,
      files: [{ ...entry, ranges: [[0, 4, digest(data.subarray(0, 4))], [8, 12, digest(data.subarray(8, 12))]] }],
    }),
  );
  const pack = () =>
    spawnSync('python3', [
      'scripts/build_web_startup.py',
      '--resources',
      assets,
      '--output',
      out,
      '--profile',
      profile,
    ], { encoding: 'utf8' });
  const first = pack();
  assert.equal(first.status, 0, first.stderr);
  const index = await readFile(join(out, 'index.json'));
  const [bin] = JSON.parse(index).bundles;
  const body = await readFile(join(out, bin.sha256 + '.bin'));
  assert.equal(digest(body), bin.sha256);
  assert.deepEqual(body, Buffer.from('abcdijkl'));
  assert.equal(pack().status, 0);
  assert.deepEqual(await readFile(join(out, 'index.json')), index);
  await writeFile(file, Buffer.alloc(24, 2));
  const wrong = pack();
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /differ from startup profile/);
  assert.deepEqual(await readdir(out), [bin.sha256 + '.bin', 'index.json'].sort());
  assert.deepEqual(await readFile(join(out, 'index.json')), index);
});

test('compressible startup bundles are pre-gzipped deterministically, inflated via DecompressionStream and cached raw', async (t) => {
  const { mkdtemp, readFile, readdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { spawnSync } = await import('node:child_process');
  const dir = await mkdtemp(join(tmpdir(), 'wa2-startup-gz-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const raw = Buffer.alloc(64 * 1024);
  for (let i = 0; i < raw.length; i++) raw[i] = (i & 31) + 65;
  const assets = join(dir, 'assets'), out = join(dir, 'out');
  const { mkdir } = await import('node:fs/promises');
  await mkdir(assets);
  await writeFile(join(assets, name), raw);
  const rawHash = digest(raw);
  const gzEntry = { path: name, size: raw.length, etag: '"gz-sample"', localSha256: rawHash };
  const profilePath = join(dir, 'profile.json');
  await writeFile(profilePath, JSON.stringify({
    version: 1,
    manifestRevision: rev,
    assetRevision: objects,
    files: [{ ...gzEntry, ranges: [[0, raw.length, rawHash]] }],
  }));
  const run = spawnSync('python3', [
    'scripts/build_web_startup.py', '--resources', assets, '--output', out, '--profile', profilePath,
  ], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  const indexBytes = await readFile(join(out, 'index.json'));
  const parsed = JSON.parse(indexBytes);
  const [bundle] = parsed.bundles;
  assert.equal(bundle.encoding, 'gzip');
  assert.equal(bundle.sha256, rawHash);
  assert.equal(bundle.size, raw.length);
  assert.ok(bundle.wireSize < raw.length / 4);
  const gzBytes = await readFile(join(out, rawHash + '.bin.gz'));
  assert.equal(gzBytes.length, bundle.wireSize);
  assert.deepEqual(await readdir(out), [rawHash + '.bin.gz', 'index.json'].sort());

  const diskMap = new Map(), calls = [];
  const disk = {
    async match(key) { return diskMap.has(key) ? new Response(diskMap.get(key)) : undefined; },
    async put(key, response) { diskMap.set(key, new Uint8Array(await response.arrayBuffer())); },
    async delete(key) { return diskMap.delete(key); },
  };
  const load = createStartupBundleLoader({
    profile: { manifestRevision: rev, assetRevision: objects, indexHash: digest(indexBytes) },
    openCache: async () => disk,
    fetcher: async (url) => {
      calls.push(url);
      const leaf = new URL(url).pathname.split('/').at(-1);
      const body = leaf === 'index.json' ? indexBytes : leaf === rawHash + '.bin.gz' ? gzBytes : null;
      return body ? new Response(body, { headers: { 'Content-Length': String(body.length) } }) : new Response(null, { status: 404 });
    },
  });
  const gzManifest = { version: 1, files: [{ ...gzEntry, url: fileUrl(origin) }] };
  const progress = [];
  const cold = await load(gzManifest, { indexUrl: address, onProgress: (p) => progress.push(p) });
  assert.equal(cold.status, 'ready');
  assert.equal(calls.length, 2);
  assert.equal(progress.at(-1).total, bundle.wireSize);
  assert.equal(progress.at(-1).downloaded, bundle.wireSize);
  assert.deepEqual(Buffer.from(cold.lookup(gzManifest.files[0], 0, raw.length).bytes), raw);
  // Warm load hits Cache Storage raw bytes with zero extra downloads.
  const warmProgress = [];
  const warm = await createStartupBundleLoader({
    profile: { manifestRevision: rev, assetRevision: objects, indexHash: digest(indexBytes) },
    openCache: async () => disk,
    fetcher: async () => { throw new Error('unexpected network call'); },
  })(gzManifest, { indexUrl: address, onProgress: (p) => warmProgress.push(p) });
  assert.equal(warm.status, 'ready');
  assert.equal(warmProgress.at(-1).cached, bundle.wireSize);
  assert.equal(warmProgress.at(-1).downloaded, 0);
  assert.deepEqual(Buffer.from(warm.lookup(gzManifest.files[0], 0, raw.length).bytes), raw);
});
