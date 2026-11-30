import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrefetchResolver, uiPrefetchCandidates } from '../platform/web/prefetch-assets.mjs';

function archive(entries, lac = false) {
    const start = lac ? 8 : 16, stride = lac ? 40 : 44;
    const end = start + entries.length * stride;
    const bytes = Buffer.alloc(end + entries.reduce((n, [, length]) => n + length, 0));
    bytes.write(lac ? 'LAC\0' : 'KCAP');
    bytes.writeUInt32LE(entries.length, start - 4);
    const ranges = [];
    let offset = end;
    for (const [i, [name, length, flag = 0]] of entries.entries()) {
        const at = start + i * stride;
        for (const [n, value] of Buffer.from(name).entries()) bytes[at + (lac ? 0 : 4) + n] = lac ? value ^ 255 : value;
        if (lac) bytes[at + 31] = flag;
        else bytes.writeUInt32LE(flag, at);
        bytes.writeUInt32LE(length, at + (lac ? 32 : 40));
        bytes.writeUInt32LE(offset, at + 36);
        ranges.push({ offset, length });
        offset += length;
    }
    return { bytes, ranges, end };
}

function fixture(files, language, intercept) {
    const manifest = { files: Object.entries(files).map(([path, file]) => ({ path, size: file.bytes.length })) };
    const reads = [];
    const resolver = createPrefetchResolver(manifest, async (path, offset, length, signal) => {
        const file = files[path];
        assert.ok(offset >= 0 && offset + length <= file.end, 'resolver read outside directory: ' + path);
        reads.push({ path, offset, length });
        await intercept?.(path, offset, signal);
        return file.bytes.subarray(offset, offset + length);
    }, { language });
    return { ...resolver, reads };
}
const expected = (path, file, index) => ({ path, ...file.ranges[index] });

test('loose files, global patch, root and explicit IC follow the mounted image lookup', async () => {
    const grp = archive([['base.tga', 8, 1], ['select.tga', 5], ['BASE.TGA', 12]]);
    const patch = archive([['select.tga', 3]]);
    const ic = archive([['fallback.tga', 4], ['base.tga', 9]]);
    const loose = { bytes: Buffer.alloc(13), end: 0 };
    const { resolve, reads } = fixture({
        'GRP.PAK': grp, 'PATCH.PAK': patch, 'IC/GRP.PAK': ic,
        'GRP/Translated.TGA': loose, 'IC/grp/base.tga': loose, 'IC/grp/fallback.tga': loose,
    });
    assert.deepEqual(await resolve({ group: 'grp', name: 'translated.tga' }), { path: 'GRP/Translated.TGA', offset: 0, length: 13 });
    assert.deepEqual(await resolve({ group: 'IC\\GRP', name: 'BASE.TGA' }), { path: 'IC/grp/base.tga', offset: 0, length: 13 });
    assert.equal(reads.length, 0);
    assert.deepEqual(await resolve({ group: 'grp', name: 'select.tga' }), expected('PATCH.PAK', patch, 0));
    assert.deepEqual(await resolve({ group: 'GRP', name: 'base.TGA' }), expected('GRP.PAK', grp, 0));
    assert.deepEqual(await resolve({ group: 'grp', name: 'fallback.tga' }), expected('IC/GRP.PAK', ic, 0));
    const prior = reads.length;
    assert.equal(await resolve({ group: 'grp', name: 'absent.tga' }), null);
    assert.equal(reads.length, prior);
});

test('localized KCAP markers scope duplicate image names before the original image banks', async () => {
    const grouped = archive([['bak', 0, 99], ['tile.tga', 4], ['grp', 0], ['tile.tga', 9],
        ['script', 0], ['unused.tga', 8]]);
    const physical = archive([['tile.tga', 5], ['unused.tga', 6]]);
    const files = { 'en.pak': grouped, 'GRP.PAK': physical, 'Bak.pak': physical };
    const { resolve } = fixture(files, 'en-US');
    assert.deepEqual(await resolve({ group: 'grp', name: 'tile.tga' }), expected('en.pak', grouped, 3));
    assert.deepEqual(await resolve({ group: 'bak', name: 'tile.tga' }), expected('en.pak', grouped, 1));
    assert.deepEqual(await resolve({ group: 'grp', name: 'unused.tga' }), expected('GRP.PAK', physical, 1));
    assert.deepEqual(await fixture(files, 'zh-CN').resolve({ group: 'grp', name: 'tile.tga' }), expected('GRP.PAK', physical, 0));
    assert.deepEqual(await fixture(files, 'uk-UA').resolve({ group: 'grp', name: 'tile.tga' }), expected('en.pak', grouped, 3));
    const patch = archive([['tile.tga', 15]]);
    assert.deepEqual(await fixture({ ...files, 'patch.pak': patch }, 'en-US').resolve({ group: 'grp', name: 'tile.tga' }),
        expected('patch.pak', patch, 0));
});

test('audio resolves the actual root or IC bank, including WAV effects and split music introductions', async () => {
    const bgm = archive([['BGM_001.ogg', 6], ['BGM_001_a.ogg', 7], ['BGM_005_a.ogg', 10], ['BGM_005_b.ogg', 11]], true);
    const icBgm = archive([['BGM_005.ogg', 9]], true);
    const se = archive([['SE_9015.wav', 6], ['SE_9211.ogg', 11, 1], ['SE_9211.wav', 7]], true);
    const icSe = archive([['SE_9015.ogg', 20], ['SE_9212.wav', 9]], true);
    const voice = archive([['1008_0010_10.ogg', 11]], true);
    const icVoice = archive([['1002_0000_10.ogg', 5]], true);
    const { resolve } = fixture({ 'BGM.pak': bgm, 'IC/BGM.pak': icBgm, 'SE.PAK': se, 'IC/SE.PAK': icSe,
        'voice.PAK': voice, 'IC/VOICE.PAK': icVoice });
    assert.deepEqual(await resolve({ group: 'bgm', id: 1 }), expected('BGM.pak', bgm, 0));
    assert.deepEqual(await resolve({ group: 'bgm', id: 5, loop: true }), expected('BGM.pak', bgm, 2));
    assert.deepEqual(await resolve({ group: 'se', id: 9015 }), expected('SE.PAK', se, 0));
    assert.deepEqual(await resolve({ group: 'se', id: 9211 }), expected('SE.PAK', se, 1));
    assert.deepEqual(await resolve({ group: 'se', id: 9212 }), expected('IC/SE.PAK', icSe, 1));
    assert.deepEqual(await resolve({ group: 'voice', name: '1002_0000_10.ogg' }), expected('IC/VOICE.PAK', icVoice, 0));
});

test('a 38k-member LAC needs only the header and one directory request for all voice names', async () => {
    const voice = archive(Array.from({ length: 38736 }, (_, i) => [String(10000 + i) + '_0001_04.ogg', 1]), true);
    const { resolve, reads } = fixture({ 'VOICE.PAK': voice });
    const query = i => ({ group: 'voice', name: String(i + 10000) + '_0001_04.ogg' });
    assert.deepEqual(await resolve(query(23456)), expected('VOICE.PAK', voice, 23456));
    assert.deepEqual(reads.map(({ offset, length }) => [offset, length]), [[0, 8], [8, 38736 * 40]]);
    const prior = reads.length;
    assert.deepEqual(await resolve(query(23457)), expected('VOICE.PAK', voice, 23457));
    assert.equal(reads.length, prior);
});

test('canceling during index IO does not publish a partial directory or poison its next reader', async () => {
    const grp = archive([['member.tga', 3]]);
    const controller = new AbortController();
    const { resolve, reads } = fixture({ 'grp.pak': grp }, 'ja-JP', (_path, offset, signal) => {
        if (offset === 16 && signal === controller.signal) controller.abort();
    });
    const query = { group: 'grp', name: 'member.tga' };
    await assert.rejects(resolve(query, controller.signal), { name: 'AbortError' });
    assert.deepEqual(await resolve(query, new AbortController().signal), expected('grp.pak', grp, 0));
    assert.equal(reads.filter(({ offset }) => offset === 16).length, 2);
});

test('voice lookup reads the directory once and all subsequent lookups stay in memory', async () => {
    const voice = archive(Array.from({ length: 2048 }, (_, i) =>
        ['1002_' + String(i).padStart(4, '0') + '_10.ogg', 2]), true);
    const asset = line => ({ group: 'voice', name: '1002_' + String(line).padStart(4, '0') + '_10.ogg' });
    const { peek, resolve, reads } = fixture({ 'VOICE.PAK': voice });
    assert.equal(await peek(asset(124)), undefined);
    assert.equal(await peek({ group: 'bgm', id: 1 }), null);
    assert.equal(reads.length, 0);
    assert.deepEqual(await resolve(asset(124)), expected('VOICE.PAK', voice, 124));
    const prior = reads.length;
    assert.deepEqual(await peek(asset(125)), expected('VOICE.PAK', voice, 125));
    assert.equal(await peek({ group: 'voice', name: '1002_0124_19.ogg' }), null);
    assert.deepEqual(await peek(asset(2010)), expected('VOICE.PAK', voice, 2010));
    assert.equal(prior, 2);
    await assert.rejects(peek(asset(2010), AbortSignal.abort()), { name: 'AbortError' });
    assert.equal(reads.length, prior);
});

test('peek never waits on an unfinished index or skips unknown higher-priority layers', async () => {
    const grp = archive([['member.tga', 6]]);
    const patch = archive([['member.tga', 5]]);
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const controller = new AbortController();
    const { peek, resolve, reads } = fixture({ 'grp.pak': grp, 'patch.pak': patch,
        'grp/loose.tga': { bytes: Buffer.alloc(3), end: 0 } }, 'zh-CN', async (_path, _offset, signal) => {
        if (signal === controller.signal) { started.resolve(); await release.promise; }
    });
    const asset = { group: 'grp', name: 'member.tga' };
    assert.deepEqual(await peek({ group: 'grp', name: 'loose.tga' }), { path: 'grp/loose.tga', offset: 0, length: 3 });
    const pending = resolve(asset, controller.signal);
    try {
        await started.promise;
        assert.equal(await peek(asset), undefined);
        assert.equal(reads.length, 1);
        assert.deepEqual(await resolve(asset), expected('patch.pak', patch, 0));
        assert.deepEqual(await peek(asset), expected('patch.pak', patch, 0));
        controller.abort();
    } finally { release.resolve(); }
    await assert.rejects(pending, { name: 'AbortError' });
    assert.deepEqual(await peek(asset), expected('patch.pak', patch, 0));
    assert.ok(reads.every(({ path }) => path === 'patch.pak'));
});

test('malformed ranges and unsafe names never warm another file', async () => {
    const grp = archive([['valid.tga', 5]]);
    const patch = archive([['valid.tga', 8]]);
    patch.bytes.writeUInt32LE(0, 16 + 36);
    const { resolve, reads } = fixture({ 'patch.pak': patch, 'grp.pak': grp });
    for (const asset of [{ group: 'grp', name: '../valid.tga' }, { group: 'grp', name: 'a/b.tga' },
        { group: '../grp', name: 'valid.tga' }, { group: 'voice', name: '1010.sav' }, { group: 'bgm', id: 200 }])
        assert.equal(await resolve(asset), null);
    assert.equal(reads.length, 0);
    await assert.rejects(resolve({ group: 'grp', name: 'valid.tga' }), /Invalid prefetch archive/);
    assert.ok(reads.every(r => r.path === 'patch.pak'));
    const se = archive([['SE_9211.wav', 9]], true);
    se.bytes.writeUInt32LE(se.bytes.length, 8 + 36);
    await assert.rejects(fixture({ 'se.pak': se }).resolve({ group: 'se', id: 9211 }), /Invalid prefetch archive/);
});

test('UI candidates follow just the current skin and header and the five shared sound IDs', () => {
    assert.deepEqual(uiPrefetchCandidates('dialogue', { skin: 2 }).map(x => x.name),
        ['sys_20001.tga','sys_20000.tga','sys_20010.tga','sys_20011.tga']);
    assert.deepEqual(uiPrefetchCandidates('sounds').map(x => x.id), [9211, 9212, 9213, 9214, 9015]);
    for (const [section, count] of [['save',16], ['load',19], ['settings',22]]) {
        const names = uiPrefetchCandidates(section, { skin: 3, header: '05011' }).map(x => x.name);
        assert.equal(new Set(names).size, count);
        assert.ok(names.includes('sys_30100.tga'));
        assert.ok(names.includes('sys_05011.tga'));
        assert.ok(!names.includes('sys_04010.tga'));
    }
    assert.deepEqual(uiPrefetchCandidates('dialogue', { skin: 12 }), []);
});
