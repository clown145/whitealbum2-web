import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';

const mainPath = 'Documents/Leaf/WHITE ALBUM2/';

export async function installTransferModules(page) {
    for (const name of ['save-transfer.mjs', 'save-zip.mjs']) {
        await page.route('**/' + name, route => route.fulfill({
            path:resolve('platform/web', name), contentType:'text/javascript'
        }));
    }
}

// Called only between completed AOT processes, against the harness's disposable profile.
export async function transferAotSlots(page) {
    const { paths, overwrites, imported, sameBytes, invalidRejected, intact } = await page.evaluate(async () => {
        const {exportSaveBackup, prepareSaveImport} = await import('/save-transfer.mjs');
        const root = await navigator.storage.getDirectory();
        const gameRoot = await root.getDirectoryHandle('wa2-main');
        let bank = gameRoot, chapter = gameRoot;
        for (const name of ['Documents','Leaf','WHITE ALBUM2']) bank = await bank.getDirectoryHandle(name);
        for (const name of ['documents','leaf','white album2 -closing chapter-'])
            chapter = await chapter.getDirectoryHandle(name, {create:true});
        const names = ['save_17.sav', 'save_Q.sav', 'Sys.sav'];
        const file = async name => (await bank.getFileHandle(name)).getFile();
        for (const name of names) {
            const source = await file(name);
            try { await prepareSaveImport(root, [source]); }
            catch (cause) { throw new Error('AOT fixture validation failed for ' + name + ' (' + source.size + ' bytes): ' + cause); }
        }
        const digest = async name => {
            const sha = await crypto.subtle.digest('SHA-256', await (await file(name)).arrayBuffer());
            return Array.from(new Uint8Array(sha)).join(',');
        };
        const before = await Promise.all(names.map(digest));
        // Chapter paths are folded by the shared C++ adapter. Exercise both the
        // physical lowercase name and the portable PC spelling in the exported ZIP.
        const quick = await file('save_Q.sav');
        const quickBytes = new Uint8Array(await quick.arrayBuffer());
        const chapterQuick = await chapter.getFileHandle('save_q.sav', {create:true});
        const writer = await chapterQuick.createWritable();
        await writer.write(quick);
        await writer.close();
        const {blob, count} = await exportSaveBackup(root);
        if (count !== names.length + 1 || !blob) {
            const listing = async dir => { const names = []; for await (const name of dir.keys()) names.push(name); return names; };
            throw new Error('Unexpected fixture export count ' + count + ', main ' + (await listing(bank)) + ', chapter ' + (await listing(chapter)));
        }
        const zip = new File([await blob.arrayBuffer()], 'AOT-backup.zip', {type:'application/zip'});
        const existing = await prepareSaveImport(root, [zip]);

        // Previewing a damaged or duplicate batch must leave both published slots intact.
        const slot = await file(names[0]);
        const invalid = [
            [slot, new File([slot.slice(0, 12)], 'save_Q.sav')],
            [slot, new File([slot], 'SAVE_17.SAV')]
        ];
        let invalidRejected = 0;
        for (const files of invalid) {
            try { await prepareSaveImport(root, files); } catch { ++invalidRejected; }
        }
        const intact = before.join('|') === (await Promise.all(names.map(digest))).join('|');
        for (const name of names) await bank.removeEntry(name);
        await chapter.removeEntry('save_q.sav');
        const empty = await exportSaveBackup(root);
        if (empty.count !== 0 || empty.blob) throw new Error('Export included unrelated OPFS/INI data');
        const restored = await prepareSaveImport(root, [zip]);
        if (restored.overwrites.length) throw new Error('Unexpected overwrite in empty bank');
        await restored.apply();
        const chapterFile = await (await chapter.getFileHandle('save_q.sav')).getFile();
        const chapterBytes = new Uint8Array(await chapterFile.arrayBuffer());
        if (quickBytes.length !== chapterBytes.length || !quickBytes.every((value,i) => value === chapterBytes[i]))
            throw new Error('Chapter quick save differs after transfer');
        return {paths:existing.paths, overwrites:existing.overwrites, imported:restored.paths,
            sameBytes: before.join('|') === (await Promise.all(names.map(digest))).join('|'), invalidRejected, intact};
    });
    const expected = [mainPath + 'save_17.sav', mainPath + 'save_Q.sav', mainPath + 'Sys.sav',
        'Documents/Leaf/WHITE ALBUM2 -closing chapter-/save_Q.sav'];
    for (const actual of [paths, overwrites, imported]) assert.deepEqual(actual.sort(), [...expected].sort());
    assert.equal(invalidRejected, 2);
    assert(intact && sameBytes);
    console.log('Exported and restored both AOT slots byte-for-byte before the independent AOT read process.');
}

// Only a caller-specified PC bank is read. Every archive and all writes stay in the
// temporary test tree or the dedicated loopback OPFS profile, never the PC directory.
export async function checkPcSaveExchange(page, pcDirectory, temporary) {
    const files = (await readdir(pcDirectory, {withFileTypes:true}))
        .filter(entry => entry.isFile() && /^(?:sys|save_(?:[0-9]{2}|q))\.sav$/i.test(entry.name))
        .map(entry => join(pcDirectory, entry.name)).sort();
    assert(files.length > 0, 'The selected PC directory has no Main .sav files');
    const canonical = name => /^sys\.sav$/i.test(name) ? 'Sys.sav'
        : /^save_q\.sav$/i.test(name) ? 'save_Q.sav' : name.toLowerCase();
    const expected = files.map(path => mainPath + canonical(basename(path))).sort();
    const input = await page.evaluateHandle(() => {
        const input = document.createElement('input');
        input.type = 'file';
        input.multiple = true;
        document.body.append(input);
        return input;
    });
    await input.asElement().setInputFiles(files);
    const imported = await input.evaluate(async input => {
        const {exportSaveBackup, prepareSaveImport} = await import('/save-transfer.mjs');
        const root = await navigator.storage.getDirectory();
        const unloaded = await exportSaveBackup(root);
        if (unloaded.count || unloaded.blob) throw new Error('PC import should start in a fresh profile');
        const plan = await prepareSaveImport(root, Array.from(input.files));
        if (plan.overwrites.length) throw new Error('Unexpected existing saves');
        await plan.apply();
        return plan.paths;
    });
    assert.deepEqual(imported.sort(), expected);

    const exported = join(temporary, 'browser-export.zip');
    const download = page.waitForEvent('download');
    await page.evaluate(async expectedCount => {
        const {exportSaveBackup} = await import('/save-transfer.mjs');
        const {blob, count} = await exportSaveBackup(await navigator.storage.getDirectory());
        if (!blob || count !== expectedCount) throw new Error('Incomplete browser export');
        const a = document.createElement('a');
        a.href = URL.createObjectURL(blob);
        a.download = 'browser-export.zip';
        document.body.append(a);
        a.click();
    }, files.length);
    await (await download).saveAs(exported);

    // Python's independent ZIP reader checks the browser export against the real files.
    // Its DEFLATE writer simulates re-packing a PC folder with a conventional ZIP tool.
    const repacked = join(temporary, 'pc-compressed.zip');
    execFileSync('python3', ['-c', `
import json, pathlib, sys, zipfile
paths = json.load(sys.stdin)
with zipfile.ZipFile(sys.argv[1]) as exported, zipfile.ZipFile(sys.argv[2], 'x', zipfile.ZIP_DEFLATED) as portable:
    assert sorted(exported.namelist()) == sorted(paths), 'Unexpected PC export paths'
    for name, source in paths.items():
        original = pathlib.Path(source).read_bytes()
        assert exported.read(name) == original, 'Exported bytes differ from PC source'
        portable.writestr(name, original)
`, exported, repacked], {input:JSON.stringify(Object.fromEntries(files.map(path => [mainPath + canonical(basename(path)), path])))});

    await input.asElement().setInputFiles(repacked);
    const restored = await input.evaluate(async input => {
        const {prepareSaveImport} = await import('/save-transfer.mjs');
        const root = await navigator.storage.getDirectory();
        const overwrite = await prepareSaveImport(root, Array.from(input.files));
        // Removing wa2-main here affects only the disposable profile created for this fixture.
        await root.removeEntry('wa2-main', {recursive:true});
        const restore = await prepareSaveImport(root, Array.from(input.files));
        if (restore.overwrites.length) throw new Error('Expected empty restore destination');
        await restore.apply();
        return {overwrites:overwrite.overwrites, paths:restore.paths};
    });
    assert.deepEqual(restored.overwrites.sort(), expected);
    assert.deepEqual(restored.paths.sort(), expected);
    await input.asElement().setInputFiles(files);
    const matching = await input.evaluate(async input => {
        const root = await navigator.storage.getDirectory();
        let bank = root;
        for (const name of ['wa2-main','Documents','Leaf','WHITE ALBUM2']) bank = await bank.getDirectoryHandle(name);
        for (const file of input.files) {
            const name = file.name.toLowerCase();
            const canonical = name === 'sys.sav' ? 'Sys.sav' : name === 'save_q.sav' ? 'save_Q.sav' : name;
            const saved = await (await bank.getFileHandle(canonical)).getFile();
            const expected = new Uint8Array(await file.arrayBuffer()), restored = new Uint8Array(await saved.arrayBuffer());
            if (restored.length !== expected.length || !expected.every((value,i) => value === restored[i])) return false;
        }
        return true;
    });
    assert(matching);
    console.log('Verified ' + files.length + ' PC saves in both directions with a fresh OPFS profile and an independent ZIP reader/writer.');
    return expected.filter(path => !path.endsWith('/Sys.sav')).length;
}
