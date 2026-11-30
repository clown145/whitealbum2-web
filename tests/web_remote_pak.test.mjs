import assert from "node:assert/strict";
import test from "node:test";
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
