import assert from 'node:assert/strict';
import test from 'node:test';
import {applyCloudSaveChanges, canonicalizeSavePath, cloudSaveBindingFile, exportSaveBackup, hasPendingSaveImport,
    prepareSaveImport, recoverSaveImport, snapshotCloudSaves, validateSaveBytes} from '../platform/web/save-transfer.mjs';
import {packSaves} from '../platform/web/save-zip.mjs';

// Case-sensitive in-memory OPFS with atomic per-file publication and injectable failures.
function storage() {
    const fault = {close:() => {}, remove:() => {}};
    const notFound = () => new DOMException('Missing fixture entry','NotFoundError');
    function directory(name) {
        const entries = new Map();
        return {name, kind:'directory', values:() => entries.values(),
            async getDirectoryHandle(name, {create = false} = {}) {
                if (!entries.has(name) && create) entries.set(name, directory(name));
                if (!entries.has(name)) throw notFound();
                return entries.get(name);
            },
            async removeEntry(name) { fault.remove(name); if (!entries.delete(name)) throw notFound(); },
            async getFileHandle(name, {create = false} = {}) {
                if (!entries.has(name) && create) {
                    let contents = new File([],name);
                    entries.set(name, {name, kind:'file', getFile:async () => contents,
                        async createWritable() {
                            let pending;
                            return {async write(data) { pending = new File([data],name); },
                                async close() { fault.close(name); contents = pending; }, async abort() {}};
                        }
                    });
                }
                if (!entries.has(name)) throw notFound();
                return entries.get(name);
            }
        };
    }
    return {root:directory(''), fault};
}

function manual(name, mark, version = 2) {
    const script = version === 1 ? 0x140d4 : 0x134d4, frames = 12 + 0xd190, globals = script + frames;
    const data = new Uint8Array(globals + 8), view = new DataView(data.buffer);
    view.setUint32(0,version,true);
    view.setUint16(8,2024,true); view.setUint16(10,2,true); view.setUint16(14,29,true);
    data[88] = mark;
    data.set(new TextEncoder().encode('1.00'), script);
    view.setUint32(script + 8,frames,true);
    view.setUint32(globals,8,true);
    return new File([data], name);
}

async function publish(root, files) {
    const plan = await prepareSaveImport(root, files);
    await plan.apply();
}

function snapshot(root) {
    return exportSaveBackup(root).then(async ({blob}) => blob ? new Uint8Array(await blob.arrayBuffer()) : null);
}

test('path and duplicate checks reject a batch before writing, including cross-directory aliases', async () => {
    const {root} = storage();
    const slot = manual('save_00.sav',7,1);
    await publish(root,[slot]);
    const before = await snapshot(root);
    const bytes = new Uint8Array(await slot.arrayBuffer());
    const archive = paths => new File([packSaves(paths.map(path => ({path,bytes})))],'sample.zip');
    await assert.rejects(prepareSaveImport(root,[archive(['../save_00.sav'])]), {code:'unsafe-path'});
    await assert.rejects(prepareSaveImport(root,[archive(['Special/Save_00.sav'])]), {code:'unsafe-path'});
    await assert.rejects(prepareSaveImport(root,[slot,archive(['WHITE ALBUM2/SAVE_00.SAV'])]), {code:'duplicate-save'});
    await assert.rejects(prepareSaveImport(root,[new File([bytes.subarray(0,-1)],slot.name)]), {code:'invalid-save'});
    await assert.rejects(prepareSaveImport(root,[new File([bytes],'Sys.sav')]), {code:'invalid-save'});
    assert.deepEqual(await snapshot(root), before);
});

test('applying a stale overwrite preview preserves the newer published save', async () => {
    const {root} = storage();
    await publish(root,[manual('save_17.sav',1)]);
    const stale = await prepareSaveImport(root,[manual('save_17.sav',2)]);
    await publish(root,[manual('save_17.sav',3)]);
    const current = await snapshot(root);
    await assert.rejects(stale.apply(), {code:'save-changed'});
    assert.deepEqual(await snapshot(root),current);
    assert.equal(await hasPendingSaveImport(root), false);
});

test('Main system saves accept the three complete AOT write boundaries', async () => {
    const {root} = storage();
    const file = size => new File([new Uint8Array(size)], 'Sys.sav');
    for (const boundary of [0x80000, 0x268480, 0x269480]) {
        const plan = await prepareSaveImport(root, [file(boundary)]);
        assert.deepEqual(plan.paths,['Documents/Leaf/WHITE ALBUM2/Sys.sav']);
        for (const size of [boundary-1, boundary+1])
            await assert.rejects(prepareSaveImport(root,[file(size)]), {code:'invalid-save'});
    }
});

for (const interruptRollback of [false,true]) {
    test(interruptRollback ? 'an interrupted rollback recovers on next open and is idempotent'
        : 'a failed batch restores overwritten bytes and removes newly created slots', async () => {
        const {root,fault} = storage();
        await publish(root,[manual('save_17.sav',42),manual('save_Q.sav',46)]);
        const original = await snapshot(root);
        const batch = await prepareSaveImport(root,[
            manual('save_02.sav',23), manual('save_17.sav',31), manual('save_Q.sav',35)
        ]);
        let failed = false;
        fault.close = name => {
            if (!failed && name === 'save_Q.sav') {
                failed = true;
                throw new DOMException('Interrupted write','QuotaExceededError');
            }
            if (failed && interruptRollback && name === 'save_17.sav') throw new Error('Interrupted rollback');
        };
        await assert.rejects(batch.apply());
        assert(failed);
        assert.equal(await hasPendingSaveImport(root), interruptRollback);
        if (interruptRollback) await assert.rejects(exportSaveBackup(root), {code:'save-changed'});
        fault.close = () => {};
        await recoverSaveImport(root);
        await recoverSaveImport(root);
        assert.deepEqual(await snapshot(root),original);
        assert.equal(await hasPendingSaveImport(root), false);
    });
}

test('cloud snapshots use ZIP-compatible canonical paths and file hashes across the three Main banks', async () => {
    const {root} = storage();
    const bytes = new Uint8Array(await manual('save_17.sav', 17).arrayBuffer());
    const paths = [
        'Documents/Leaf/WHITE ALBUM2/save_17.sav',
        'Documents/Leaf/WHITE ALBUM2 -introductory chapter-/save_17.sav',
        'Documents/Leaf/WHITE ALBUM2 -closing chapter-/save_17.sav',
    ];
    await publish(root, [new File([packSaves(paths.map(path => ({path, bytes})))], 'backup.zip')]);
    const cloud = await snapshotCloudSaves(root);
    assert.deepEqual([...cloud.keys()], paths);
    for (const entry of cloud.values()) {
        assert.equal(entry.size, bytes.length);
        assert.match(entry.hash, /^[0-9a-f]{64}$/);
        assert.equal(entry.hash, cloud.get(paths[0]).hash);
        assert.deepEqual(new Uint8Array(await entry.file.arrayBuffer()), bytes);
    }
    assert.equal(canonicalizeSavePath('Leaf/WHITE ALBUM2/SAVE_17.SAV'), paths[0]);
    assert.throws(() => validateSaveBytes('save_17.sav', bytes), {code:'invalid-save'});
    assert.throws(() => canonicalizeSavePath('Documents/Leaf/WHITE ALBUM2 Special Contents/save_17.sav'), {code:'unsafe-path'});
});

test('applying a cloud update checks incoming content and refuses stale expected local hashes', async () => {
    const {root} = storage(), {root:source} = storage();
    const path = canonicalizeSavePath('save_17.sav');
    await publish(root, [manual('save_17.sav', 1)]);
    await publish(source, [manual('save_17.sav', 2)]);
    const old = (await snapshotCloudSaves(root)).get(path), remote = (await snapshotCloudSaves(source)).get(path);
    const writes = [{path, bytes:remote.file, hash:remote.hash}];
    const expected = new Map([[path, old.hash]]);
    await assert.rejects(applyCloudSaveChanges(root, {
        writes:[{...writes[0], hash:old.hash}], deletes:[], expected,
    }), {code:'invalid-save'});
    await assert.rejects(applyCloudSaveChanges(root, {writes, deletes:[path], expected}), {code:'invalid-save'});
    assert.equal((await snapshotCloudSaves(root)).get(path).hash, old.hash);
    await applyCloudSaveChanges(root, {writes, deletes:[], expected});
    assert.equal((await snapshotCloudSaves(root)).get(path).hash, remote.hash);
    await assert.rejects(applyCloudSaveChanges(root, {writes:[], deletes:[path], expected}), {code:'save-changed'});
    assert.equal((await snapshotCloudSaves(root)).get(path).hash, remote.hash);
    await applyCloudSaveChanges(root, {writes:[], deletes:[path], expected:new Map([[path, remote.hash]])});
    assert.equal((await snapshotCloudSaves(root)).size, 0);
});

test('a cloud sync interruption rolls back both new files and deleted slots', async () => {
    const {root, fault} = storage(), {root:source} = storage();
    const first = canonicalizeSavePath('save_01.sav'), second = canonicalizeSavePath('save_02.sav');
    const added = canonicalizeSavePath('save_03.sav');
    await publish(root, [manual('save_01.sav', 1), manual('save_02.sav', 2)]);
    await publish(source, [manual('save_03.sav', 3)]);
    const initial = await snapshotCloudSaves(root);
    const {file, hash} = (await snapshotCloudSaves(source)).get(added);
    const expected = new Map([[first, initial.get(first).hash], [second, initial.get(second).hash], [added, null]]);
    fault.remove = name => { if (name === 'save_02.sav') throw new Error('Interrupted delete'); };
    await assert.rejects(applyCloudSaveChanges(root, {
        writes:[{path:added, bytes:file, hash}], deletes:[first, second], expected,
    }), /Interrupted delete/);
    assert.equal(await hasPendingSaveImport(root), false);
    const restored = await snapshotCloudSaves(root);
    assert.equal(restored.size, 2);
    assert.equal(restored.get(first).hash, initial.get(first).hash);
    assert.equal(restored.get(second).hash, initial.get(second).hash);
});

test('an interrupted cloud transaction restores saves and their common version together', async () => {
    const {root, fault} = storage(), {root:source} = storage();
    const path = canonicalizeSavePath('save_17.sav');
    await publish(root, [manual('save_17.sav', 1)]);
    await publish(source, [manual('save_17.sav', 2)]);
    const old = (await snapshotCloudSaves(root)).get(path);
    const remote = (await snapshotCloudSaves(source)).get(path);
    const original = JSON.stringify({owner:'account', commit:'original', entries:[{path, hash:old.hash, size:old.size}]});
    const updated = JSON.stringify({owner:'account', commit:'updated', entries:[{path, hash:remote.hash, size:remote.size}]});
    const readBinding = async () => (await (await root.getFileHandle(cloudSaveBindingFile)).getFile()).text();
    await applyCloudSaveChanges(root, {writes:[], deletes:[], expected:new Map(), binding:original});
    assert.equal(await readBinding(), original);
    assert.equal((await snapshotCloudSaves(root)).size, 1);
    assert.equal((await exportSaveBackup(root)).count, 1);
    assert.equal(canonicalizeSavePath(cloudSaveBindingFile), null);
    await assert.rejects(prepareSaveImport(root, [new File([updated], cloudSaveBindingFile)]), {code:'invalid-save'});

    const changes = {writes:[{path, bytes:remote.file, hash:remote.hash}], deletes:[],
        expected:new Map([[path, old.hash]]), binding:updated};
    let interrupted = false;
    fault.remove = name => {
        if (!interrupted && name === 'pending.json') {
            interrupted = true;
            throw new Error('Interrupted commit');
        }
    };
    fault.close = name => { if (interrupted && name === 'save_17.sav') throw new Error('Interrupted rollback'); };
    await assert.rejects(applyCloudSaveChanges(root, changes), {code:'restore-failed'});
    assert.equal(await hasPendingSaveImport(root), true);
    assert.equal(await readBinding(), updated);
    await assert.rejects(snapshotCloudSaves(root), {code:'save-changed'});
    fault.close = () => {};
    await recoverSaveImport(root);
    assert.equal(await readBinding(), original);
    assert.equal((await snapshotCloudSaves(root)).get(path).hash, old.hash);

    await applyCloudSaveChanges(root, changes);
    assert.equal(await readBinding(), updated);
    assert.equal((await snapshotCloudSaves(root)).get(path).hash, remote.hash);
});
