import assert from 'node:assert/strict';
import test from 'node:test';
import {exportSaveBackup, hasPendingSaveImport, prepareSaveImport, recoverSaveImport} from '../platform/web/save-transfer.mjs';
import {packSaves} from '../platform/web/save-zip.mjs';

// Case-sensitive in-memory OPFS with atomic per-file publication and injectable failures.
function storage() {
    const fault = {close:() => {}};
    const notFound = () => new DOMException('Missing fixture entry','NotFoundError');
    function directory(name) {
        const entries = new Map();
        return {name, kind:'directory', values:() => entries.values(),
            async getDirectoryHandle(name, {create = false} = {}) {
                if (!entries.has(name) && create) entries.set(name, directory(name));
                if (!entries.has(name)) throw notFound();
                return entries.get(name);
            },
            async removeEntry(name) { if (!entries.delete(name)) throw notFound(); },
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
