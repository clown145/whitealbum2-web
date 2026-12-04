import test from 'node:test';
import assert from 'node:assert/strict';
import { createPrefetchResolver, decodeScript, uiPrefetchCandidates } from '../platform/web/prefetch-assets.mjs';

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

test('script lookup follows loose, patch and selected-language aliases in the original scopes', async () => {
    const zh = archive([['1001.bnr', 8, 1], ['1002.txt', 7], ['1004.bnr', 13]]);
    const ja = archive([['1001.bnr', 12], ['1002.txt', 8]]);
    const patch = archive([['1002.txt', 6]]);
    const icPatch = archive([['1001.bnr', 7]]);
    const ic = archive([['1004.bnr', 9]]);
    const files = { 'ck-gal.pak': zh, 'script.pak': ja, 'patch.pak': patch, 'IC/patch.pak': icPatch, 'IC/ck-gal.pak': ic,
        'ck-gal/1003.txt': { bytes: Buffer.alloc(3), end: 0 }, 'script/1003.txt': { bytes: Buffer.alloc(4), end: 0 } };
    const { scriptRange } = fixture(files, 'zh-CN');
    assert.deepEqual(await scriptRange('1001', 'script', 'bnr'), { ...expected('ck-gal.pak', zh, 0), compressed: true });
    assert.deepEqual(await scriptRange('1002', 'ck-gal', 'txt'), { ...expected('patch.pak', patch, 0), compressed: false });
    assert.deepEqual(await scriptRange('1003', 'script', 'txt'), { path: 'ck-gal/1003.txt', offset: 0, length: 3, compressed: false });
    assert.deepEqual(await scriptRange('1004', 'IC\\CK-GAL', 'bnr'), { ...expected('ck-gal.pak', zh, 2), compressed: false });
    assert.deepEqual(await scriptRange('1001', { group: 'ck-gal', directory: 'IC' }, 'bnr'),
        { ...expected('IC/patch.pak', icPatch, 0), compressed: false });
    assert.equal(await scriptRange('1004', 'IC/script', 'bnr'), null, 'absent logical IC bank should not create an alias');
    assert.equal(await scriptRange('1003', 'IC/ck-gal', 'txt'), null, 'root loose files must not leak into IC');
    const japanese = fixture(files, 'ja-JP').scriptRange;
    assert.deepEqual(await japanese('1001', 'ck-gal', 'bnr'), { ...expected('script.pak', ja, 0), compressed: false });
    assert.deepEqual(await japanese('1003', 'ck-gal', 'txt'), { path: 'script/1003.txt', offset: 0, length: 4, compressed: false });
});

test('English and Ukrainian script scopes keep their original root and IC fallbacks', async () => {
    const base = archive([['1001.bnr', 8], ['1002.txt', 18]]);
    const ic = archive([['1002.txt', 20], ['1003.txt', 21]]);
    const en = archive([['bak', 0], ['1001.bnr', 5], ['script', 0], ['1001.bnr', 9, 1]]);
    const ua = archive([['script', 0], ['1001.bnr', 14], ['1005.txt', 15], ['ic/script', 0], ['1001.bnr', 16]]);
    const files = { 'script.pak': base, 'IC/script.pak': ic, 'en.pak': en, 'ua.pak': ua,
        'script/1004.txt': { bytes: Buffer.alloc(4), end: 0 }, 'en/1004.txt': { bytes: Buffer.alloc(5), end: 0 },
        'ua/1004.txt': { bytes: Buffer.alloc(6), end: 0 } };
    const english = fixture(files, 'en-US').scriptRange;
    for (const group of ['ck-gal', 'IC/ck-gal']) {
        assert.deepEqual(await english('1001', group, 'bnr'), { ...expected('en.pak', en, 3), compressed: true });
    }
    assert.deepEqual(await english('1002', 'script', 'txt'), { ...expected('script.pak', base, 1), compressed: false });
    assert.deepEqual(await english('1002', 'IC/script', 'txt'), { ...expected('IC/script.pak', ic, 0), compressed: false });
    assert.deepEqual(await english('1003', 'ck-gal', 'txt'), { ...expected('IC/script.pak', ic, 1), compressed: false });
    assert.deepEqual(await english('1004', 'ck-gal', 'txt'), { path: 'script/1004.txt', offset: 0, length: 4, compressed: false });

    const ukrainian = fixture(files, 'uk-UA').scriptRange;
    assert.deepEqual(await ukrainian('1001', 'ck-gal', 'bnr'), { ...expected('ua.pak', ua, 1), compressed: false });
    assert.deepEqual(await ukrainian('1001', 'IC/script', 'bnr'), { ...expected('ua.pak', ua, 4), compressed: false });
    assert.equal(await ukrainian('1005', 'IC/script', 'txt'), null);
    assert.deepEqual(await ukrainian('1003', 'IC/script', 'txt'), { ...expected('IC/script.pak', ic, 1), compressed: false });
    const fallbackFiles = { ...files };
    delete fallbackFiles['ua.pak'];
    delete fallbackFiles['script/1004.txt'];
    const fallback = fixture(fallbackFiles, 'uk-UA');
    assert.deepEqual(await fallback.scriptRange('1001', 'IC/script', 'bnr'), { ...expected('en.pak', en, 3), compressed: true });
    assert.deepEqual(await fallback.scriptRange('1004', 'ck-gal', 'txt'), { path: 'ua/1004.txt', offset: 0, length: 6, compressed: false });
    const unsplit = fixture({ ...files, 'ua.pak': archive([['script', 0], ['1001.bnr', 14]]) }, 'uk-UA');
    await assert.rejects(unsplit.scriptRange('1001', 'IC/script', 'bnr'), /Invalid prefetch archive directory/);
});

test('script lookup skips unknown paths and uses the per-call reader for all uncached directories', async () => {
    const script = archive([['1001.bnr', 10], ['1001.txt', 11]]);
    const voice = archive([['1002_0000_10.ogg', 6]], true);
    const files = { 'ck-gal.pak': script, 'voice.pak': voice };
    const { scriptRange, resolve, peek, reads } = fixture(files);
    const controller = new AbortController();
    const charged = [];
    const readRange = async (path, offset, length, signal, picture, member) => {
        assert.equal(signal, controller.signal);
        assert.equal(picture, false);
        assert.ok(offset + length <= files[path].end);
        charged.push({ path, offset, length, member });
        return files[path].bytes.subarray(offset, offset + length);
    };
    assert.equal(await scriptRange('../1001', 'script', 'bnr', controller.signal, readRange), null);
    assert.equal(await scriptRange('1001', 'script', 'bmp', controller.signal, readRange), null);
    assert.equal(await scriptRange('1001', 'other', 'bnr', controller.signal, readRange), null);
    assert.equal(await scriptRange('1001', { group: 'ck-gal', directory: 'other' }, 'bnr', controller.signal, readRange), null);
    assert.equal(charged.length, 0);
    const asset = { group: 'voice', name: '1002_0000_10.ogg' };
    assert.equal(await peek(asset, controller.signal), undefined);
    assert.deepEqual(await scriptRange('1001', 'ck-gal', 'bnr', controller.signal, readRange),
        { ...expected('ck-gal.pak', script, 0), compressed: false });
    assert.deepEqual(await scriptRange('1001', 'ck-gal', 'txt', controller.signal, readRange),
        { ...expected('ck-gal.pak', script, 1), compressed: false });
    assert.deepEqual(await resolve(asset, controller.signal, readRange), expected('voice.pak', voice, 0));
    assert.deepEqual(charged.map(({ path, offset, member }) => [path, offset, member]),
        [['ck-gal.pak', 0, false], ['ck-gal.pak', 16, true], ['voice.pak', 0, false], ['voice.pak', 8, true]]);
    controller.abort();
    await assert.rejects(scriptRange('1001', 'ck-gal', 'bnr', controller.signal, readRange), { name: 'AbortError' });
    assert.equal(reads.length, 0);
});

test('KCAP script decoding handles literals, matches and both headers, rejecting unsafe streams', () => {
    function packed(expanded, tokens, countPrefix = true) {
        const bytes = Buffer.alloc(8 + tokens.length);
        bytes.writeUInt32LE(countPrefix ? bytes.length : tokens.length, 0);
        bytes.writeUInt32LE(expanded, 4);
        bytes.set(tokens, 8);
        return bytes;
    }
    const decode = bytes => decodeScript({ compressed: true, length: bytes.length }, bytes, 'bnr');
    assert.deepEqual(Buffer.from(decode(packed(6, [3, 65, 66, 0xee, 0xf1]))), Buffer.from('ABABAB'));
    assert.deepEqual(Buffer.from(decode(packed(3, [0, 0, 0], false))), Buffer.from('   '));
    const original = Buffer.from([0x81, 0x5c, 0, 0]);
    assert.equal(decodeScript({ compressed: false, length: original.length }, original, 'txt'), original);
    assert.throws(() => decodeScript({ compressed: false, length: 2 }, original, 'txt'), /stored script range/);
    assert.throws(() => decode(packed(4 * 1024 * 1024 + 1, [1, 65])), /prediction size limit/);
    assert.throws(() => decode(packed(3, [0, 0xee, 0xf0])), /dictionary tail/);
    assert.throws(() => decode(packed(3, [0, 0])), /Truncated/);
    assert.throws(() => decode(packed(2, [0, 0, 0])), /declared length/);
    assert.throws(() => decode(packed(1, [1, 65, 66])), /trailing input/);
    const badLength = packed(1, [1, 65]);
    badLength.writeUInt32LE(1, 0);
    assert.throws(() => decode(badLength), /stored length mismatch/);
});

test('ambiguous script names block speculative lookup without masking ordinary assets', async () => {
    const patch = archive([['1001.bnr', 10], ['1001.BNR', 12], ['picture.tga', 16]]);
    const fallback = archive([['1001.bnr', 6]]);
    const { scriptRange, resolve, reads } = fixture({ 'patch.pak': patch, 'ck-gal.pak': fallback });
    await assert.rejects(scriptRange('1001', 'ck-gal', 'bnr'), /Invalid prefetch archive directory/);
    assert.deepEqual(await resolve({ group: 'grp', name: 'picture.tga' }), expected('patch.pak', patch, 2));
    assert.ok(reads.every(read => read.path === 'patch.pak'));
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
