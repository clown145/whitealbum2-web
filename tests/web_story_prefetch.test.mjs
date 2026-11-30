import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { StoryPrefetch } from '../platform/web/story-prefetch.mjs';

async function until(predicate) {
    const end = Date.now() + 3000;
    while (!predicate() && Date.now() < end) await wait(10);
    assert.ok(predicate(), 'Timed out waiting for planner');
}

function fixture(t, { predict, read, peek = asset => asset.range, idle = () => true, ui = () => [] }) {
    const calls = [];
    const store = {
        idleFor: idle, prefetchStats: () => ({}),
        async readAhead(path, offset, length, signal, picture, resolved) {
            assert.equal(resolved, true, 'the foreground must be able to join the resolved member');
            calls.push({ path, offset, length });
            return read?.(path, signal);
        }
    };
    const resolver = { async resolve(asset) { return asset.range; }, peek };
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
        assert.equal(p.maxLines, 10);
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
            asset('se', 5, 3, 200, 50_000_000), asset('voice', 3, 6, 10, 10)]
    });
    position(1, new Uint8Array(1));
    await until(() => calls.length === 3);
    assert.deepEqual(calls.map(call => call.path), ['voice', 'char', 'se']);
    assert.equal(calls[2].length, 512 * 1024);
    farAllowed = true;
    await until(() => calls.length === 4);
    assert.equal(calls[3].offset, 10);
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

test('a stable ten-line window cannot drain a whole archive', async t => {
    const MiB = 1024 * 1024;
    const { calls, position, prefetch } = fixture(t, {
        predict: () => [asset('bak', 0, 1, 0, 3 * MiB), asset('char', 1, 2, 0, 3 * MiB)]
    });
    position(100, new Uint8Array(1));
    await until(() => prefetch.stats().storyBytes === 4 * MiB);
    position(102);
    await wait(100);
    assert.equal(calls.reduce((sum, call) => sum + call.length, 0), 4 * MiB);
    assert.deepEqual(calls.map(c => c.length), [3 * MiB, MiB]);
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
