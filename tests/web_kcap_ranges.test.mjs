import assert from 'node:assert/strict';
import test from 'node:test';
import { createResourceReadAhead } from '../platform/web/kcap-read-ahead.mjs';
import { RemotePakStore } from '../platform/web/remote-pak.mjs';

const KiB = 1024, MiB = KiB * KiB;
function table(entries) {
  const bytes = Buffer.alloc(16 + entries.length * 44);
  bytes.write('KCAP');
  bytes.writeUInt32LE(entries.length, 12);
  for (const [i, [start, length, flag = 0]] of entries.entries()) {
    const row = 16 + 44 * i;
    bytes.writeUInt32LE(flag, row);
    bytes.writeUInt32LE(start, row + 36);
    bytes.writeUInt32LE(length, row + 40);
  }
  return bytes;
}

test('fragmented, out-of-order and overlapping directory reads produce one validated KCAP index', () => {
  const count = 5000, end = 16 + count * 44, start = end + 4096;
  const entries = Array.from({ length:count }, (_, i) => [start + i * 16, 16, 1]);
  entries[0] = [end, 0, 999]; // shipped directory marker flags may be uninitialized
  const dir = table(entries), size = start + count * 16;
  const read = createResourceReadAhead('IC/Patch.PAK', size);
  assert.equal(read.window(0, 7, MiB), 16);
  read.observe(65536, dir.subarray(65536), size);
  read.observe(16, dir.subarray(16, 60000), size);
  read.observe(0, dir.subarray(0, 7), size);
  assert.equal(read.window(start, 7, MiB), 0);
  read.observe(7, dir.subarray(7, 16), size);
  assert.equal(read.window(50, 7, 65536), 65536);
  assert.equal(read.window(start + 16, 7, MiB), 0); // a hole still separates the fragments
  read.observe(59999, dir.subarray(59999, 65537), size);
  assert.equal(read.window(start + 16, 7, MiB), 16 + 1023);
  assert.equal(read.window(size - 16, 7, MiB), 16);
  assert.equal(read.window(start - 20, 7, MiB), 0);
  assert.equal(read.window(0, 15, MiB), end); // after a raw directory cache eviction
});

test('unsafe directories and other archive formats keep exact demand reads', () => {
  for (const [entries,size] of [
    [[[150,100], [160,5]], 512],
    [[[44,5]], 512],
    [[[150,6,1]], 512],
    [[[150,8,2]], 512],
    [[[510,5]], 512],
  ]) {
    const plan = createResourceReadAhead('en.pak', size);
    plan.observe(0, table(entries), size);
    assert.equal(plan.window(151,1,MiB), 0);
  }
  const directory = table([[90, 30]]);
  for (const [path, invalid] of [['unknown.pak','OggS'], ['patch.pak','huge count']]) {
    const plan = createResourceReadAhead(path, 1024);
    const copy = Buffer.from(directory);
    if (invalid === 'huge count') copy.writeUInt32LE(0xffffffff, 12);
    else copy.write(invalid, 0);
    plan.observe(0, copy, 1024);
    assert.equal(plan.window(90, 7, MiB), 0);
  }
  for (const path of ['VOICE.PAK','IC/SE.PAK','bgm.pak','IC/mv010.pak'])
    assert.equal(createResourceReadAhead(path, 1000), undefined);
});

test('short members, language banks, loose files and mid-image reads are bounded by actual extents', () => {
  for (const name of ['grp.pak', 'IC/char.pak', 'fon.pak', 'fnt.pak','ck-gal.pak','patch.pak',
    'ua.pak','en.pak','fon_en.pak','font_ua.pak','IC/script.pak','other.pak']) {
    const start = 320, size = 8 * MiB + start, plan = createResourceReadAhead(name, size);
    plan.observe(0, table([[start, 9], [start + 9, 6 * MiB]]), size);
    assert.equal(plan.window(start,7,8 * MiB), 9 + 1023);
    assert.equal(plan.window(start + 9 + 2 * MiB,1024,MiB), MiB);
    assert.equal(plan.window(start + 9,7,8 * MiB), 6 * MiB + 1023);
  }
  const tiny = createResourceReadAhead('grp.pak', 8000);
  assert.equal(tiny.window(0,7,8 * MiB), 16);
  for (const path of ['grp/title.tga', 'IC/grp/small.bmp','script/1002.txt','fon/glyph.tga']) {
    const loose = createResourceReadAhead(path, 1800000);
    assert.equal(loose.window(0,7,8 * MiB), 1800000);
    assert.equal(loose.window(1000,5,65536), 65536);
    assert.equal(loose.window(1799999,1,65536), 1);
  }
});

test('foreground store fetches one selected translated KCAP member or loose raster despite tiny WasmFS reads', async () => {
  const cap = 8 * MiB;
  for (const path of ['en.pak','IC/patch.pak','grp/translated.tga']) {
    const loose = path.endsWith('.tga'), start = loose ? 0 : 70000, length = 2 * MiB + 23;
    const size = loose ? length : start + length + 2 * MiB;
    const dir = table([[start,length], [start+length,MiB]]);
    const calls = [];
    const store = new RemotePakStore({version:1,files:[{path,url:'https://example.test/asset',size,etag:'"test"'}]},
      { archiveReadAhead:true, maxRangeBytes:cap, fetch: async (_, opts) => {
        const [,a,b] = /^bytes=(\d+)-(\d+)$/.exec(opts.headers.Range);
        const first = Number(a), end = Number(b) + 1;
        calls.push([first,end]);
        const bytes = new Uint8Array(end - first);
        if (!loose && first < dir.length) bytes.set(dir.subarray(first, end));
        return new Response(bytes, {status:206,headers:{ETag:'"test"','Content-Range':`bytes ${first}-${end-1}/${size}`}});
      } });
    if (!loose) {
      await store.read(path,0,7); await store.read(path,7,dir.length-7);
      calls.length = 0;
    }
    await store.read(path,start,7);
    await store.read(path,start+7,1024);
    // Cross all early-paging thresholds, including the trailing stdio refill.
    for (let position = 1031; position < length; position += 4096)
      await store.read(path, start+position, Math.min(4096, length-position));
    if (!loose) await store.read(path,start+length-1,1024);
    assert.deepEqual(calls, [[start, loose ? size : start+length+1023]]);
  }
});
