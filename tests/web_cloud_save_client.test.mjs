import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, test } from 'node:test';
import { applyCloudSaveChanges, cloudSaveBindingFile, snapshotCloudSaves } from '../platform/web/save-transfer.mjs';

const site = await mkdtemp(join(tmpdir(), 'wa2-cloud-save-client-'));
after(() => rm(site, {recursive:true, force:true}));
await copyFile(new URL('../hosts/web-game/cloud-save-client.mjs', import.meta.url), join(site, 'cloud-save-client.mjs'));
for (const name of ['save-transfer', 'save-zip', 'cloud-save-merge'])
    await copyFile(new URL('../platform/web/' + name + '.mjs', import.meta.url), join(site, name + '.mjs'));
const { archiveAutomaticSave, cloudError, publishAutomaticSave, pullAutomaticCloudSaves, readCloudBinding } =
    await import(pathToFileURL(join(site, 'cloud-save-client.mjs')));

const owner = 'owner-a';
const paths = ['WHITE ALBUM2', 'WHITE ALBUM2 -introductory chapter-'].map(bank => 'Documents/Leaf/' + bank + '/Sys.sav');
const metadata = ({path,hash,size}) => ({path,hash,size});

function storage() {
    const writes = [];
    const missing = () => new DOMException('Entry missing', 'NotFoundError');
    function directory(name) {
        const entries = new Map();
        return {name, kind:'directory', values:() => entries.values(),
            async getDirectoryHandle(name, {create = false} = {}) {
                if (!entries.has(name) && create) entries.set(name, directory(name));
                if (!entries.has(name)) throw missing();
                return entries.get(name);
            },
            async getFileHandle(name, {create = false} = {}) {
                if (!entries.has(name) && create) {
                    let contents = new File([],name);
                    entries.set(name, {name, kind:'file', getFile:async () => contents,
                        async createWritable() {
                            let staged;
                            return {async write(bytes) { staged = new File([bytes],name); },
                                async close() { contents = staged; writes.push(name); }, async abort() {}};
                        }
                    });
                }
                if (!entries.has(name)) throw missing();
                return entries.get(name);
            },
            async removeEntry(name) { if (!entries.delete(name)) throw missing(); }
        };
    }
    return {root:directory(''), writes};
}

function save(path, value) {
    const data = new Uint8Array(0x80000);
    data[20] = value;
    return {id:crypto.randomUUID(), path, hash:createHash('sha256').update(data).digest('hex'),
        size:data.length, bytes:new Blob([data])};
}

function remote(initial) {
    const commits = new Map(), blobs = new Map(), calls = [];
    const hooks = {beforePost:null};
    let head;
    function advance(saves, id = crypto.randomUUID()) {
        for (const save of saves) if (save.bytes) blobs.set(save.hash, save.bytes);
        head = {id, entries:saves.map(metadata)};
        commits.set(id, head);
        return head;
    }
    const repository = () => ({head, used:0, limit:16 * 1024 * 1024});
    advance(initial);
    async function request(path, options) {
        assert.equal(options.account, owner);
        calls.push({path, method:options.method ?? 'GET'});
        if (path === '/repository') return repository();
        if (path === '/commits') {
            const {baseId, entries, requestId, historyOnly} = options.json;
            hooks.beforePost?.();
            if (baseId !== head.id) throw cloudError('head-changed');
            if (historyOnly) {
                const archived = {id:requestId, entries:entries.map(metadata)};
                commits.set(requestId, archived);
                return {...repository(), archived};
            }
            advance(entries, requestId);
            return repository();
        }
        if (path.startsWith('/commits/')) {
            const saved = commits.get(path.slice('/commits/'.length));
            if (!saved) throw cloudError('not-found');
            return saved;
        }
        if (path.startsWith('/blobs/')) {
            const hash = path.slice('/blobs/'.length);
            if (options.method === 'HEAD') return blobs.has(hash);
            if (options.method === 'PUT') return blobs.set(hash, options.body);
            return new Response(blobs.get(hash));
        }
        throw Error('Unexpected cloud path ' + path);
    }
    return {request, repository, advance, calls, commits, hooks};
}

async function seed(root, entries, head, local = entries, account = owner) {
    await applyCloudSaveChanges(root, {
        writes:local, deletes:[], expected:new Map(local.map(entry => [entry.path, null])),
        binding:JSON.stringify({owner:account, commit:head, entries:entries.map(metadata)}),
    });
}

test('active-game publication retries a disjoint cloud change and only advances its own baseline', async () => {
    const {root,writes} = storage();
    const old = save(paths[0], 1), local = save(paths[0], 2);
    const other = save(paths[1], 3), changed = save(paths[1], 4);
    const server = remote([old, other]);
    await seed(root, [old, other], server.repository().head.id, [local, other]);
    writes.length = 0;
    server.hooks.beforePost = () => {
        server.advance([old, changed]);
        server.hooks.beforePost = null;
    };
    const uploaded = await publishAutomaticSave(root, owner, local, server.request);
    assert.deepEqual(uploaded.head.entries, [local, changed].map(metadata));
    assert.deepEqual((await readCloudBinding(root)).entries, [local, other].map(metadata));
    assert.equal((await snapshotCloudSaves(root)).get(other.path).hash, other.hash);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 2);
    assert.ok(writes.length > 0 && writes.every(name => name === cloudSaveBindingFile));

    writes.length = 0;
    await publishAutomaticSave(root, owner, local, server.request);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 2);
    assert.deepEqual(writes, []);
});

test('automatic publication requires the bound owner and valid bytes and refuses a changed remote slot', async () => {
    const {root,writes} = storage();
    const old = save(paths[0], 1), here = save(paths[0], 2), there = save(paths[0], 3);
    const server = remote([old]);
    await seed(root, [old], server.repository().head.id, [here]);
    writes.length = 0;
    await assert.rejects(publishAutomaticSave(root, 'other-owner', here, server.request), {code:'setup-required'});
    await assert.rejects(publishAutomaticSave(root, owner, {...here,hash:there.hash}, server.request), {code:'invalid-save'});
    assert.deepEqual(server.calls, []);
    server.advance([there]);
    await assert.rejects(publishAutomaticSave(root, owner, here, server.request), {code:'auto-conflict'});
    assert.equal(server.calls.every(call => call.method === 'GET'), true);
    assert.deepEqual(writes, []);
});

for (const pruned of [false,true]) {
    test(pruned ? 'missing commit after head moved pauses a previously submitted upload'
        : 'a lost response recovers the published baseline before checking for newer same-slot writes', async () => {
        const {root} = storage();
        const old = save(paths[0], 1), local = save(paths[0], 2), newer = save(paths[0], 3);
        const server = remote([old]);
        await seed(root, [old], server.repository().head.id, [local]);
        await assert.rejects(publishAutomaticSave(root, owner, local, async (path, options) => {
            const response = await server.request(path, options);
            if (path === '/commits') throw Error('lost response');
            return response;
        }), /lost response/);
        assert.equal((await readCloudBinding(root)).pending.id, local.id);
        server.advance([newer]);
        if (pruned) {
            server.commits.delete(local.id);
            await assert.rejects(publishAutomaticSave(root, owner, local, server.request), {code:'auto-conflict'});
            await assert.rejects(publishAutomaticSave(root, owner, save(paths[1], 8), server.request), {code:'auto-conflict'});
            assert.equal((await readCloudBinding(root)).pending.id, local.id);
        } else {
            await publishAutomaticSave(root, owner, local, server.request);
            assert.equal((await readCloudBinding(root)).entries[0].hash, local.hash);
            assert.equal((await readCloudBinding(root)).pending, undefined);
        }
        assert.equal(server.calls.filter(call => call.method === 'POST').length, 1);
        assert.equal(server.repository().head.entries[0].hash, newer.hash);
        assert.equal((await snapshotCloudSaves(root)).get(local.path).hash, local.hash);
    });
}

test('launcher pull reads outside the save lock and preserves a competing local slot', async () => {
    const {root} = storage();
    const baseA = save(paths[0], 5), localA = save(paths[0], 6), remoteA = save(paths[0], 7);
    const baseB = save(paths[1], 8), remoteB = save(paths[1], 9);
    const server = remote([baseA, baseB]);
    await seed(root, [baseA, baseB], server.repository().head.id, [localA, baseB]);
    server.advance([remoteA, remoteB]);
    let locked = false, locks = 0;
    async function withSaveLock(callback) {
        locks++;
        locked = true;
        try { return await callback(); }
        finally { locked = false; }
    }
    const result = await pullAutomaticCloudSaves(root, owner, (...args) => {
        assert.equal(locked, false);
        return server.request(...args);
    }, () => true, withSaveLock);
    assert.equal(locks, 2);
    assert.deepEqual(result.conflicts, [paths[0]]);
    assert.deepEqual((await readCloudBinding(root)).entries, [baseA, remoteB].map(metadata));
    const local = await snapshotCloudSaves(root);
    assert.equal(local.get(paths[0]).hash, localA.hash);
    assert.equal(local.get(paths[1]).hash, remoteB.hash);
    assert.equal(server.calls.some(call => call.method !== 'GET'), false);
});

test('launcher pull protects a queued slot even when local bytes reverted to the baseline', async () => {
    const {root} = storage();
    const baseA = save(paths[0], 1), baseB = save(paths[1], 2);
    const changedA = save(paths[0], 3), changedB = save(paths[1], 4);
    const server = remote([baseA, baseB]);
    await seed(root, [baseA, baseB], server.repository().head.id);
    server.advance([changedA, changedB]);

    const result = await pullAutomaticCloudSaves(root, owner, server.request, () => true, operation => operation(),
        new Set([baseA.path]));
    assert.deepEqual(result.conflicts, [baseA.path]);
    assert.deepEqual((await readCloudBinding(root)).entries, [baseA, changedB].map(metadata));
    assert.equal((await snapshotCloudSaves(root)).get(baseA.path).hash, baseA.hash);
    assert.equal(server.calls.some(call => call.path === '/blobs/' + changedA.hash), false);
});

test('manual reconciliation archives an intermediate save without changing HEAD or the local baseline', async () => {
    const {root,writes} = storage();
    const base = save(paths[0], 1), queued = save(paths[0], 2), newer = save(paths[0], 3);
    const other = save(paths[1], 4);
    const server = remote([base, other]);
    await seed(root, [base, other], server.repository().head.id);
    const current = server.advance([newer, other]);
    const binding = await readCloudBinding(root);
    writes.length = 0;

    let accepted;
    await assert.rejects(archiveAutomaticSave(root, owner, queued, current.id, async (...args) => {
        const response = await server.request(...args);
        if (args[0] === '/commits') {
            accepted = response;
            throw Error('lost archive response');
        }
        return response;
    }), /lost archive response/);
    assert.equal(accepted.head.id, current.id);
    assert.equal(accepted.archived.id[14], '8');
    assert.notEqual(accepted.archived.id, queued.id);
    assert.deepEqual(accepted.archived.entries, [queued, other].map(metadata));
    assert.deepEqual(await archiveAutomaticSave(root, owner, queued, current.id, server.request), accepted);
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 1);
    assert.deepEqual(await readCloudBinding(root), binding);
    assert.deepEqual(writes, []);
    assert.equal((await snapshotCloudSaves(root)).get(base.path).hash, base.hash);
    await assert.rejects(publishAutomaticSave(root, owner, queued, server.request), {code:'auto-conflict'});
});

test('archive validates bytes and refuses to rebase a manual decision onto concurrent HEAD', async () => {
    const {root} = storage();
    const initial = save(paths[0], 1), queued = save(paths[0], 2), newer = save(paths[1], 3);
    const server = remote([initial]);
    const head = server.repository().head.id;
    await seed(root, [initial], head);
    await assert.rejects(archiveAutomaticSave(root, 'other-owner', queued, head, server.request), {code:'setup-required'});
    await assert.rejects(archiveAutomaticSave(root, owner, {...queued,hash:initial.hash}, head, server.request),
        {code:'invalid-save'});
    assert.deepEqual(server.calls, []);
    server.hooks.beforePost = () => server.advance([initial, newer]);
    await assert.rejects(archiveAutomaticSave(root, owner, queued, head, server.request), {code:'head-changed'});
    assert.equal(server.calls.filter(call => call.method === 'POST').length, 1);
    assert.deepEqual((await readCloudBinding(root)).entries, [metadata(initial)]);
});

test('launcher pull requires explicit ownership and will not apply after play becomes active', async () => {
    const {root} = storage();
    const local = save(paths[0], 10), cloud = save(paths[0], 11);
    const server = remote([cloud]);
    const withSaveLock = operation => operation();
    await seed(root, [local], server.repository().head.id, [local], 'owner-b');
    await assert.rejects(pullAutomaticCloudSaves(root, owner, server.request), {code:'setup-required'});
    assert.deepEqual(server.calls, []);
    await root.removeEntry(cloudSaveBindingFile);
    await assert.rejects(pullAutomaticCloudSaves(root, owner, server.request), {code:'setup-required'});
    await root.removeEntry('wa2-main');

    let available = true;
    const request = async (...args) => {
        const response = await server.request(...args);
        if (args[0].startsWith('/blobs/')) available = false;
        return response;
    };
    assert.equal(await pullAutomaticCloudSaves(root, owner, request, () => available, withSaveLock), null);
    assert.equal(await readCloudBinding(root), null);
    assert.equal((await snapshotCloudSaves(root)).size, 0);

    await pullAutomaticCloudSaves(root, owner, server.request);
    assert.equal((await readCloudBinding(root)).owner, owner);
    assert.equal((await snapshotCloudSaves(root)).get(cloud.path).hash, cloud.hash);
});
