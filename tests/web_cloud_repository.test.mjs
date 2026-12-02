import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { cleanupCloudRepository, cloudRepository } from '../hosts/web-worker/cloud-repository.mjs';

const migration = readFileSync(new URL('../hosts/web-worker/migrations/0002_cloud_repository.sql', import.meta.url), 'utf8');
const origin = 'https://www.example.test';
const bank = 'Documents/Leaf/WHITE ALBUM2/';
const slot = bank + 'save_17.sav';
const quick = bank + 'save_Q.sav';
const system = bank + 'Sys.sav';
const limit = 16 * 1024 * 1024;

function setup(t) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  database.exec(migration);
  const env = {
    CLOUD_SAVE_DB: {
      prepare(query) {
        return { bind(...args) {
          const statement = database.prepare(query);
          const execute = () => statement.columns().length ? { results: statement.all(...args) } :
            { meta: { changes: Number(statement.run(...args).changes) } };
          return {
            execute, run: async () => execute(), all: async () => execute(),
            first: async () => statement.get(...args) ?? null,
          };
        } };
      },
      async batch(statements) {
        database.exec('BEGIN');
        try {
          const results = statements.map((statement) => statement.execute());
          database.exec('COMMIT');
          return results;
        } catch (error) {
          database.exec('ROLLBACK');
          throw error;
        }
      },
    },
  };
  const objects = new Map();
  env.CLOUD_SAVE_BUCKET = {
    async get(key) {
      const object = objects.get(key);
      return object && { ...object, body: new Blob([object.bytes]).stream() };
    },
    async head(key) { return objects.get(key); },
    async put(key, bytes, options) {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      const previous = objects.get(key);
      if (options.sha256) {
        assert.deepEqual(digest, options.sha256);
        if (!previous || previous.httpEtag !== options.onlyIf.get('If-Match')) return null;
      } else {
        assert.equal(options.onlyIf.get('If-None-Match'), '*');
        if (previous) return null;
      }
      const object = { bytes: bytes.slice(), size: bytes.length, checksums: { sha256: options.sha256 },
        httpEtag: '"' + Buffer.from(digest).toString('hex') + '"' };
      objects.set(key, object);
      return object;
    },
    async delete(keys) {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
  };
  function call(path, { method = 'GET', owner = 'alpha', body, savePath, from = origin } = {}) {
    const headers = new Headers({ Origin: from });
    if (savePath !== undefined) headers.set('X-WA2-Save-Path', encodeURIComponent(savePath));
    return cloudRepository(new Request(origin + '/api/cloud-save/v1' + path, { method, headers, body }),
      env, path, { id: owner, username: owner });
  }
  return { env, call, database, objects };
}

function manual(mark) {
  const script = 0x134d4, frames = 12 + 0xd190;
  const bytes = new Uint8Array(script + frames + 8), view = new DataView(bytes.buffer);
  view.setUint32(0, 2, true);
  view.setUint16(8, 2024, true);
  view.setUint16(10, 2, true);
  view.setUint16(14, 29, true);
  bytes[88] = mark;
  bytes.set(new TextEncoder().encode('1.00'), script);
  view.setUint32(script + 8, frames, true);
  view.setUint32(script + frames, 8, true);
  return bytes;
}

async function item(path, bytes) {
  const hash = Buffer.from(await crypto.subtle.digest('SHA-256', bytes)).toString('hex');
  return { bytes, entry: { path, hash, size: bytes.length } };
}

async function upload(call, fixture, options) {
  return call('/blobs/' + fixture.entry.hash, { method: 'PUT', body: fixture.bytes, savePath: fixture.entry.path, ...options });
}

async function post(call, baseId, entries, { requestId, historyOnly, ...options } = {}) {
  return call('/commits', { method: 'POST', body: JSON.stringify({ baseId, entries, requestId, historyOnly }), ...options });
}

async function wantedError(response, status, error) {
  assert.equal(response.status, status);
  assert.deepEqual(await response.json(), { error });
}

test('validates paths, bytes, class and checksum before allowing account-owned commits', async (t) => {
  const { call, objects } = setup(t);
  const normal = await item(slot, manual(1));
  const objectPath = '/blobs/' + normal.entry.hash;
  await wantedError(await upload(call, normal, { from: 'https://other.example.test' }), 403, 'invalid-origin');
  await wantedError(await upload(call, normal, { savePath: '../save_17.sav' }), 400, 'invalid-save');
  await wantedError(await upload(call, normal, { body: manual(6) }), 400, 'hash-mismatch');
  await wantedError(await post(call, null, [normal.entry]), 400, 'missing-blob');
  await wantedError(await post(call, null, [null]), 400, 'invalid-manifest');
  const oversized = Array.from({ length: 17 }, (_, index) => ({ ...normal.entry, size: limit,
    path: bank + 'save_' + String(index).padStart(2, '0') + '.sav' }));
  await wantedError(await post(call, null, oversized), 400, 'invalid-manifest');
  assert.equal(objects.size, 0);

  assert.equal((await upload(call, normal)).status, 204);
  assert.equal((await upload(call, normal)).status, 204);
  assert.equal(objects.size, 1);
  assert.equal((await call(objectPath, { method: 'HEAD', savePath: slot })).status, 200);
  assert.equal((await call(objectPath, { method: 'HEAD', savePath: system })).status, 404);
  assert.deepEqual(new Uint8Array(await (await call(objectPath)).arrayBuffer()), normal.bytes);
  await wantedError(await call(objectPath, { owner: 'beta' }), 404, 'not-found');
  await wantedError(await post(call, null, [{ ...normal.entry, path: system }]), 400, 'missing-blob');
  await wantedError(await post(call, null, [normal.entry], { owner: 'beta' }), 400, 'missing-blob');
  const result = await (await post(call, null, [normal.entry])).json();
  assert.deepEqual(result.head.entries, [normal.entry]);
  assert.equal(result.used, normal.bytes.length);
  assert.equal(result.limit, limit);
  await wantedError(await call('/commits/' + result.head.id, { owner: 'beta' }), 404, 'not-found');
});

test('competing commits publish a single HEAD and replay of an identical manifest is idempotent', async (t) => {
  const { call } = setup(t);
  const one = await item(slot, manual(1)), two = await item(quick, manual(2));
  await Promise.all([upload(call, one), upload(call, two)]);
  const [left, right] = await Promise.all([post(call, null, [one.entry]), post(call, null, [two.entry])]);
  assert.deepEqual([left.status, right.status].sort(), [200, 409]);
  const winner = await (left.ok ? left : right).json();
  await wantedError(left.ok ? right : left, 409, 'head-changed');
  const retry = await (await post(call, null, winner.head.entries)).json();
  assert.equal(retry.head.id, winner.head.id);
  const next = await (await post(call, winner.head.id, [two.entry, one.entry])).json();
  assert.deepEqual(next.head.entries, [one.entry, two.entry]);
  const history = await (await call('/history')).json();
  assert.deepEqual(history.commits.map(({ id, parentId, count }) => ({ id, parentId, count })), [
    { id: next.head.id, parentId: winner.head.id, count: 2 }, { id: winner.head.id, parentId: null, count: 1 },
  ]);
});

test('a client request ID identifies its published commit after HEAD advances and cannot republish old history', async (t) => {
  const { call } = setup(t);
  const one = await item(slot, manual(1)), two = await item(quick, manual(2));
  await Promise.all([upload(call, one), upload(call, two)]);
  const requestId = crypto.randomUUID();
  const first = await (await post(call, null, [one.entry], { requestId })).json();
  assert.equal(first.head.id, requestId);
  assert.equal((await post(call, null, [one.entry], { requestId })).status, 200);
  const next = await (await post(call, requestId, [two.entry])).json();
  assert.notEqual(next.head.id, requestId);
  assert.deepEqual(await (await call('/commits/' + requestId)).json(), first.head);
  await wantedError(await post(call, next.head.id, [one.entry], { requestId }), 409, 'request-id-used');
  assert.deepEqual((await (await call('/repository')).json()).head, next.head);
});

test('history-only commits keep private blobs reachable without changing HEAD and support exact replay', async (t) => {
  const { call, database, env, objects } = setup(t);
  const one = await item(slot, manual(1)), two = await item(slot, manual(2));
  await Promise.all([upload(call, one), upload(call, two)]);
  const initial = await (await post(call, null, [one.entry])).json();
  const requestId = crypto.randomUUID();
  const archive = { requestId, historyOnly: true };
  await wantedError(await post(call, null, [two.entry], archive), 409, 'head-changed');
  await wantedError(await post(call, initial.head.id, [two.entry], { historyOnly: 'true' }), 400, 'invalid-manifest');
  await wantedError(await post(call, null, [two.entry], { ...archive, owner: 'beta' }), 400, 'missing-blob');
  const saved = await (await post(call, initial.head.id, [two.entry], archive)).json();
  assert.deepEqual(saved.head, initial.head);
  assert.deepEqual(saved.archived, { id: requestId, entries: [two.entry] });
  assert.deepEqual(await (await call('/commits/' + requestId)).json(), saved.archived);
  await wantedError(await call('/commits/' + requestId, { owner: 'beta' }), 404, 'not-found');
  assert.equal(database.prepare('SELECT expires_at FROM cloud_save_blobs WHERE owner = ? AND hash = ?')
    .get('alpha', two.entry.hash).expires_at, 0);
  await cleanupCloudRepository(env);
  assert.equal((await call('/blobs/' + two.entry.hash)).status, 200);

  const unchanged = { historyOnly: true, requestId: crypto.randomUUID() };
  const same = await (await post(call, initial.head.id, [one.entry], unchanged)).json();
  assert.deepEqual(same.archived, { id: unchanged.requestId, entries: [one.entry] });
  const published = await (await post(call, initial.head.id, [], { historyOnly: false })).json();
  const replay = await (await post(call, initial.head.id, [two.entry], archive)).json();
  assert.deepEqual(replay.archived, saved.archived);
  assert.deepEqual(replay.head, published.head);
  await wantedError(await post(call, initial.head.id, [one.entry], archive), 409, 'request-id-used');
  await wantedError(await post(call, published.head.id, [two.entry], { requestId }), 409, 'request-id-used');

  const history = await (await call('/history')).json();
  assert.deepEqual(history.commits.map(({ id, parentId }) => ({ id, parentId })), [
    { id: published.head.id, parentId: initial.head.id }, { id: unchanged.requestId, parentId: initial.head.id },
    { id: requestId, parentId: initial.head.id }, { id: initial.head.id, parentId: null },
  ]);
  const pruned = await (await call('/history', { method: 'DELETE' })).json();
  assert.equal(pruned.head.id, published.head.id);
  assert.equal(pruned.used, 0);
  assert.equal(objects.size, 0);
});

test('history-only commits under an empty HEAD can be pruned', async (t) => {
  const { call, objects } = setup(t);
  const one = await item(slot, manual(1));
  assert.equal((await upload(call, one)).status, 204);
  const result = await (await post(call, null, [one.entry], { historyOnly: true })).json();
  assert.equal(result.head, null);
  assert.deepEqual(result.archived.entries, [one.entry]);
  const pruned = await (await call('/history', { method: 'DELETE' })).json();
  assert.equal(pruned.head, null);
  assert.equal(pruned.used, 0);
  await wantedError(await call('/commits/' + result.archived.id), 404, 'not-found');
  assert.equal(objects.size, 0);
});

test('quota includes simultaneous staged uploads and releases an expired or deleted reservation only after storage deletion', async (t) => {
  const { call, env, database, objects } = setup(t);
  const fixtures = await Promise.all(Array.from({ length: 7 }, (_, index) => {
    const bytes = new Uint8Array(0x269480);
    bytes[0] = index;
    return item(system, bytes);
  }));
  for (const fixture of fixtures.slice(0, 5)) assert.equal((await upload(call, fixture)).status, 204);
  const outcomes = await Promise.all(fixtures.slice(5).map((fixture) => upload(call, fixture)));
  assert.deepEqual(outcomes.map((response) => response.status).sort(), [204, 413]);
  const rejected = fixtures[5 + outcomes.findIndex((response) => response.status === 413)];
  assert.equal(objects.size, 6);
  assert.equal((await (await call('/repository')).json()).used, 6 * fixtures[0].bytes.length);

  database.prepare('UPDATE cloud_save_blobs SET expires_at = ? WHERE owner = ? AND hash = ?')
    .run(Date.now() - 1, 'alpha', fixtures[0].entry.hash);
  const remove = env.CLOUD_SAVE_BUCKET.delete;
  env.CLOUD_SAVE_BUCKET.delete = async () => { throw Error('fixture failure'); };
  await assert.rejects(cleanupCloudRepository(env), /fixture failure/);
  assert.equal((await (await call('/repository')).json()).used, 6 * fixtures[0].bytes.length);
  env.CLOUD_SAVE_BUCKET.delete = remove;
  await cleanupCloudRepository(env);
  assert.equal(objects.size, 5);
  assert.equal((await upload(call, rejected)).status, 204);
});

test('clearing history retains HEAD blobs, reclaims old blobs, and preserves fresh staged saves', async (t) => {
  const { call, objects } = setup(t);
  const old = await item(slot, manual(1)), present = await item(slot, manual(2)), staged = await item(quick, manual(3));
  await Promise.all([upload(call, old), upload(call, present), upload(call, staged)]);
  const first = await (await post(call, null, [old.entry])).json();
  const second = await (await post(call, first.head.id, [present.entry])).json();
  const result = await (await call('/history', { method: 'DELETE' })).json();
  assert.equal(result.head.id, second.head.id);
  assert.equal(result.used, present.bytes.length + staged.bytes.length);
  assert.equal(objects.size, 2);
  await wantedError(await call('/commits/' + first.head.id), 404, 'not-found');
  assert.equal((await call('/commits/' + second.head.id)).status, 200);
  await wantedError(await call('/blobs/' + old.entry.hash), 404, 'not-found');
  assert.equal((await call('/blobs/' + present.entry.hash)).status, 200);
  assert.equal((await post(call, second.head.id, [present.entry, staged.entry])).status, 200);
});

test('an expired in-flight R2 upload cannot resurrect bytes after collection or overwrite a retry', async (t) => {
  const { call, database, env, objects } = setup(t);
  const fixture = await item(slot, manual(1));
  const put = env.CLOUD_SAVE_BUCKET.put;
  const entered = Promise.withResolvers(), resume = Promise.withResolvers();
  env.CLOUD_SAVE_BUCKET.put = async (key, bytes, options) => {
    if (options.sha256) {
      entered.resolve();
      await resume.promise;
    }
    return put(key, bytes, options);
  };
  const slow = upload(call, fixture);
  await entered.promise;
  assert.equal(objects.size, 1);
  assert.equal([...objects.values()][0].size, 36);
  await wantedError(await post(call, null, [fixture.entry]), 400, 'missing-blob');
  const expire = database.prepare('UPDATE cloud_save_blobs SET expires_at = ? WHERE owner = ? AND hash = ?');
  expire.run(Date.now() - 1, 'alpha', fixture.entry.hash);
  await cleanupCloudRepository(env);
  expire.run(Date.now() - 1, 'alpha', fixture.entry.hash);
  await cleanupCloudRepository(env);
  assert.equal(objects.size, 0);
  env.CLOUD_SAVE_BUCKET.put = put;
  assert.equal((await upload(call, fixture)).status, 204);
  resume.resolve();
  await wantedError(await slow, 409, 'upload-retry');
  assert.equal(objects.size, 1);
  assert.equal((await post(call, null, [fixture.entry])).status, 200);
});
