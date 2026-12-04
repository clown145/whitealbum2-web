import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createAudioReadAhead } from '../platform/web/bgm-read-ahead.mjs';
import { RemotePakStore } from '../platform/web/remote-pak.mjs';
import { OpfsRangeCache } from '../platform/web/opfs-cache.mjs';

const KiB = 1024, MiB = 1024 * KiB;
function archive(entries) {
    const table = Buffer.alloc(8 + entries.length * 40);
    table.write('LAC\0');
    table.writeUInt32LE(entries.length, 4);
    let next = table.length;
    const items = entries.map(([name, length, compressed], i) => {
        const at = 8 + i * 40, offset = next;
        Buffer.from(name).forEach((byte, n) => {
            table[at + n] = byte ^ 255;
        });
        table[at + 31] = compressed ? 1 : 0;
        table.writeUInt32LE(length, at + 32);
        table.writeUInt32LE(offset, at + 36);
        next += length;
        return { name, length, offset };
    });
    return { table, size: next, items };
}

function setup(path, data, intercept, options = {}) {
    const calls = [];
    const store = new RemotePakStore({
        version: 1,
        files: [{ path, size: data.size, url: 'https://example.test/unit', etag: '"test"' }],
    }, {
        audioReadAhead: true,
        maxRangeBytes: 8 * MiB,
        retries: 0,
        ...options,
        fetch: async (_, request) => {
            const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.Range), lo = Number(a), hi = Number(b) + 1;
            const call = { lo, hi, low: request.priority === 'low', signal: request.signal };
            calls.push(call);
            const reply = await intercept?.(call);
            if (reply) return reply;
            const bytes = Buffer.alloc(hi - lo, 42);
            if (lo < data.table.length) bytes.set(data.table.subarray(lo, Math.min(hi, data.table.length)));
            return new Response(bytes, {
                status: 206,
                headers: { ETag: '"test"', 'Content-Range': 'bytes ' + lo + '-' + b + '/' + data.size },
            });
        },
    });
    return {
        calls,
        store,
        read: (s, n) => store.read(path, s, n),
        async init() {
            await store.read(path, 0, 8);
            await store.read(path, 8, data.table.length - 8);
            calls.length = 0;
        },
    };
}

test('large LAC accepts a full valid, unsorted voice directory split into out-of-order fragments', () => {
    const count = 40000;
    const data = archive(Array.from({ length: count }, (_, i) => ['1002_' + i + '_00.OGG', 73 + i % 67, false]));
    // Swapping valid directory records must not affect physical interval lookup.
    const temp = Buffer.from(data.table.subarray(8, 48));
    data.table.copy(data.table, 8, 8 + 40 * (count - 1), 8 + 40 * count);
    temp.copy(data.table, 8 + 40 * (count - 1));
    const dir = createAudioReadAhead('IC/VOICE.PAK', data.size);
    dir.observe(MiB, data.table.subarray(MiB));
    dir.observe(8, data.table.subarray(8, MiB));
    assert.equal(dir.plan(data.items[33333].offset, 4, MiB), undefined);
    dir.observe(0, data.table.subarray(0, 8));
    for (const i of [0, 12222, 33333, 39999]) {
        const { offset, length } = data.items[i];
        assert.equal(dir.plan(offset, 4, MiB).end, offset + length);
        assert.equal(dir.plan(offset + length - 2, 4, MiB), undefined);
    }
});

test('voice and effects use stored OGG/WAV spans for both compression modes, with capped long effects', async () => {
    for (const dir of ['', 'IC/']) {
        const voice = archive([['1001_0001_99.OGG', 78000], ['odd-speaker.ogg', 700 * KiB], [
            '1001_0003_02.ogg',
            50000,
            true,
        ]]);
        const v = setup(dir + 'VOICE.PAK', voice);
        await v.init();
        for (const item of voice.items) await v.read(item.offset, 4);
        assert.deepEqual(v.calls.map((c) => c.hi - c.lo), [78000, 700 * KiB, 50000]);
        const fx = archive([
            ['SE_0001.wav', 3 * MiB + 7, true],
            ['SE_0002.ogg', MiB + 3],
            ['SE_0003.wav', 8 * MiB],
            ['notes.txt', 5291],
        ]);
        const s = setup(dir + 'SE.PAK', fx);
        await s.init();
        for (const item of fx.items) await s.read(item.offset, 4);
        assert.deepEqual(s.calls.map((c) => c.hi - c.lo), [3 * MiB + 7, MiB + 3, 2 * MiB, 4]);
    }
});

test('explicit loose OGG/WAV use the whole file as their only member and large clips stream', async () => {
    for (
        const [name, size, expected] of [
            ['voice/line.ogg', 56000, 56000],
            ['IC/se/SE_9212.wav', 2 * MiB, 2 * MiB],
            ['se/SE_9900.wav', 12 * MiB, 2 * MiB],
            ['fonts/other.dat', 56000, 4],
        ]
    ) {
        const file = setup(name, { size, table: Buffer.alloc(0) });
        await file.read(0, 4);
        assert.deepEqual(file.calls.map((c) => c.hi - c.lo), [expected]);
    }
});

test('a fragmented directory read fetches bounded contiguous table windows and never the next member', async () => {
    const data = archive(Array.from({ length: 30000 }, (_, i) => ['1001_' + i + '.ogg', 150]));
    const file = setup('VOICE.PAK', data, undefined, { maxRangeBytes: MiB });
    for (let offset = 0; offset < data.table.length; offset += 40) {
        const n = Math.min(40, data.table.length - offset);
        const bytes = await file.read(offset, n);
        assert.deepEqual(Buffer.from(bytes), data.table.subarray(offset, offset + n));
    }
    assert.deepEqual(file.calls.map((c) => [c.lo, c.hi]), [
        [0, 40],
        [40, 40 + MiB],
        [40 + MiB, data.table.length],
    ]);

    // Read and evict the directory, then reopen it with tiny stdio reads.
    const small = archive([['SE_0001.wav', 5000], ['SE_0002.wav', 5000]]);
    const reopened = setup('SE.PAK', small, undefined, { maxCacheEntries: 1 });
    await reopened.init();
    await reopened.read(small.items[0].offset, 4);
    reopened.calls.length = 0;
    await reopened.read(8, 4);
    await reopened.read(12, 4);
    assert.deepEqual(reopened.calls.map((c) => [c.lo, c.hi]), [[8, small.table.length]]);

    for (const [flags, size] of [[2, 70], [1, 3]]) {
        const broken = archive([['SE_0001.wav', size], ['SE_0002.wav', 50]]);
        broken.table[8 + 31] = flags;
        const dir = createAudioReadAhead('SE.PAK', broken.size);
        dir.observe(0, broken.table);
        assert.equal(dir.plan(broken.items[1].offset, 4, MiB), undefined);
        assert.equal(dir.directoryWindow(8, 4, MiB), 0);
    }
});

test('a sustained intro warms only the paired loop, across intervening members; a tail probe alone does not', async (t) => {
    const data = archive([['BGM_031_A.OGG', 256 * KiB], ['BGM_002.OGG', 3 * MiB], ['BGM_031_B.OGG', 2 * MiB]]);
    const [a, middle, b] = data.items;
    let unblock, canceled = false;
    const f = setup('BGM.PAK', data, (call) =>
        call.low
            ? new Promise((resolve, reject) => {
                unblock = resolve;
                call.signal.addEventListener('abort', () => {
                    canceled = true;
                    reject(call.signal.reason);
                });
            })
            : undefined);
    t.after(() => {
        unblock?.();
        f.store.stopMediaReadAhead();
    });
    await f.init();
    await f.read(a.offset + a.length - 16, 16);
    assert.equal(f.calls.some((c) => c.low), false);
    for (let pos = 0; pos < a.length; pos += 4096) await f.read(a.offset + pos, 4096);
    assert.deepEqual(f.calls.filter((c) => c.low).map((c) => [c.lo, c.hi]), [[b.offset, b.offset + 512 * KiB]]);
    assert.equal(canceled, false);
    assert.equal(f.calls.some((c) => c.lo >= middle.offset && c.lo < b.offset), false);
    // Release the healthy transfer once the demand has joined it.
    const pending = f.read(b.offset, 4);
    unblock();
    assert.deepEqual(await pending, new Uint8Array(4).fill(42));
    assert.equal(canceled, false);
    assert.equal(f.calls.filter((c) => c.lo === b.offset).length, 1);
});

function pairedMusic(intercept, options) {
    const data = archive([['BGM_031_A.OGG', 256 * KiB], ['BGM_031_B.OGG', 2 * MiB]]);
    const [intro, loop] = data.items;
    const f = setup('BGM.PAK', data, (call) => call.lo === loop.offset && call.low ? intercept(call) : undefined, options);
    return {
        ...f,
        loop,
        async warmLoop() {
            await f.init();
            for (let offset = 0; offset < intro.length && !f.calls.some((call) => call.low); offset += 4096) {
                await f.read(intro.offset + offset, 4096);
            }
            assert.equal(f.calls.filter((call) => call.low).length, 1);
        },
    };
}

test('the paired loop retries a transient failure without another decoder read', { timeout: 2500 }, async (t) => {
    let attempts = 0;
    const f = pairedMusic(() => ++attempts === 1 ? new Response(null, { status: 503 }) : undefined);
    t.after(() => f.store.stopMediaReadAhead());
    await f.warmLoop();

    // The decoder has sent its last intro read. Let the scheduler finish the loop block on its own.
    const deadline = performance.now() + 1800;
    while (!f.store.prefetchStats().networkRequests && performance.now() < deadline) await wait(10);
    assert.equal(f.store.prefetchStats().networkRequests, 1);
    assert.equal(f.store.prefetchStats().failedAttempts, 1);
    const loopCalls = [[f.loop.offset, f.loop.offset + 512 * KiB, true], [f.loop.offset, f.loop.offset + 512 * KiB, true]];
    const calls = () => f.calls.filter((call) => call.lo === f.loop.offset).map((call) => [call.lo, call.hi, call.low]);
    assert.deepEqual(calls(), loopCalls);
    assert.deepEqual(await f.read(f.loop.offset, 4), new Uint8Array(4).fill(42));
    assert.deepEqual(calls(), loopCalls);
});

test('a stalled loop warmup gives way to the exact foreground read', { timeout: 2500 }, async (t) => {
    const f = pairedMusic((call) => new Promise((_, reject) => {
        call.signal.addEventListener('abort', () => reject(call.signal.reason), { once: true });
    }), { timeoutMs: 1400 });
    t.after(() => f.store.stopMediaReadAhead());
    await f.warmLoop();

    const warmup = f.calls.find((call) => call.low);
    assert.deepEqual(await f.read(f.loop.offset, 4), new Uint8Array(4).fill(42));
    assert.equal(warmup.signal.aborted, true);
    assert.equal(f.store.prefetchStats().failedAttempts, 0);
    await wait(700);
    const loopCalls = f.calls.filter((call) => call.lo === f.loop.offset);
    assert.deepEqual(loopCalls.map((call) => [call.hi - call.lo, call.low]), [[512 * KiB, true], [4, false]]);
});

test('invalid overlap, duplicate loop identity and incompatible formats never schedule unrelated audio', () => {
    const data = archive([['BGM_099_A.ogg', 128 * KiB], ['BGM_099_B.ogg', 2000], ['BGM_099_B.ogg', 2000]]);
    const inspect = () => {
        const d = createAudioReadAhead('BGM.PAK', data.size);
        d.observe(0, data.table);
        return d;
    };
    let d = inspect();
    const first = data.items[0];
    for (let off = 0; off < first.length; off += 4096) {
        assert.equal(d.plan(first.offset + off, 4096, MiB)?.next, undefined);
    }
    data.table.writeUInt32LE(first.offset + 8, 8 + 40 + 36);
    d = inspect();
    assert.equal(d.plan(first.offset, 4, MiB), undefined);
    assert.equal(createAudioReadAhead('IC/mv010.pak', 102400), undefined);
});

// Exercise the shipping OPFS hash/index/selection code with in-memory File
// and Writable handles. The persistent records survive fresh store instances.
function storage() {
    const records = new Map();
    const directory = {
        keys: () => records.keys(),
        async removeEntry(name) {
            records.delete(name);
        },
        async getFileHandle(name, options = {}) {
            if (!records.has(name)) {
                assert.ok(options.create);
                records.set(name, new Blob());
            }
            return {
                getFile: async () => records.get(name),
                async createWritable() {
                    const chunks = [];
                    return {
                        write: async (bytes) => {
                            chunks.push(bytes.slice());
                        },
                        close: async () => {
                            records.set(name, new Blob(chunks));
                        },
                        abort: async () => {},
                    };
                },
            };
        },
    };
    let queue = Promise.resolve();
    return new OpfsRangeCache({
        storage: { getDirectory: async () => ({ getDirectoryHandle: async () => directory }) },
        locks: {
            request(_name, options, action) {
                const work = queue.then(() => {
                    options.signal?.throwIfAborted();
                    return action();
                });
                queue = work.catch(() => {});
                return work;
            },
        },
    });
}

test(
    'real copied banks serve ordinary dialogue, WAV/OGG effects and music cold, warm or with old fragmented OPFS entries',
    {
        skip: !process.env.WA2_AUDIO_ROOT,
    },
    async (t) => {
        const { open } = await import('node:fs/promises'), { join } = await import('node:path');
        const chosen = [
            ['BGM.PAK', 'BGM_006_B.OGG', 4096],
            ['IC/BGM.PAK', 'BGM_017_B.OGG', 4096],
            ['VOICE.PAK', '9500_0004_05.OGG', 4096],
            ['IC/VOICE.PAK', '1002_0000_10.OGG', 4096],
            ['SE.PAK', 'SE_0055.WAV', 1024],
            ['IC/SE.PAK', 'SE_9702.OGG', 1024],
        ];
        for (const [path, name, chunk] of chosen) {
            const fd = await open(join(process.env.WA2_AUDIO_ROOT, path), 'r');
            t.after(() => fd.close());
            const size = (await fd.stat()).size, url = 'https://test.invalid/' + path, etag = '"local-sample"';
            const slice = async (start, n) => {
                const b = Buffer.alloc(n);
                assert.equal((await fd.read(b, 0, n, start)).bytesRead, n);
                return b;
            };
            const header = await slice(0, 8), table = await slice(8, 40 * header.readUInt32LE(4));
            let offset, length;
            for (let at = 0; at < table.length; at += 40) {
                let found = '';
                for (let i = 0; i < 31 && table[at + i]; i++) found += String.fromCharCode(table[at + i] ^ 255);
                if (found.toUpperCase() === name) {
                    offset = table.readUInt32LE(at + 36);
                    length = table.readUInt32LE(at + 32);
                    break;
                }
            }
            assert.ok(offset >= table.length + 8 && length > 0);
            const member = await slice(offset, length);
            const run = async (cache) => {
                const calls = [];
                const store = new RemotePakStore({ version: 1, files: [{ path, url, etag, size }] }, {
                    audioReadAhead: true,
                    maxRangeBytes: 8 * MiB,
                    persistentCache: cache,
                    fetch: async (_u, o) => {
                        const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(o.headers.Range),
                            lo = Number(a),
                            hi = Number(b) + 1;
                        calls.push([lo, hi]);
                        return new Response(await slice(lo, hi - lo), {
                            status: 206,
                            headers: { ETag: etag, 'Content-Range': 'bytes ' + a + '-' + b + '/' + size },
                        });
                    },
                });
                await store.read(path, 0, 8);
                for (let pos = 0; pos < table.length; pos += MiB) {
                    await store.read(
                        path,
                        8 + pos,
                        Math.min(MiB, table.length - pos),
                    );
                }
                calls.length = 0;
                for (let pos = 0; pos < length; pos += chunk) {
                    const n = Math.min(chunk, length - pos),
                        result = Buffer.from(await store.read(path, offset + pos, n));
                    assert.deepEqual(result, member.subarray(pos, pos + n));
                }
                store.stopMediaReadAhead();
                return calls;
            };
            const cache = storage(), cold = await run(cache);
            assert.deepEqual(cold, [[offset, offset + length]]);
            assert.deepEqual(await run(cache), []);
            const partial = storage(), key = JSON.stringify([url, etag, size]);
            for (let pos = 0; pos < 8192; pos += 1024) {
                await partial.put(
                    key,
                    offset + pos,
                    member.subarray(pos, pos + 1024),
                );
            }
            await partial.put(key, offset + 12288, member.subarray(12288, 13312));
            const holes = await run(partial);
            assert.equal(holes.length, 2);
            assert.deepEqual(holes, [[offset + 8192, offset + 12288], [offset + 13312, offset + length]]);
            t.diagnostic(
                path + ' ' + name + ' ' + length + ' bytes, original ' + Math.ceil(length / chunk) +
                    ' decoder reads; cold 1, warm 0, old shards ' + holes.length,
            );
        }
    },
);

test('all entries in the six real audio directories map to their exact stored extent', {
    skip: !process.env.WA2_AUDIO_ROOT,
}, async (t) => {
    const { open } = await import('node:fs/promises');
    const { join } = await import('node:path');
    for (const group of ['BGM', 'VOICE', 'SE']) {
        for (const prefix of ['', 'IC/']) {
            const path = prefix + group + '.PAK';
            const handle = await open(join(process.env.WA2_AUDIO_ROOT, path), 'r');
            try {
                const fileSize = (await handle.stat()).size;
                const read = async (at, length) => {
                    const bytes = Buffer.alloc(length);
                    assert.equal((await handle.read(bytes, 0, length, at)).bytesRead, length);
                    return bytes;
                };
                const header = await read(0, 8), count = header.readUInt32LE(4);
                const table = await read(8, 40 * count), dir = createAudioReadAhead(path, fileSize);
                dir.observe(0, header);
                dir.observe(8, table);
                let packed = 0, short = 0, largest = 0;
                for (let at = 0; at < table.length; at += 40) {
                    const pos = table.readUInt32LE(at + 36), size = table.readUInt32LE(at + 32);
                    const track = dir.member(pos, size);
                    assert.ok(track, path + ' row ' + at / 40);
                    assert.equal(track.start, pos);
                    assert.equal(track.end, pos + size);
                    assert.equal(dir.member(pos + size - 1, 2), undefined);
                    const plan = dir.plan(pos, 4, 4 * MiB);
                    assert.ok(plan.end <= pos + size);
                    if (plan.end === pos + size) short++;
                    largest = Math.max(largest, size);
                    if (table[at + 31]) packed++;
                }
                t.diagnostic(
                    path + ': ' + count + ' ranges, ' + short + ' fetched whole at member start, max ' + largest +
                        'B; LZSS flag on ' + packed + ' rows',
                );
            } finally {
                await handle.close();
            }
        }
    }
});

test('captured title music decoder reads start the actual B member before the intro ends', {
    skip: !process.env.WA2_BGM_LOOP_TRACE || !process.env.WA2_AUDIO_ROOT,
}, async (t) => {
    const { open, readFile } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const trace = JSON.parse(await readFile(process.env.WA2_BGM_LOOP_TRACE)).reads
        .filter((r) => r.kind === 'demand' && r.path === 'BGM.PAK');
    const fd = await open(join(process.env.WA2_AUDIO_ROOT, 'BGM.PAK'), 'r');
    t.after(() => fd.close());
    const slice = async (start, n) => {
        const bytes = Buffer.alloc(n);
        assert.equal((await fd.read(bytes, 0, n, start)).bytesRead, n);
        return bytes;
    };
    const header = await slice(0, 8), table = await slice(8, 40 * header.readUInt32LE(4));
    const pair = {};
    for (let at = 0; at < table.length; at += 40) {
        const end = table.indexOf(0, at);
        const name = String.fromCharCode(...table.subarray(at, Math.min(end, at + 31)).map((byte) => byte ^ 255));
        const segment = /^BGM_031_([AB])\.OGG$/i.exec(name);
        if (segment) {
            pair[segment[1].toUpperCase()] = {
                start: table.readUInt32LE(at + 36),
                size: table.readUInt32LE(at + 32),
            };
        }
    }
    assert.ok(pair.A && pair.B);
    const size = (await fd.stat()).size;
    let index = 0;
    const calls = [];
    const store = new RemotePakStore({
        version: 1,
        files: [{ path: 'BGM.PAK', size, etag: '"title"', url: 'https://test.invalid/title' }],
    }, {
        audioReadAhead: true,
        maxRangeBytes: 8 * MiB,
        fetch: async (_, request) => {
            const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(request.headers.Range);
            const start = Number(a), end = Number(b) + 1;
            calls.push({ start, end, index, low: request.priority === 'low' });
            return new Response(await slice(start, end - start), {
                status: 206,
                headers: {
                    ETag: '"title"',
                    'Content-Range': 'bytes ' + a + '-' + b + '/' + size,
                },
            });
        },
    });
    for (index = 0; index < trace.length; index++) {
        const { start, end } = trace[index];
        const actual = await store.read('BGM.PAK', start, end - start);
        assert.deepEqual(Buffer.from(actual), await slice(start, end - start));
    }
    store.stopMediaReadAhead();
    const firstDemand = trace.findIndex((r) => r.start >= pair.B.start && r.start < pair.B.start + pair.B.size);
    const loopCalls = calls.filter((r) => r.start >= pair.B.start && r.start < pair.B.start + pair.B.size);
    const firstBlock = loopCalls.filter((r) => r.start === pair.B.start);
    assert.equal(firstBlock.length, 1);
    assert.ok(firstBlock[0].low && firstBlock[0].index < firstDemand);
    assert.equal(firstBlock[0].end, pair.B.start + (pair.B.size <= MiB ? pair.B.size : 512 * KiB));
    t.diagnostic(
        trace.length + ' recorded reads; loop fetch started ' + (firstDemand - firstBlock[0].index) +
            ' reads before B, ' + (firstBlock[0].end - firstBlock[0].start) + ' bytes in first fetch',
    );
});

test('long effect refills recognize forward progress after a 1023-byte stdio overlap', () => {
    const data = archive([['SE_9000.wav', 12 * MiB]]);
    const directory = createAudioReadAhead('SE.PAK', data.size);
    directory.observe(0, data.table);
    const start = data.items[0].offset;
    const length = 8192;
    const offers = [];
    let end = 0;
    for (let offset = 0; offset < 3 * MiB; offset += length - 1023) {
        const plan = directory.plan(start + offset, length, 4 * MiB);
        assert.ok(plan.end > start + offset);
        if (plan.next) offers.push([plan.end, plan.next]);
        end = offset + length;
    }
    assert.deepEqual(offers, [[start + 2 * MiB, start + 4 * MiB], [start + 4 * MiB, start + 6 * MiB]]);
    assert.equal(directory.plan(start + end - 2048, 8192, 4 * MiB).end, undefined);
});
