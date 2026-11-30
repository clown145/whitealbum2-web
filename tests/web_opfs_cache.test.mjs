import assert from 'node:assert/strict';
import test from 'node:test';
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
