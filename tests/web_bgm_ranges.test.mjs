import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { RemotePakStore } from '../platform/web/remote-pak.mjs';

const KiB = 1024, block = 512 * KiB;
function fixture({ names = ['BGM_001_A.OGG', 'BGM_001_B.OGG', 'BGM_002.OGG'],
    sizes = [145 * KiB, 3 * block + 97, 800 * KiB], path = 'IC/BGM.PAK', mutate, intercept, ...options } = {}) {
    const table = 8 + names.length * 40;
    const buffer = Buffer.alloc(table + sizes.reduce((a, b) => a + b, 0));
    buffer.write('LAC\0'); buffer.writeUInt32LE(names.length, 4);
    const offsets = [];
    let at = table;
    names.forEach((name, i) => {
        const row = 8 + 40 * i;
        Buffer.from(name).forEach((b, n) => { buffer[row + n] = b ^ 255; });
        buffer.writeUInt32LE(sizes[i], row + 32);
        buffer.writeUInt32LE(at, row + 36);
        offsets.push(at); buffer.fill(15 + i, at, at + sizes[i]); at += sizes[i];
    });
    mutate?.(buffer, offsets);
    const file = { path, size: buffer.length, etag:'"sample"', url:'https://example.test/music' };
    const calls = [];
    const fetch = async (_, req) => {
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(req.headers.Range);
        const start = Number(from), end = Number(to) + 1;
        const record = { start, end, hint:req.priority === 'low', signal:req.signal };
        calls.push(record);
        const override = await intercept?.(record);
        return override ?? new Response(buffer.subarray(start, end), { status:206, headers:{
            ETag:file.etag, 'Content-Range':'bytes ' + start + '-' + to + '/' + buffer.length,
        } });
    };
    const store = new RemotePakStore({version:1, files:[file]}, { bgmReadAhead:true, retries:0, fetch, ...options });
    const read = async (start, length) => assert.deepEqual(Buffer.from(await store.read(path, start, length)), buffer.subarray(start, start + length));
    const directory = async () => { await read(0, 8); await read(8, table - 8); calls.length = 0; };
    return { read, directory, store, table, offsets, sizes, calls, buffer };
}

async function warmNextBlock(f) {
    await f.directory();
    const start = f.offsets[1];
    for (let offset = 0; offset < block / 4; offset += 4096) await f.read(start + offset, 4096);
    return start;
}

test('a selected short piece is covered on the first 4KiB read; adjacent members stay cold', async () => {
    for (const path of ['BGM.PAK', 'IC/bgm.pak']) {
        const f = fixture({path});
        // Concurrent and out-of-order directory fragments work without another HTTP read.
        await Promise.all([f.read(8, f.table - 8), f.read(4, 4), f.read(0, 4)]);
        assert.equal(f.calls.length, 3); f.calls.length = 0;
        await f.read(f.offsets[0], 4096);
        await f.read(f.offsets[0] + f.sizes[0] - 24, 24);
        assert.deepEqual(f.calls.map(r => [r.start,r.end]), [[f.offsets[0],f.offsets[1]]]);
        // A request crossing the boundary should fetch only the missing five bytes.
        await f.read(f.offsets[1] - 5,10);
        assert.deepEqual(f.calls.at(-1) && [f.calls.at(-1).start,f.calls.at(-1).end], [f.offsets[1],f.offsets[1]+5]);
    }
});

test('long track prefetch starts before consumption and shares a healthy download with demand', async (t) => {
    for (const seek of [false, true]) {
        await t.test(seek ? 'seek into the planned block' : 'read through the block boundary', async (subtest) => {
            let release;
            const f = fixture({ intercept: record => record.hint ? new Promise(resolve => { release = resolve; }) : undefined });
            subtest.after(() => {
                release?.();
                f.store.stopMediaReadAhead();
            });
            const start = await warmNextBlock(f);
            assert.ok(release);
            assert.deepEqual(f.calls.map(r=>[r.start,r.end,r.hint]), [[start,start+block,false],[start+block,start+2*block,true]]);
            if (!seek) {
                for (let offset = block / 4; offset < block; offset += 4096) await f.read(start + offset, 4096);
            }
            const demand = f.read(start + block + (seek ? 4096 : 0), 4096);
            release();
            await demand;
            assert.equal(f.calls[1].signal.aborted, false);
            assert.equal(f.store.prefetchStats().joined, 1);
            assert.equal(f.calls.length, 2);
        });
    }
});

test('a failed forward chunk falls back to an exact request; integrity is always checked', async () => {
    let attempts=0;
    const f = fixture({ retries:2, intercept:r => {
        if (++attempts > 2 && r.end-r.start > 4096) return new Response(null,{status:503});
    } });
    await f.directory(); const start=f.offsets[1];
    await f.read(start,4096); await f.read(start+4096,4096);
    assert.deepEqual(f.calls.map(r=>[r.start,r.end]), [[start,start+block],[start,start+4096],[start+4096,start+8192]]);
    const corrupt = fixture({intercept:r => r.start >= 128 ? new Response(null,{status:206,headers:{ETag:'"other"'}}) : undefined});
    await corrupt.directory(); await assert.rejects(corrupt.read(corrupt.offsets[0],4096),/ETag/);
});

test('a failed window retries once and leaves further attempts to foreground after exhaustion', { timeout: 3000 }, async (t) => {
    const secondAttempt = Promise.withResolvers();
    let attempts = 0;
    const f = fixture({ intercept: (record) => {
        if (!record.hint) return;
        if (++attempts === 2) secondAttempt.resolve();
        return new Response(null, { status: 503 });
    } });
    t.after(() => f.store.stopMediaReadAhead());
    const start = await warmNextBlock(f);
    for (let offset = block / 4; offset < block / 2; offset += 4096) await f.read(start + offset, 4096);
    assert.equal(attempts, 1);
    await secondAttempt.promise;
    await wait(700);
    assert.equal(attempts, 2);
    assert.equal(f.store.prefetchStats().failedAttempts, 2);
    await f.read(start + block, 4096);
    assert.equal(f.calls.at(-1).hint, false);
    assert.equal(f.calls.at(-1).start, start + block);
});

test('switching music cancels active and queued retries from the previous song', async (t) => {
    for (const queued of [false, true]) {
        const f = fixture({ intercept: (record) => {
            if (!record.hint) return;
            if (queued) return new Response(null, { status: 503 });
            return new Promise((_, reject) => record.signal.addEventListener('abort', () => reject(record.signal.reason), { once: true }));
        } });
        t.after(() => f.store.stopMediaReadAhead());
        await warmNextBlock(f);
        const first = f.calls.find((record) => record.hint);
        assert.ok(first);
        await wait(0);
        await f.read(f.offsets[2], 4096);
        if (!queued) assert.equal(first.signal.aborted, true);
        assert.equal(f.calls.at(-1).end, f.offsets[2] + f.sizes[2]);
        await wait(700);
        assert.equal(f.calls.filter((record) => record.hint).length, 1);
    }
});

test('an isolated seek stays precise; a small RAM cache never evicts active music to warm its next block', async () => {
    const f=fixture({maxCacheBytes:block,maxCacheEntries:1});
    await f.directory(); const start=f.offsets[1];
    await f.read(start+2*block,32);
    assert.equal(f.calls[0].end-f.calls[0].start,32);
    for(let at=0;at<block/2;at+=4096)await f.read(start+at,4096);
    assert.deepEqual(f.calls.map(r=>[r.start,r.end,r.hint]),[[start+2*block,start+2*block+32,false],[start,start+block,false]]);
});

test('invalid tables, non-OGG, compressed entries, unmapped banks and default settings preserve exact reads', async () => {
    const variations=[
        {bgmReadAhead:false}, {path:'SE.PAK'}, {path:'other/BGM.PAK'}, {maxCacheBytes:0}, {maxCacheEntries:0},
        {mutate:b=>b.write('KCAP')}, {mutate:b=>b.writeUInt32LE(1025,4)}, {mutate:b=>{b[8+31]=1;}},
        {mutate:(b,o)=>b.writeUInt32LE(o[0]+1,8+40+36)}, {mutate:b=>b.writeUInt32LE(0xffffffff,8+36)},
        {names:['BGM_001.WAV','BGM_001_A.OGG','not.ogg']},
    ];
    for(const options of variations) {
        const f=fixture(options); await f.directory(); await f.read(f.offsets[0],3);
        assert.deepEqual(f.calls.map(r=>r.end-r.start),[3]);
    }
    const f=fixture();await f.read(0,8); await f.read(f.offsets[0],3);
    assert.equal(f.calls.at(-1).end-f.calls.at(-1).start,3);
});

test('replay a local cold-start decoder trace against copied BGM banks', {
    skip: !process.env.WA2_BGM_TRACE || !process.env.WA2_BGM_ROOT,
}, async t => {
    const { readFile, open } = await import('node:fs/promises');
    const { join } = await import('node:path');
    const trace = JSON.parse(await readFile(process.env.WA2_BGM_TRACE, 'utf8')).trace
        .filter(e => /^\/local\/(?:IC\/)?BGM\.PAK$/i.test(e.path));
    const handles = new Map(), files = [];
    for (const name of new Set(trace.map(e => e.path.slice(7)))) {
        const handle = await open(join(process.env.WA2_BGM_ROOT, name), 'r');
        handles.set(name, handle);
        files.push({path:name, size:(await handle.stat()).size, url:'https://example.test/' + name, etag:'"local-copy"'});
        t.after(() => handle.close());
    }
    const calls = [];
    const slice = async (path, start, length) => {
        const bytes = Buffer.alloc(length);
        assert.equal((await handles.get(path).read(bytes,0,length,start)).bytesRead,length);
        return bytes;
    };
    const store = new RemotePakStore({version:1,files}, {bgmReadAhead:true, fetch:async (url, options) => {
        const path = new URL(url).pathname.slice(1), file = files.find(f => f.path === path);
        const [, lo, hi] = /^bytes=(\d+)-(\d+)$/.exec(options.headers.Range), start = Number(lo), end = Number(hi)+1;
        calls.push({path,start,end});
        return new Response(await slice(path,start,end-start), {status:206,headers:{ETag:file.etag,
            'Content-Range':'bytes '+lo+'-'+hi+'/'+file.size}});
    }});
    for (const entry of trace) {
        const [,begin] = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(entry.range);
        const path = entry.path.slice(7), offset = Number(begin);
        assert.deepEqual(Buffer.from(await store.read(path,offset,entry.bytes)), await slice(path,offset,entry.bytes));
    }
    store.stopMediaReadAhead();
    // Two normal directory reads per bank. Exactly one OGG from the title's
    // music is requested; the next _B member remains untouched.
    assert.equal(trace.length,99);
    assert.equal(calls.length,5);
    assert.deepEqual(calls.at(-1),{path:'BGM.PAK',start:84487140,end:85118530});
});
