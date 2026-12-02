import assert from 'node:assert/strict';
import test from 'node:test';
import {createCloudSaveQueue} from '../hosts/web-game/cloud-save-queue.mjs';

const main = 'Documents/Leaf/WHITE ALBUM2/';
const manual = main + 'save_04.sav';
const quick = main + 'save_Q.sav';
const system = main + 'Sys.sav';
const closing = 'Documents/Leaf/WHITE ALBUM2 -closing chapter-/Sys.sav';

// Minimal IndexedDB fixture using request callbacks, transaction order, and
// structured clones. Separate queue instances share the same database.
function indexedDatabase() {
    const databases = new Map();
    function newDatabase() {
        const stores = new Map();
        let prior = Promise.resolve();
        return {
            createObjectStore(name, {keyPath, autoIncrement}) {
                const table = {rows:new Map(), indices:new Map(), keyPath, autoIncrement, position:0};
                stores.set(name, table);
                return {createIndex(index, property) { table.indices.set(index, property); }};
            },
            transaction() {
                const operations = [];
                const request = work => {
                    const queued = {};
                    operations.push([queued, work]);
                    return queued;
                };
                const transaction = {
                    objectStore(name) {
                        const table = stores.get(name);
                        const key = value => JSON.stringify(value);
                        const add = (record, insert) => {
                            const row = structuredClone(record);
                            if (insert && table.autoIncrement) row[table.keyPath] = ++table.position;
                            const id = typeof table.keyPath === 'string' ? row[table.keyPath] :
                                table.keyPath.map(property => row[property]);
                            table.rows.set(key(id), row);
                            return id;
                        };
                        return {
                            add:row => request(() => add(row, true)),
                            put:row => request(() => add(row, false)),
                            get:id => request(() => structuredClone(table.rows.get(key(id)))),
                            delete:id => request(() => table.rows.delete(key(id))),
                            index(index) {
                                const property = table.indices.get(index);
                                const matching = value => [...table.rows.values()].filter(row => row[property] === value);
                                return {
                                    get:value => request(() => structuredClone(matching(value)[0])),
                                    getAll:value => request(() => structuredClone(matching(value)))
                                };
                            }
                        };
                    }
                };
                prior = prior.then(() => {
                    try {
                        for (const [queued, work] of operations) {
                            queued.result = work();
                            queued.onsuccess?.();
                        }
                        transaction.oncomplete();
                    } catch (error) {
                        transaction.error = error;
                        transaction.onabort();
                    }
                });
                return transaction;
            }
        };
    }
    return {open(name) {
        const request = {};
        queueMicrotask(() => {
            if (!databases.has(name)) {
                const created = newDatabase();
                databases.set(name, created);
                request.result = created;
                request.onupgradeneeded();
            }
            request.result = databases.get(name);
            request.onsuccess();
        });
        return request;
    }};
}

const bytes = value => new Blob([value]);
const contents = entries => Promise.all(entries.map(entry => entry.bytes.text()));

test('every distinct manual or quick snapshot stays in capture order and survives reopening', async () => {
    const indexedDB = indexedDatabase();
    const queue = createCloudSaveQueue({indexedDB});
    const [first, , duplicate, middle, last] = await Promise.all([
        queue.enqueue('one', manual, bytes('A'), 100),
        queue.enqueue('one', quick, bytes('Q'), 100),
        queue.enqueue('one', manual, bytes('A'), 100),
        queue.enqueue('one', manual, bytes('B'), 101),
        queue.enqueue('one', manual, bytes('A'), 102)
    ]);
    assert.equal(duplicate, null);
    assert.equal(first.hash, last.hash);
    assert.notEqual(first.id, last.id);
    assert.notEqual(middle.hash, first.hash);

    const reopened = createCloudSaveQueue({indexedDB});
    const items = await reopened.list('one');
    assert.deepEqual(await contents(items), ['A','Q','B','A']);
    assert.deepEqual(items.map(item => item.dueAt), [100,100,101,102]);
    assert.equal(await reopened.claim('two', first.id, 100), null);
    assert.equal(await reopened.claim('one', first.id, 99), null);
    assert.equal((await reopened.claim('one', first.id, 100)).frozen, true);
    assert.equal(await reopened.acknowledge('one', first.id), 1);
    assert.deepEqual(await contents(await queue.list('one')), ['Q','B','A']);
    assert.deepEqual(await queue.list('two'), []);
    assert.equal(await reopened.enqueue('one', manual, bytes('A'), 103), null);

    const raw = Uint8Array.of(1);
    const pending = reopened.enqueue('one', manual, raw, 104);
    raw[0] = 2;
    assert.deepEqual(new Uint8Array(await (await pending).bytes.arrayBuffer()), Uint8Array.of(1));
});

test('identical bytes can be queued again after acknowledging or discarding the newest snapshot', async () => {
    const indexedDB = indexedDatabase();
    const queue = createCloudSaveQueue({indexedDB});
    const old = await queue.enqueue('one', manual, bytes('A'), 100);
    const current = await queue.enqueue('one', manual, bytes('B'), 110);
    await queue.acknowledge('one', old.id);
    assert.equal(await queue.enqueue('one', manual, bytes('B'), 120), null);
    await queue.acknowledge('one', current.id);

    const reopened = createCloudSaveQueue({indexedDB});
    const importedAgain = await reopened.enqueue('one', manual, bytes('B'), 130);
    assert.equal(importedAgain.hash, current.hash);
    assert.notEqual(importedAgain.id, current.id);

    const sys = await reopened.enqueue('one', system, bytes('C'), 140);
    await reopened.discard('one', [sys]);
    const restoredSys = await reopened.enqueue('one', system, bytes('C'), 150);
    assert.equal(restoredSys.hash, sys.hash);
    assert.notEqual(restoredSys.id, sys.id);
    assert.equal(restoredSys.dueAt, 300150);
});

test('system saves retain the first deadline and the latest content until frozen', async () => {
    const indexedDB = indexedDatabase();
    const queue = createCloudSaveQueue({indexedDB});
    const first = await queue.enqueue('one', system, bytes('A'), 100);
    const update = await queue.enqueue('one', system, bytes('B'), 200000);
    assert.equal(update.id, first.id);
    assert.equal(update.dueAt, 300100);
    assert.equal(await queue.claim('one', first.id, 300099), null);

    const late = await queue.enqueue('one', system, bytes('C'), 320000);
    assert.equal(late.id, first.id);
    assert.equal(late.dueAt, 300100);
    const frozen = await queue.claim('one', first.id, 320001);
    assert.equal(frozen.frozen, true);
    assert.equal(await frozen.bytes.text(), 'C');

    const next = await queue.enqueue('one', system, bytes('D'), 321000);
    assert.notEqual(next.id, frozen.id);
    assert.equal(next.dueAt, 621000);
    const reopened = createCloudSaveQueue({indexedDB});
    const retry = await reopened.claim('one', first.id, 330000);
    assert.deepEqual(await contents([retry, next]), ['C','D']);
    assert.equal(retry.hash, frozen.hash);
    assert.equal(await queue.enqueue('one', system, bytes('D'), 340000), null);
    await queue.acknowledge('one', frozen.id);
    const replace = await queue.enqueue('one', system, bytes('C'), 341000);
    assert.equal(replace.id, next.id);
    assert.equal(replace.dueAt, next.dueAt);
});

test('expediting persists across reopening and only applies to the current account', async () => {
    const indexedDB = indexedDatabase();
    const queue = createCloudSaveQueue({indexedDB});
    const first = await queue.enqueue('one', system, bytes('A'), 100);
    const second = await queue.enqueue('one', closing, bytes('B'), 110);
    const other = await queue.enqueue('two', system, bytes('C'), 120);
    await queue.expedite('one', 200);

    const reopened = createCloudSaveQueue({indexedDB});
    assert.deepEqual((await reopened.list('one')).map(item => item.dueAt), [200,200]);
    assert.equal(await reopened.claim('two', other.id, 200), null);
    assert.equal((await reopened.claim('one', first.id, 200)).id, first.id);
    assert.equal((await reopened.claim('one', second.id, 200)).id, second.id);
    await reopened.expedite('one', 201);
    assert.deepEqual((await reopened.list('one')).map(item => item.dueAt), [200,200]);
});

test('discarding a reviewed conflict preserves later snapshots and skips a coalesced replacement', async () => {
    const queue = createCloudSaveQueue({indexedDB:indexedDatabase()});
    const reviewedSlot = await queue.enqueue('one', manual, bytes('A'), 100);
    const reviewedSystem = await queue.enqueue('one', system, bytes('A'), 100);
    const other = await queue.enqueue('two', manual, bytes('D'), 120);
    await queue.enqueue('one', manual, bytes('B'), 120);
    await queue.enqueue('one', system, bytes('C'), 120);

    assert.equal(await queue.discard('one', [reviewedSlot, reviewedSystem, other]), 1);
    assert.deepEqual(await contents(await queue.list('one')), ['C','B']);
    assert.equal(await queue.acknowledge('two', reviewedSystem.id), 0);
    assert.deepEqual(await contents(await queue.list('two')), ['D']);
});
