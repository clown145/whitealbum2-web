import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createPrefetchResolver } from '../platform/web/prefetch-assets.mjs';
import { scanStory } from '../platform/web/story-prediction.mjs';
import { StoryPrefetch } from '../platform/web/story-prefetch.mjs';

const MiB = 1024 * 1024;

async function until(predicate) {
    const end = Date.now() + 3000;
    while (!predicate() && Date.now() < end) await wait(10);
    assert.ok(predicate(), 'Timed out waiting for planner');
}

function fixture(t, { predict, read, peek = asset => asset.range, idle = () => true, ui = () => [], script = {} }) {
    const calls = [];
    const store = {
        idleFor: idle, prefetchStats: () => ({}),
        async readAhead(path, offset, length, signal, picture, resolved) {
            if (!/\.(?:bnr|txt)$/.test(path)) {
                assert.equal(resolved, true, 'the foreground must be able to join the resolved member');
            }
            calls.push({ path, offset, length });
            return read?.(path, signal, offset, length);
        }
    };
    const resolver = { async resolve(asset) { return asset.range; }, peek, ...script };
    const prefetch = new StoryPrefetch(store, resolver, predict, ui);
    t.after(() => prefetch.dispose());
    const position = (offset, bytes) => prefetch.position({ scene: 'scene', bytes, offset });
    prefetch.start();
    return { prefetch, position, calls };
}

function asset(group, id, line, start, length) {
    return { group, id, line, range: { path: group, offset: start, length } };
}

function clock(t) {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
    t.mock.method(performance, 'now', () => Date.now());
    return async milliseconds => {
        t.mock.timers.tick(milliseconds);
        await new Promise(setImmediate);
    };
}

async function advance(tick, steps, ready = () => false) {
    for (let i = 0; i < steps && !ready(); i++) await tick(500);
}

const script = {
    scriptRange(scene, group, kind) {
        assert.equal(group, 'IC');
        return { path: `${scene}.${kind}`, offset: 0, length: kind === 'bnr' ? 17 : 19 };
    },
    decodeScript(_range, bytes) { return bytes; }
};

function readScript(path, _signal, _offset, length) {
    if (path.endsWith('.bnr')) return new Uint8Array(length).fill(1);
    if (path.endsWith('.txt')) return new Uint8Array(length).fill(2);
}

test('title and return to title cause no speculative IO; active story merges gapless menu members', async t => {
    const tick = clock(t);
    const { calls, prefetch, position } = fixture(t, {
        predict: () => [],
        ui: section => section === 'settings' ? [asset('grp', 1, 0, 32, 32), asset('grp', 2, 0, 0, 32),
            asset('grp', 3, 0, 96, 16)] : []
    });
    await tick(60000);
    assert.deepEqual(calls, []);
    position(0, new Uint8Array(1));
    await tick(0);
    assert.deepEqual(calls, [{path:'grp', offset:0, length:64}]);
    assert.equal(prefetch.stats().completed, 2);
    prefetch.position(null);
    await tick(60000);
    assert.equal(calls.length, 1);
    position(0, new Uint8Array(1));
    await tick(0);
    assert.deepEqual(calls[1], {path:'grp', offset:96, length:16});
});

test('foreground interruptions back off the menu queue while a new story cue proceeds immediately', async t => {
    const tick = clock(t);
    const { calls, position } = fixture(t, {
        predict: p => p.offset ? [asset('voice', 1, 1, 0, 100)] : [],
        ui: section => section === 'save' ? [asset('grp', 1, 0, 0, 900000)] : [],
        read: path => { if (path === 'grp') throw new DOMException('Demand started', 'AbortError'); }
    });
    await tick(2000);
    position(0, new Uint8Array(1));
    await tick(0);
    assert.equal(calls.length, 1);
    await tick(999);
    assert.equal(calls.length, 1);
    await tick(1);
    assert.equal(calls.length, 2);
    await tick(1999);
    assert.equal(calls.length, 2);
    position(1);
    await tick(0);
    assert.deepEqual(calls.map(c => [c.path,c.length]), [['grp',900000],['grp',900000],['voice',100]]);
});

test('an unavailable menu origin pauses all UI requests, then lets a different asset make progress', async t => {
    const tick = clock(t);
    const { calls, position } = fixture(t, {
        predict: () => [],
        ui: section => section === 'load' ? [asset('bad', 1, 0, 0, 32), asset('good', 2, 0, 0, 32)] : [],
        read: path => { if (path === 'bad') throw new Error('HTTP 503'); }
    });
    await tick(2000);
    position(0, new Uint8Array(1));
    await tick(0);
    await tick(29999);
    assert.deepEqual(calls.map(c => c.path), ['bad']);
    await tick(1);
    assert.deepEqual(calls.map(c => c.path), ['bad','good']);
});

test('ten adjacent upcoming voices share a single interval and repeated hints reuse progress', async t => {
    const bytes = new Uint8Array([1]);
    const { prefetch, position, calls } = fixture(t, { predict: p => {
        assert.equal(p.bytes, bytes);
        assert.equal(p.maxLines, 40);
        return Array.from({ length: 10 }, (_, n) => asset('voice', n, n + 1, n * 3000, 3000));
    } });
    position(10, bytes);
    await until(() => prefetch.stats().completed === 10);
    position(20);
    assert.deepEqual(calls, [{ path: 'voice', offset: 0, length: 30000 }]);
});

test('near pictures and effects precede distant speech, long effects get a bounded prefix', async t => {
    let farAllowed = false;
    const { calls, position } = fixture(t, {
        idle: quiet => quiet < 180 || farAllowed,
        predict: () => [asset('voice', 1, 1, 0, 10), asset('char', 2, 2, 100, 100),
            asset('se', 5, 3, 200, 50_000_000), asset('voice', 3, 11, 10, 10)]
    });
    position(1, new Uint8Array(1));
    await until(() => calls.length === 3);
    assert.deepEqual(calls.map(call => call.path), ['voice', 'char', 'se']);
    assert.equal(calls[2].length, 512 * 1024);
    farAllowed = true;
    await until(() => calls.length === 4);
    assert.equal(calls[3].offset, 10);
});

test('the first ten lines use at most 16 MiB before the far idle gate', async t => {
    const tick = clock(t);
    let farAllowed = false;
    const targets = [1, 2, 3, 4, 5, 6, 7, 10, 11, 40, 41];
    const { calls, position } = fixture(t, {
        idle: quiet => quiet < 180 || farAllowed,
        predict: () => ({ hints: targets.map((line, id) => asset('char', id, line, line * 8 * MiB,
            (line === 10 ? 4 : 2) * MiB)) })
    });
    position(4, Uint8Array.of(1));
    await advance(tick, 25);
    assert.equal(calls.reduce((sum, call) => sum + call.length, 0), 16 * MiB);
    assert.ok(calls.some(call => call.offset === 80 * MiB), 'line ten must have near priority');
    assert.ok(calls.every(call => call.offset < 88 * MiB));

    farAllowed = true;
    await advance(tick, 20);
    assert.ok(calls.some(call => call.offset === 88 * MiB));
    assert.ok(calls.some(call => call.offset === 320 * MiB));
    assert.ok(calls.every(call => call.offset < 328 * MiB), 'the prediction must stop at line forty');
});

test('fixed transitions use one active reader and stop after two scene changes', async t => {
    const tick = clock(t), release = Promise.withResolvers();
    const inputs = [];
    let active = 0, peak = 0;
    const { calls, prefetch } = fixture(t, {
        script,
        async read(path, signal, offset, length) {
            peak = Math.max(peak, ++active);
            try {
                if (path === '1002.bnr') await release.promise;
                return readScript(path, signal, offset, length);
            } finally {
                --active;
            }
        },
        predict(p) {
            const firstLine = p.firstLine ?? 1;
            if (p.scene !== '1001') inputs.push([p.scene, p.label, firstLine, p.maxLines, p.bytes[0], p.text?.[0]]);
            return {
                hints: [asset(`art-${p.scene}`, 1, firstLine, 0, 8)],
                next: { kind: 'scene', scene: String(Number(p.scene) + 1), label: Number(p.scene) - 1000, line: firstLine + 2 }
            };
        }
    });
    prefetch.position({ scene: '1001', group: 'IC', offset: 36, bytes: Uint8Array.of(3) });
    try {
        await advance(tick, 20, () => calls.some(call => call.path === '1002.bnr'));
        assert.ok(calls.some(call => call.path === '1002.bnr'));
        const stalled = calls.length;
        await advance(tick, 4);
        assert.equal(calls.length, stalled, 'no second reader may start during script lookup');
    } finally { release.resolve(); }
    await advance(tick, 30);
    assert.equal(peak, 1);
    assert.deepEqual(calls.filter(call => /\.(?:bnr|txt)$/.test(call.path)).map(call => call.path),
        ['1002.bnr', '1002.txt', '1003.bnr', '1003.txt']);
    const uniqueInputs = new Map(inputs.map(input => [JSON.stringify(input), input]));
    assert.deepEqual([...uniqueInputs.values()], [['1002', 1, 3, 40, 1, 2], ['1003', 2, 5, 40, 1, 2]]);
    assert.ok(calls.some(call => call.path === 'art-1003'));
});

test('the mounted script and image banks warm a fixed destination up to its first choice', async t => {
    function call(index, ...args) {
        return [...args.flatMap(arg => typeof arg === 'number' ? [5, 3, arg] : arg), 4, index, 6, 30];
    }
    function program(labels, ...instructions) {
        const start = 12 + 8 * labels.length;
        const words = [0x5243534c, 20, labels.length, ...labels.flatMap(([name, word]) => [name, start + 4 * word]),
            ...instructions.flat()];
        const bytes = Buffer.alloc(words.length * 4);
        words.forEach((word, i) => bytes.writeUInt32LE(word >>> 0, 4 * i));
        return bytes;
    }
    function kcap(entries) {
        const directoryEnd = 16 + entries.length * 44;
        const bytes = Buffer.alloc(directoryEnd + entries.reduce((sum, [, value]) => sum + value.length, 0));
        bytes.write('KCAP');
        bytes.writeUInt32LE(entries.length, 12);
        const ranges = new Map();
        let offset = directoryEnd;
        for (const [i, [name, value]] of entries.entries()) {
            const row = 16 + 44 * i;
            bytes.write(name, row + 4);
            bytes.writeUInt32LE(offset, row + 36);
            bytes.writeUInt32LE(value.length, row + 40);
            value.copy(bytes, offset);
            ranges.set(name, { offset, length: value.length });
            offset += value.length;
        }
        return { bytes, directoryEnd, ranges };
    }

    const portrait = id => call(155, 12, id, 0, 0, 256, 128);
    const transfer = label => call(0, [3, 0], label);
    const sceneA = program([[0, 0]], portrait(1), transfer(7), portrait(2));
    const wrongLabel = [...portrait(3), 0, 1];
    const sceneB = program([[0, 0], [7, wrongLabel.length]], wrongLabel, portrait(4), call(209, 1), portrait(5), transfer(0));
    const sceneC = program([[0, 0]], portrait(6));
    const scripts = kcap([
        ['RouteA.bnr', sceneA], ['RouteA.txt', Buffer.from('RouteB\0')],
        ['RouteB.bnr', sceneB], ['RouteB.txt', Buffer.from('RouteC\0')],
        ['RouteC.bnr', sceneC], ['RouteC.txt', Buffer.from('choice\0')]
    ]);
    const portraits = kcap(Array.from({ length: 6 }, (_, i) =>
        [`chi00000${i + 1}.tga`, Buffer.alloc(4, i + 1)]));
    const mounted = new Map([['script.pak', scripts], ['char.pak', portraits]]);
    const manifest = { files: [...mounted].map(([path, file]) => ({ path, size: file.bytes.length })) };
    const reads = [];
    const readAhead = async (path, offset, length, signal) => {
        signal.throwIfAborted();
        reads.push({ path, offset, length });
        return mounted.get(path).bytes.subarray(offset, offset + length);
    };
    const resolver = createPrefetchResolver(manifest, readAhead, { language: 'ja-JP' });
    const store = { readAhead, idleFor: () => true, prefetchStats: () => ({}) };
    const prefetch = new StoryPrefetch(store, resolver, scanStory, () => []);
    t.after(() => prefetch.dispose());

    const tick = clock(t);
    prefetch.start();
    prefetch.position({ scene: 'RouteA', group: 'script', offset: 20, bytes: sceneA });
    await advance(tick, 30);

    const membersRead = (path, archive) => reads.filter(read => read.path === path && read.offset >= archive.directoryEnd)
        .map(({ offset, length }) => ({ offset, length }));
    assert.deepEqual(membersRead('script.pak', scripts),
        ['RouteA.txt', 'RouteB.bnr', 'RouteB.txt'].map(name => scripts.ranges.get(name)));
    assert.deepEqual(membersRead('char.pak', portraits),
        ['chi000001.tga', 'chi000004.tga'].map(name => portraits.ranges.get(name)));
    assert.equal(prefetch.stats().errors, 0);
});

test('rewind discards a stale scene read and resumes near assets before a choice barrier', async t => {
    const tick = clock(t), release = Promise.withResolvers();
    let staleSignal, interrupted = false;
    const { calls, prefetch } = fixture(t, {
        script,
        async read(path, signal, offset, length) {
            if (path === '1002.bnr') {
                staleSignal = signal;
                await release.promise;
            } else if (path === 'char' && !interrupted) {
                interrupted = true;
                throw new DOMException('Foreground demand', 'AbortError');
            }
            return readScript(path, signal, offset, length);
        },
        predict(p) {
            if (p.scene === '1002') return { hints: [asset('stale-art', 1, 1, 0, 8)] };
            if (p.offset >= 100) return { hints: [], next: { kind: 'scene', scene: '1002', label: 0, line: 2 } };
            return { hints: [asset('char', 1, 1, 44, 3)] };
        }
    });
    prefetch.position({ scene: '1001', group: 'IC', offset: 100, bytes: Uint8Array.of(1) });
    try {
        await advance(tick, 20, () => !!staleSignal);
        assert.ok(staleSignal);
        prefetch.position({ scene: '1001', group: 'IC', offset: 40 });
        assert.equal(staleSignal.aborted, true);
    } finally { release.resolve(); }
    await advance(tick, 30);
    prefetch.position({ scene: '1001', group: 'IC', offset: 44 });
    await advance(tick, 10);
    assert.deepEqual(calls.map(call => [call.path, call.offset]), [['1002.bnr', 0], ['char', 44], ['char', 44]]);
    assert.equal(prefetch.stats().completed, 1);
    assert.equal(prefetch.stats().errors, 0);
});

test('rewind invalidates pending work and visibility guards background transfers', async t => {
    let aborted = false;
    const { prefetch, position, calls } = fixture(t, {
        predict: p => [asset(p.offset === 10 ? 'bak' : 'char', 0, 1, 0, 100)],
        read: (path, signal) => path === 'char' ? new Promise((_, reject) =>
            signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); })) : undefined
    });
    position(50, new Uint8Array(1));
    await until(() => calls.length === 1);
    prefetch.setVisible(false);
    position(10);
    await until(() => aborted);
    await wait(100);
    assert.equal(calls.length, 1);
    prefetch.setVisible(true);
    await until(() => calls.length === 2);
    assert.equal(calls[1].path, 'bak');
});

test('a stable window shares its 64 MiB limit between asset and script ranges', async t => {
    const tick = clock(t);
    const { calls, prefetch } = fixture(t, {
        script, read: readScript,
        predict: p => ({
            hints: Array.from({ length: 9 }, (_, i) => asset(p.scene === '1001' ? 'bak' : 'char', i,
                (p.firstLine ?? 1) + i, i * 8 * MiB, 4 * MiB)),
            next: p.scene === '1001' ? { kind: 'scene', scene: '1002', label: 0, line: 11 } : undefined
        })
    });
    prefetch.position({ scene: '1001', group: 'IC', offset: 100, bytes: Uint8Array.of(1) });
    await advance(tick, 50);
    assert.deepEqual(calls.filter(call => call.path.startsWith('1002.')), [
        { path: '1002.bnr', offset: 0, length: 17 }, { path: '1002.txt', offset: 0, length: 19 }
    ]);
    assert.ok(calls.every(call => call.length <= 8 * MiB));
    assert.equal(calls.reduce((sum, call) => sum + call.length, 0), 64 * MiB);
    const count = calls.length;
    prefetch.position({ scene: '1001', group: 'IC', offset: 104 });
    await advance(tick, 15);
    assert.equal(calls.length, count);
});

test('advancing frees the previous scene bytes while keeping members shared with the new window', async t => {
    const tick = clock(t);
    const assets = Array.from({ length: 9 }, (_, i) => asset('bak', i, 11 + i, i * 8 * MiB, 8 * MiB));
    const { calls, prefetch, position } = fixture(t, { predict: p => p.offset === 100 ? assets.slice(0, 8) : assets.slice(1) });
    position(100, Uint8Array.of(1));
    await advance(tick, 30);
    assert.equal(calls.length, 8);
    assert.equal(prefetch.stats().windowBytes, 64 * MiB);
    position(104);
    await advance(tick, 20);
    assert.equal(calls.length, 9);
    assert.deepEqual(calls.at(-1), { path: 'bak', offset: 64 * MiB, length: 8 * MiB });
    assert.equal(prefetch.stats().windowBytes, 64 * MiB);
});

test('a foreground interruption defers the same whole known story member', async t => {
    const tick = clock(t);
    let first = true;
    const { prefetch, calls, position } = fixture(t, {
        predict: () => [asset('char', 1, 1, 500, 1900000)],
        read() {
            if (first) { first = false; throw new DOMException('Foreground demand', 'AbortError'); }
        }
    });
    await tick(2000);
    position(0, new Uint8Array(1));
    await tick(0);
    await tick(199);
    assert.equal(calls.length,1);
    await tick(1);
    assert.deepEqual(calls.map(c => [c.offset,c.length]), [[500,1900000],[500,1900000]]);
    assert.equal(prefetch.stats().completed,1);
});

test('a timed out hint yields to a later valid asset and retries with backoff', async t => {
    const { prefetch, calls, position } = fixture(t, {
        predict: () => [asset('se', 1, 1, 0, 8), asset('char', 1, 2, 0, 8)],
        read: path => { if (path === 'se') throw new DOMException('Timed out', 'TimeoutError'); }
    });
    position(10,new Uint8Array(1));
    await until(() => prefetch.stats().completed === 1);
    assert.deepEqual(calls.map(call => call.path), ['se','char']);
    assert.equal(prefetch.stats().errors, 1);
});

test('revisiting a scene rechecks its actual Range cache', async t => {
    const { calls, position, prefetch } = fixture(t, { predict: p => [asset(p.offset === 10 ? 'char' : 'bak', 1, 1, 0, 8)] });
    position(10, new Uint8Array(1));
    await until(() => prefetch.stats().completed === 1);
    position(30);
    await until(() => prefetch.stats().completed === 2);
    position(10);
    await until(() => prefetch.stats().completed === 3);
    assert.deepEqual(calls.map(call => call.path), ['char','bak','char']);
});

test('failure to locate a future voice cannot delay an already located first voice', async t => {
    const { position, calls } = fixture(t, {
        predict: () => [asset('voice', 1, 1, 0, 100), asset('voice', 2, 2, 100, 100)],
        peek() { throw new Error('Unavailable optional directory page'); }
    });
    position(10,new Uint8Array(1));
    await until(() => calls.length === 2);
    assert.deepEqual(calls.map(({offset,length}) => [offset,length]), [[0,100],[100,100]]);
});

test('theme-specific hints only use a skin once observed in the running game', t => {
    const seen = [];
    const prefetch = new StoryPrefetch({}, {}, () => [], (section, { skin }) => {
        if (section === 'dialogue') seen.push(skin);
        return [];
    });
    t.after(() => prefetch.dispose());
    prefetch.position({ scene:'scene', offset:0, bytes:new Uint8Array(1), skin:4 });
    prefetch.position({ scene:'scene', offset:20, skin:4 });
    prefetch.position({ scene:'scene', offset:24, skin:2 });
    assert.deepEqual(seen, [null,4,2]);
});
