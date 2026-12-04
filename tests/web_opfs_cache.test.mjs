import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { OpfsRangeCache } from '../platform/web/opfs-cache.mjs';

function memoryDirectory() {
  const records = new Map();
  const readSizes = [];
  const directory = {
    keys() { return records.keys(); },
    async getFileHandle(name, options = {}) {
      if (!records.has(name)) {
        assert.ok(options.create);
        records.set(name, new Uint8Array());
      }
      return {
        async getFile() {
          const data = records.get(name);
          return {
            size: data.length,
            slice(from, to) {
              readSizes.push(to - from);
              return new Blob([data.subarray(from, to)]);
            },
          };
        },
        async createWritable() {
          const writes = [];
          return {
            async write(bytes) { writes.push(bytes.slice()); },
            async close() {
              records.set(name, new Uint8Array(await new Blob(writes).arrayBuffer()));
            },
            async abort() {},
          };
        },
      };
    },
    async removeEntry(name) { records.delete(name); },
  };
  const storage = { async getDirectory() { return { async getDirectoryHandle() { return directory; } }; } };
  const locks = { request(name, options, action) { return action(); } };
  return { records, readSizes, options: { storage, locks } };
}

test('OPFS checks small reads by page, repairs same-size corruption and authenticates the index', async () => {
  const { records, readSizes, options } = memoryDirectory();
  const source = Uint8Array.from({ length: 256 * 1024 }, (_, i) => i % 251);
  const first = new OpfsRangeCache(options);
  await first.put('object+etag', 10, source);
  const reopened = new OpfsRangeCache(options);
  const query = 200_000;
  const expected = source.slice(query - 10, query - 10 + 7);
  readSizes.length = 0;
  assert.deepEqual((await reopened.find('object+etag', query, query + 7)).bytes, expected);
  assert.ok(readSizes.reduce((a, b) => a + b, 0) < 32 * 1024, 'small lookup should only verify its page and index');

  const stored = [...records.values()][0];
  const indexLength = stored.length - source.length;
  stored[indexLength + query - 10] ^= 0xff;
  assert.equal(await reopened.find('object+etag', query, query + 7), null);
  assert.equal(records.size, 0);
  await reopened.put('object+etag', 10, source);
  assert.deepEqual((await reopened.find('object+etag', query, query + 7)).bytes, expected);
  [...records.values()][0][0] ^= 1;
  assert.equal(await reopened.find('object+etag', query, query + 7), null);
  assert.equal(records.size, 0);
});

test('OPFS replaces empty and equal-length corrupt records on put and read', async () => {
  const { records, options } = memoryDirectory();
  const cache = new OpfsRangeCache(options);
  const source = Uint8Array.of(2, 4, 8, 16);
  await cache.put('object+etag', 0, source);
  records.set([...records.keys()][0], new Uint8Array());
  await cache.put('object+etag', 0, source);
  assert.deepEqual((await cache.find('object+etag', 2, 4)).bytes, source.slice(2));
  assert.equal(records.size, 1);
  [...records.values()][0][2] ^= 1;
  await cache.put('object+etag', 0, source);
  assert.deepEqual((await cache.find('object+etag', 0, 4)).bytes, source);
  assert.equal(records.size, 1);
  records.set([...records.keys()][0], new Uint8Array());
  assert.equal(await cache.find('object+etag', 0, 1), null);
  assert.equal(records.size, 0);
});

test('one planned asset bridges many legacy holes and reopens fully from verified OPFS records', async () => {
  const { RemotePakStore } = await import('../platform/web/remote-pak.mjs');
  const { options, records, readSizes } = memoryDirectory();
  const cache = new OpfsRangeCache(options);
  const data = Uint8Array.from({ length: 1024 * 1024 }, (_, i) => (i ^ (i >> 9)) & 255);
  const file = { path: 'grp/cover.tga', size: data.length, url: 'https://example.test/art', etag: '"art-v1"' };
  const key = JSON.stringify([file.url, file.etag, file.size]);
  for (let at = 0; at < data.length; at += 8192) await cache.put(key, at, data.subarray(at, at + 4096));
  const calls = [];
  const make = (persistentCache = new OpfsRangeCache(options)) => new RemotePakStore({ version: 1, files: [file] }, {
    archiveReadAhead: true, persistentCache,
    fetch: async (_, { headers }) => {
      const [, lo, hi] = /bytes=(\d+)-(\d+)/.exec(headers.Range);
      calls.push([+lo, +hi + 1]);
      return new Response(data.subarray(+lo, +hi + 1), { status: 206,
        headers: { ETag: file.etag, 'Content-Range': 'bytes ' + lo + '-' + hi + '/' + file.size } });
    },
  });
  const started = Promise.withResolvers(), release = Promise.withResolvers(), stored = Promise.withResolvers();
  const store = make({
    findAll: cache.findAll.bind(cache),
    async put(...args) {
      started.resolve();
      await release.promise;
      const write = cache.put(...args);
      write.then(stored.resolve, stored.reject);
      return write;
    }
  });
  readSizes.length = 0;
  assert.deepEqual(await store.read(file.path, 0, 7), data.subarray(0, 7));
  assert.deepEqual(calls, []);
  assert.ok(readSizes.reduce((total, size) => total + size, 0) < 32 * 1024);

  const needed = store.read(file.path, 4096, file.size - 4096);
  try {
    await Promise.race([started.promise, needed.then(() => started.promise)]);
    assert.deepEqual(await Promise.race([needed, nextTurn()]), data.subarray(4096), 'a blocked cache write delayed the verified response');
  } finally {
    release.resolve();
  }
  await stored.promise;
  assert.deepEqual(calls, [[4096, data.length]]);
  assert.equal(records.size, 2);
  assert.deepEqual(await make().read(file.path, 0, file.size), data);
  assert.equal(calls.length, 1);
});
