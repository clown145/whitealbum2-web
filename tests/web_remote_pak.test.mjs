import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { RemotePakStore } from "../platform/web/remote-pak.mjs";

const bytes = Uint8Array.from({ length: 128 }, (_, n) => n);
const etag = '"test-v1"';
const path = "IC/test.pak";
const manifest = { version: 1, files: [{ path, url: "https://example.test/test.pak", size: bytes.length, etag }] };

function rangeRequest(options) {
    const header = new Headers(options.headers).get("range");
    const [, start, end] = /^bytes=(\d+)-(\d+)$/.exec(header);
    return [Number(start), Number(end) + 1];
}

function partial(start, end, headers = {}, body = bytes.slice(start, end)) {
    return new Response(body, { status: 206, headers: {
        "Content-Range": `bytes ${start}-${end - 1}/${bytes.length}`, ETag: etag, ...headers
    } });
}

test("overlapping, simultaneous and out-of-order reads request only missing bytes", async () => {
    const requested = [];
    const store = new RemotePakStore(manifest, { fetch: async (_, options) => {
        const [start, end] = rangeRequest(options);
        requested.push(...bytes.slice(start, end));
        await new Promise(resolve => setTimeout(resolve, 10));
        return partial(start, end);
    }, maxRangeBytes: 8 });
    const results = await Promise.all([store.read(path, 16, 20), store.read(path, 24, 20), store.read(path, 0, 4)]);
    for (const [i, [start, end]] of [[16, 36], [24, 44], [0, 4]].entries()) {
        assert.deepEqual(results[i], bytes.slice(start, end));
    }
    results[0].fill(255);
    assert.deepEqual(await store.read(path, 18, 5), bytes.slice(18, 23));
    assert.deepEqual(requested.sort((a, b) => a - b), [...bytes.slice(0, 4), ...bytes.slice(16, 44)]);
});

test("a full response is cancelled without consuming its body", async () => {
    let cancelled = false;
    const store = new RemotePakStore(manifest, { retries: 0, fetch: async () =>
        new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 200 }) });
    await assert.rejects(() => store.read(path, 3, 8));
    assert.equal(cancelled, true);
});

test("invalid responses never become successful cache entries", async () => {
    const bad = [
        () => partial(0, 4, { ETag: '"changed"' }), () => partial(0, 4, { "Content-Encoding": "gzip" }),
        () => partial(0, 4, { "Content-Range": "bytes 0-3/129" }),
        () => partial(0, 4, { "Content-Range": "bytes 1-4/128" }),
        () => partial(0, 4, {}, bytes.slice(0, 3)), () => partial(0, 4, {}, bytes.slice(0, 5)),
        () => new Response(null, { status: 416 })
    ];
    for (const response of bad) {
        let calls = 0;
        const store = new RemotePakStore(manifest, { retries: 0, fetch: async () =>
            (++calls === 1 ? response() : partial(0, 4)) });
        await assert.rejects(() => store.read(path, 0, 4));
        assert.deepEqual(await store.read(path, 0, 4), bytes.slice(0, 4));
        assert.equal(calls, 2);
    }
});

test("invalid paths, bounds and weak identities fail before network access", async () => {
    function invalidFile(changes) {
        return { version: 1, files: [{ ...manifest.files[0], ...changes }] };
    }
    for (const changes of [{ path: "../test.pak" }, { path: "/test.pak" }, { etag: 'W/"test"' }, { size: -1 }]) {
        assert.throws(() => new RemotePakStore(invalidFile(changes)));
    }
    let calls = 0;
    const store = new RemotePakStore(manifest, { fetch: async () => { ++calls; throw Error("unexpected GET"); } });
    for (const args of [[path, -1, 1], [path, 127, 2], [path, 1.5, 1], ["missing.pak", 0, 1]]) {
        await assert.rejects(async () => store.read(...args));
    }
    assert.deepEqual(await store.read(path, 128, 0), new Uint8Array());
    assert.equal(calls, 0);
});

test("transient failures are retried and only verified PAK bytes count", async () => {
    let calls = 0;
    const store = new RemotePakStore(manifest, { retries: 1, fetch: async (_, options) => {
        calls++;
        const [start, end] = rangeRequest(options);
        return calls === 1 ? new Response(null, { status: 503 }) : partial(start, end);
    } });
    assert.deepEqual(await store.read(path, 42, 6), bytes.slice(42, 48));
    assert.deepEqual(await store.read(path, 44, 2), bytes.slice(44, 46));
    assert.equal(calls, 2);
    assert.deepEqual(store.stats(), { networkRequests: 1, networkBytes: 6 });
});

const KiB = 1024;
const moviePath = 'IC/MV020.PAK';
const movieBytes = Uint8Array.from({ length: 640 * KiB }, (_, i) => (i + (i >>> 10)) & 255);
function movieFixture({ name = moviePath, onFetch, ...options } = {}) {
    const requests = [];
    const file = { path: name, url: 'https://example.test/object', size: movieBytes.length, etag };
    const store = new RemotePakStore({ version: 1, files: [file] }, {
        movieReadAhead: true, retries: 0, ...options,
        fetch: async (_, request) => {
            const [start, end] = rangeRequest(request);
            requests.push([start, end]);
            const failure = await onFetch?.(start, end);
            return failure || new Response(movieBytes.slice(start, end), { status: 206, headers: {
                ETag: etag, 'Content-Range': `bytes ${start}-${end - 1}/${file.size}`
            } });
        }
    });
    const read = async (offset, length) => {
        assert.deepEqual(await store.read(name, offset, length), movieBytes.slice(offset, offset + length));
    };
    return { read, requests, store };
}

test('movie probes and seeks are exact, sequential reads reuse a bounded window through EOF', async () => {
    const { read, requests } = movieFixture();
    await read(0, 16 * KiB);
    await read(16 * KiB, 16 * KiB);
    await read(32 * KiB, 16 * KiB);
    await read(400 * KiB, 16 * KiB); // seek
    await read(416 * KiB, 16 * KiB);
    await read(movieBytes.length - 9, 9);
    await read(movieBytes.length, 0);
    assert.deepEqual(requests, [[0, 16 * KiB], [16 * KiB, 272 * KiB],
        [400 * KiB, 416 * KiB], [416 * KiB, movieBytes.length]]);
});

test('a short movie delivers its first packets before fetching the remaining clip', async () => {
    const {read, requests} = movieFixture({maxRangeBytes: 8 * 1024 * KiB});
    await read(0, 16 * KiB);
    await read(16 * KiB, 16 * KiB);
    assert.deepEqual(requests, [[0, 16 * KiB], [16 * KiB, 272 * KiB]]);
});

test('movie read-ahead is opt-in and leaves archive reads and small probes exact', async () => {
    for (const fixture of [movieFixture({ movieReadAhead: false }), movieFixture({ name: 'IC/script.pak' }),
        movieFixture({ maxCacheBytes: 0 })]) {
        await fixture.read(0, 16 * KiB);
        await fixture.read(16 * KiB, 16 * KiB);
        assert.deepEqual(fixture.requests, [[0, 16 * KiB], [16 * KiB, 32 * KiB]]);
    }
    const { read, requests } = movieFixture();
    await read(0, 128);
    await read(128, 128);
    assert.deepEqual(requests, [[0, 128], [128, 256]]);
});

test('movie read-ahead stops at a pending range and joins overlapping reads', async () => {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const { read, requests } = movieFixture({ onFetch: start => start === 64 * KiB ? gate : undefined });
    const pending = read(64 * KiB, 16 * KiB);
    await read(0, 16 * KiB);
    const sequential = read(16 * KiB, 16 * KiB);
    const overlap = read(48 * KiB, 32 * KiB);
    release();
    await Promise.all([pending, sequential, overlap]);
    assert.deepEqual(requests, [[64 * KiB, 80 * KiB], [0, 16 * KiB], [16 * KiB, 64 * KiB]]);
});

test('an active movie starts fetching the next window before playback reaches it', async () => {
    let started, release;
    const requested = new Promise(resolve => { started = resolve; });
    const network = new Promise(resolve => { release = resolve; });
    const { read, requests, store } = movieFixture({ onFetch: start => {
        if (start === 272 * KiB) { started(); return network; }
    } });
    for (let at = 0; at < 128 * KiB; at += 16 * KiB) await read(at, 16 * KiB);
    await requested;
    assert.deepEqual(requests, [[0, 16 * KiB], [16 * KiB, 272 * KiB], [272 * KiB, movieBytes.length]]);
    await read(128 * KiB, 16 * KiB);
    release();
    await read(272 * KiB, 16 * KiB);
    assert.equal(requests.length, 3);
    store.stopMediaReadAhead();
});

test('KCAP header, member probe and trailing stdio refill share bounded ranges', async () => {
    const size = 400 * KiB;
    const data = Buffer.alloc(size);
    data.write('KCAP'); data.writeUInt32LE(2, 12);
    data.writeUInt32LE(100 * KiB, 16 + 36); data.writeUInt32LE(80 * KiB, 16 + 40);
    data.writeUInt32LE(180 * KiB, 60 + 36); data.writeUInt32LE(16 * KiB, 60 + 40);
    const file = { path:'IC/grp.pak', url:'https://example.test/grp.pak', size, etag };
    const calls = [];
    const store = new RemotePakStore({ version:1, files:[file] }, { archiveReadAhead:true, fetch: async (_, options) => {
        const [start, end] = rangeRequest(options);
        calls.push([start, end]);
        return new Response(data.subarray(start, end), { status:206,
            headers:{ ETag:etag, 'Content-Range':`bytes ${start}-${end - 1}/${size}` } });
    } });
    for (const [start, length] of [[0,15], [15,1024], [100 * KiB,7], [100 * KiB + 7, 1024],
                                  [100 * KiB + 1031, 80 * KiB - 1032], [180 * KiB - 1, 1024], [300 * KiB, 4]]) {
        assert.deepEqual(Buffer.from(await store.read(file.path,start,length)), data.subarray(start,start+length));
    }
    assert.deepEqual(calls, [[0,32 * KiB], [100 * KiB,180 * KiB + 1023], [300 * KiB,300 * KiB + 4]]);
});

test('a failed movie window retries only needed bytes and preserves ETag enforcement', async () => {
    const { read, requests, store } = movieFixture({ onFetch: (start, end) => {
        if (end - start > 16 * KiB) return new Response(null, { status: 416 });
        if (start === 32 * KiB) return new Response(movieBytes.slice(start, end), { status: 206,
            headers: { ETag: '"changed"', 'Content-Range': `bytes ${start}-${end - 1}/${movieBytes.length}` } });
    } });
    await read(0, 16 * KiB);
    await read(16 * KiB, 16 * KiB);
    await assert.rejects(() => read(32 * KiB, 16 * KiB), /ETag/);
    assert.deepEqual(requests, [[0, 16 * KiB], [16 * KiB, 272 * KiB],
        [16 * KiB, 32 * KiB], [32 * KiB, 48 * KiB]]);
    assert.deepEqual(store.stats(), { networkRequests: 2, networkBytes: 32 * KiB });
});

test('foreground takes ownership of a matching hint even when the scene is discarded', async () => {
    let finish;
    const calls = [];
    const store = new RemotePakStore(manifest, { fetch: async (_, options) => {
        const [start, end] = rangeRequest(options);
        calls.push([start, end, options.priority]);
        await new Promise(resolve => { finish = resolve; });
        assert.equal(options.signal.aborted, false);
        return partial(start, end);
    } });
    const scene = new AbortController();
    const hint = store.readAhead(path, 8, 64, scene.signal);
    const demand = store.read(path, 12, 4);
    scene.abort();
    finish();
    assert.deepEqual(await demand, bytes.slice(12, 16));
    await hint;
    assert.deepEqual(calls, [[8, 72, 'low']]);
    assert.equal(store.prefetchStats().joined, 1);
});

test('an unrelated foreground miss preempts speculation even on a single connection', async () => {
    const order = [];
    const store = new RemotePakStore(manifest, { maxConcurrentRequests: 1, fetch: async (_, options) => {
        const [start, end] = rangeRequest(options);
        if (options.priority === 'low') {
            return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
                order.push('cancelled');
                reject(options.signal.reason);
            }));
        }
        order.push('foreground');
        return partial(start, end);
    } });
    const hint = assert.rejects(store.readAhead(path, 8, 16), { name: 'AbortError' });
    assert.deepEqual(await store.read(path, 80, 4), bytes.slice(80, 84));
    await hint;
    assert.deepEqual(order, ['cancelled', 'foreground']);
});

test('a failed hinted range falls back to the exact demanded interval', async () => {
    let finish;
    const calls = [];
    const store = new RemotePakStore(manifest, { fetch: async (_, options) => {
        const [start, end] = rangeRequest(options);
        calls.push([start, end]);
        if (options.priority === 'low') {
            await new Promise(resolve => { finish = resolve; });
            return new Response(null, { status: 416 });
        }
        return partial(start, end);
    } });
    const rejected = assert.rejects(store.readAhead(path, 0, 64));
    const demand = store.read(path, 24, 4);
    finish();
    assert.deepEqual(await demand, bytes.slice(24, 28));
    await rejected;
    assert.deepEqual(calls, [[0, 64], [24, 28]]);
});

test('recently used character artwork survives speculative cache pressure within the same RAM budget', async () => {
    const picture = { ...manifest.files[0], path: 'IC/char.pak', url: 'https://example.test/picture' };
    const store = new RemotePakStore({ version: 1, files: [picture, ...manifest.files] }, {
        maxCacheBytes: 32, maxCacheEntries: 4, fetch: async (_, options) => partial(...rangeRequest(options))
    });
    await store.read(picture.path, 8, 12);
    for (let at = 0; at < 96; at += 16) await store.readAhead(path, at, 16);
    const count = store.stats().networkRequests;
    assert.deepEqual(await store.read(picture.path, 8, 12), bytes.slice(8, 20));
    assert.equal(store.stats().networkRequests, count);
    await store.read(path, 0, 16);
    assert.equal(store.stats().networkRequests, count + 1);
});

test('a tiny foreground probe does not wait for a stalled half-megabyte hint', async () => {
    const length = 512 * KiB;
    const calls = [];
    const file = { ...manifest.files[0], size: length };
    const store = new RemotePakStore({ version: 1, files: [file] }, { maxConcurrentRequests: 1,
        fetch: async (_, options) => {
            const [start, end] = rangeRequest(options);
            calls.push([start, end]);
            if (options.priority === 'low') {
                return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(options.signal.reason)));
            }
            return new Response(new Uint8Array(end - start), { status: 206, headers: {
                ETag: etag, 'Content-Range': `bytes ${start}-${end - 1}/${length}`
            } });
        }
    });
    const aborted = assert.rejects(store.readAhead(path, 0, length), { name:'AbortError' });
    assert.deepEqual(await store.read(path, 0, 4), new Uint8Array(4));
    await aborted;
    assert.deepEqual(calls, [[0, length], [0, 4]]);
});

test('a speculative network timeout remains distinguishable from foreground preemption', async () => {
    const store = new RemotePakStore(manifest, { timeoutMs: 10,
        fetch: async (_, {signal}) => new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(new DOMException('Aborted','AbortError')));
        })
    });
    await assert.rejects(store.readAhead(path, 0, 4), { name:'TimeoutError' });
});

test('a long movie grows past probe size despite repeated 1023-byte stdio overlaps', async () => {
    const size = 24 * 1024 * KiB;
    const file = { path: 'mv025.pak', url: 'https://example.test/movie', size, etag };
    const ranges = [];
    const store = new RemotePakStore({version:1, files:[file]}, {movieReadAhead:true, maxRangeBytes:8 * 1024 * KiB,
        fetch: async (_, options) => {
            const [start, end] = rangeRequest(options);
            ranges.push([start, end]);
            return new Response(new Uint8Array(end-start), {status:206, headers:{
                ETag:etag, 'Content-Range': 'bytes ' + start + '-' + (end-1) + '/' + size }});
        },
    });
    for (let at = 0; at < size; at += 32768) {
        await store.read(file.path, at, 32767);
        await store.read(file.path, at + 32767, Math.min(1024, size - at - 32767));
    }
    store.stopMediaReadAhead();
    assert.ok(ranges.length <= 10, 'full 24 MiB movie should need at most ten ranges: ' + ranges.length);
    assert.ok(ranges.every(([lo, hi]) => hi-lo <= 4 * 1024 * KiB));
    assert.equal(ranges.reduce((total,[lo,hi]) => total+hi-lo, 0), size);
});

test('a small header read joins a resolved resource hint while other assets can load', async () => {
    const size = 768 * KiB;
    const files = ['portrait.tga','sound.wav'].map(path => ({path, size, etag, url:'https://example.test/' + path}));
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const calls = [];
    const store = new RemotePakStore({version:1, files}, {fetch: async (url, options) => {
        const [start, end] = rangeRequest(options);
        calls.push([url, start, end]);
        if (options.priority) { started.resolve(); await release.promise; }
        options.signal.throwIfAborted();
        return new Response(new Uint8Array(end-start), {status:206, headers:{
            ETag:etag, 'Content-Range':'bytes ' + start + '-' + (end-1) + '/' + size }});
    }});
    const hint = store.readAhead(files[0].path, 0, size, undefined, true, true);
    await started.promise;
    await store.read(files[1].path, 20, 4);
    const demand = store.read(files[0].path, 0, 7);
    release.resolve();
    await Promise.all([demand, hint]);
    assert.deepEqual(calls.map(([,lo,hi]) => [lo,hi]), [[0,size], [20,24]]);
});

test('verified memory wins over a larger pending member that covers the same bytes', async () => {
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const calls = [];
    const store = new RemotePakStore(manifest, { fetch: async (_, options) => {
        const [start, end] = rangeRequest(options);
        calls.push([start, end]);
        if (options.priority === 'low') {
            started.resolve();
            await release.promise;
        }
        return partial(start, end);
    } });
    await store.read(path, 32, 8);
    const hint = store.readAhead(path, 0, 128, undefined, false, true);
    try {
        await started.promise;
        const demand = store.read(path, 34, 4);
        const winner = await Promise.race([demand, nextTurn()]);
        assert.deepEqual(winner, bytes.slice(34, 38));
        assert.deepEqual(calls, [[32, 40], [0, 32]]);
        assert.equal(store.prefetchStats().joined, 0);
    } finally {
        release.resolve();
        await hint;
    }
});

test('foreground can use verified OPFS bytes while the surrounding prefetch is still waiting', async () => {
    const lookup = Promise.withResolvers(), network = Promise.withResolvers();
    const calls = [];
    const store = new RemotePakStore(manifest, {
        persistentCache: {
            async findAll() { await lookup.promise; return [{ start: 32, bytes: bytes.slice(32, 40) }]; },
            async put() {}
        },
        fetch: async (_, options) => {
            const [start, end] = rangeRequest(options);
            calls.push([start, end]);
            await network.promise;
            return partial(start, end);
        }
    });
    const hint = store.readAhead(path, 0, 128, undefined, false, true);
    const demand = store.read(path, 34, 4);
    try {
        lookup.resolve();
        assert.deepEqual(await Promise.race([demand, nextTurn()]), bytes.slice(34, 38));
        assert.deepEqual(await store.read(path, 36, 2), bytes.slice(36, 38));
        assert.deepEqual(calls, [[0, 32]]);
    } finally {
        network.resolve();
        await hint;
    }
});

test('foreground revokes a stalled resolved member and only trusts the exact verified fallback', async () => {
    const size = 512 * KiB;
    const file = { ...manifest.files[0], size };
    const started = Promise.withResolvers();
    const requests = [], persisted = [];
    const store = new RemotePakStore({ version: 1, files: [file] }, {
        maxConcurrentRequests: 1,
        timeoutMs: 2000,
        persistentCache: {
            async findAll() { return []; },
            async put(_identity, start, data) { persisted.push([start, [...data]]); }
        },
        fetch: async (_, options) => {
            const [start, end] = rangeRequest(options);
            const hint = options.priority === 'low';
            requests.push([start, end, hint]);
            const body = hint ? new ReadableStream({ start(controller) {
                options.signal.addEventListener('abort', () => controller.error(options.signal.reason), { once: true });
                controller.enqueue(new Uint8Array(4).fill(255));
                started.resolve();
            } }) : bytes.slice(start, end);
            return new Response(body, { status: 206, headers: {
                ETag: etag, 'Content-Range': `bytes ${start}-${end - 1}/${size}`
            } });
        }
    });
    const hint = assert.rejects(store.readAhead(path, 0, size, undefined, true, true), { name: 'AbortError' });
    await started.promise;
    const [head, tail] = await Promise.all([store.read(path, 0, 4), store.read(path, 2, 2), hint]);
    assert.deepEqual(head, bytes.slice(0, 4));
    assert.deepEqual(tail, bytes.slice(2, 4));
    assert.deepEqual(requests, [[0, size, true], [0, 4, false]]);
    assert.deepEqual(persisted, [[0, [0, 1, 2, 3]]]);
    assert.deepEqual(store.stats(), { networkRequests: 1, networkBytes: 4 });
});

test('a foreground read can take over a stalled prefetch of the entire requested interval', { timeout: 3000 }, async () => {
    const calls = [];
    const store = new RemotePakStore(manifest, { maxConcurrentRequests: 1, fetch: async (_, options) => {
        const [start, end] = rangeRequest(options);
        calls.push([start, end, options.priority]);
        if (options.priority === 'low') return new Promise((_, reject) => {
            options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
        });
        return partial(start, end);
    } });
    const hint = assert.rejects(store.readAhead(path, 32, 8), { name: 'AbortError' });
    assert.deepEqual(await store.read(path, 32, 8), bytes.slice(32, 40));
    await hint;
    assert.deepEqual(calls, [[32, 40, 'low'], [32, 40, undefined]]);
});

test('three missing bytes around two large verified islands cost only three bytes', async () => {
    const size = 8 * 1024 * KiB;
    const file = { path:'grp/art.tga', size, etag, url:'https://example.test/art' };
    const data = new Uint8Array(size).fill(42);
    const middle = size / 2;
    const calls = [];
    const persistentCache = { async findAll() {
        return [[1,middle], [middle+1,size-1]].map(([start,end]) => ({start, bytes:data.subarray(start,end)}));
    }, async put() {} };
    const store = new RemotePakStore({version:1,files:[file]}, {archiveReadAhead:true, maxRangeBytes:size,
        persistentCache, fetch: async (_, options) => {
            const [start,end] = rangeRequest(options);
            calls.push([start,end]);
            return new Response(data.subarray(start,end), {status:206, headers:{
                ETag:etag, 'Content-Range':'bytes ' + start + '-' + (end-1) + '/' + size }});
        }});
    assert.deepEqual(await store.read(file.path,0,4),data.subarray(0,4));
    assert.deepEqual(calls,[[0,1],[middle,middle+1],[size-1,size]]);
    assert.equal(store.stats().networkBytes,3);
});

test('a slow range making progress does not restart on its original request deadline', async () => {
    const store = new RemotePakStore(manifest, { timeoutMs:100, fetch: async (_, { signal }) => {
        let at = 0, interval;
        const body = new ReadableStream({ start(controller) {
            signal.addEventListener('abort', () => { clearInterval(interval); controller.error(signal.reason); });
            interval = setInterval(() => {
                controller.enqueue(bytes.subarray(at,++at));
                if (at === 8) { clearInterval(interval); controller.close(); }
            }, 20);
        } });
        return partial(0,8,{},body);
    }});
    assert.deepEqual(await store.read(path,0,8), bytes.subarray(0,8));
    assert.equal(store.prefetchStats().fetchAttempts,1);
});

test('interleaved dual movie readers retain streaming read-ahead and readBuffered returns resident bytes without extra IO', async () => {
    const size = 16 * 1024 * KiB;
    const file = { path: 'mv025.pak', url: 'https://example.test/movie-dual', size, etag };
    const ranges = [];
    const store = new RemotePakStore({ version: 1, files: [file] }, {
        movieReadAhead: true,
        maxRangeBytes: 8 * 1024 * KiB,
        fetch: async (_, options) => {
            const [start, end] = rangeRequest(options);
            ranges.push([start, end]);
            const out = new Uint8Array(end - start);
            for (let i = 0; i < out.length; ++i) out[i] = (start + i) & 255;
            return new Response(out, {
                status: 206,
                headers: { ETag: etag, 'Content-Range': `bytes ${start}-${end - 1}/${size}` },
            });
        },
    });
    // Interleave video (starting at 0) and audio (starting at 64 KiB) cursors.
    for (let step = 0; step < 8; ++step) {
        await store.read(file.path, step * 32 * KiB, 32 * KiB);
        await store.read(file.path, 64 * KiB + step * 32 * KiB, 32 * KiB);
    }
    const maxSpan = Math.max(...ranges.map(([a, b]) => b - a));
    assert.ok(maxSpan >= 256 * KiB, `dual movie cursors should stay sequential and grow read-ahead (maxSpan=${maxSpan})`);
    const beforeRequests = store.stats().networkRequests;
    const buffered = await store.readBuffered(file.path, 0, 32 * KiB, 128 * KiB);
    assert.equal(buffered.length, 128 * KiB);
    assert.equal(store.stats().networkRequests, beforeRequests);
});
