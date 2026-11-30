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
