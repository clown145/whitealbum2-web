// Opt-in local audit. No network, decoded game content or generated reports in the repository.
// node tests/web_asset_request_audit.mjs --assets build/web-local-paks --manifest build/web-upload/hf-manifest.json --report /tmp/wa2-audit.json
// Add --baseline /tmp/old/platform/web/remote-pak.mjs to replay identical reads with two versions.
// --expect-objects 84 checks manifest completeness. --full-movie mv210.pak also
// streams the entire named movie. Every nonempty directory row receives a
// metadata check. Sampled bodies produce byte-for-byte Range comparisons.
// Per-member request totals exclude the separately reported cold directory read.
import assert from 'node:assert/strict';
import {closeSync, fstatSync, openSync, readFileSync, readSync, writeFileSync} from 'node:fs';
import {extname, join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {parseArgs} from 'node:util';
import {createHash} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {normalizeManifest} from '../platform/web/remote-pak.mjs';

const {values: args} = parseArgs({options: {
    assets: {type: 'string'}, manifest: {type: 'string'}, report: {type: 'string'},
    'expect-objects': {type: 'string'}, 'full-movie': {type:'string'}, baseline: {type: 'string'}, candidate: {type: 'string', default: 'platform/web/remote-pak.mjs'}
}});
if (!args.assets || !args.manifest) throw new Error('Pass --assets <private copies> and --manifest <JSON>');
const KiB = 1024, MiB = 1024 * KiB;
const manifest = normalizeManifest(JSON.parse(readFileSync(args.manifest)), 'http://audit.invalid/assets/');
if (args['expect-objects']) assert.equal(manifest.files.length, Number(args['expect-objects']), 'manifest object count');
const catalogs = [], invalid = [];
const manifestHash = createHash('sha256').update(JSON.stringify(manifest)).digest('hex');

function bytes(fd, offset, length) {
    const value = Buffer.allocUnsafe(length);
    assert.equal(readSync(fd, value, 0, length, offset), length);
    return value;
}
function catalog(file) {
    const path = resolve(args.assets, file.path), fd = openSync(path, 'r');
    try {
        assert.equal(fstatSync(fd).size, file.size, 'manifest size');
        const head = bytes(fd, 0, Math.min(file.size, 16)), magic = head.subarray(0, 4).toString('latin1');
        const kcap = magic === 'KCAP', lac = magic === 'LAC\x00';
        if (!kcap && !lac) {
            const movie = head.toString('hex') === '3026b2758e66cf11a6d900aa0062ce6c';
            const kind = movie ? 'ASF' : 'loose', ext = extname(file.path).toLowerCase();
            if (ext === '.pak' && !movie) throw new Error('unrecognized PAK/ASF header');
            return {file, kind, directoryEnd: 0, regular: file.size ? 1 : 0, markers: 0,
                members: [{i: 0, offset: 0, size: file.size, name: file.path, packed: false, ext: movie ? '.asf' : ext}]};
        }
        const start = kcap ? 16 : 8, stride = kcap ? 44 : 40, n = head.readUInt32LE(start - 4);
        const directoryEnd = start + n * stride;
        assert.ok(n <= 1000000 && directoryEnd <= file.size, 'index bounds');
        const rows = bytes(fd, start, n * stride), members = [];
        let markers = 0;
        for (let i = 0; i < n; ++i) {
            const p = i * stride;
            const offset = rows.readUInt32LE(p + 36), size = rows.readUInt32LE(p + (kcap ? 40 : 32));
            const flag = kcap ? rows.readUInt32LE(p) : rows[p + 31];
            assert.ok(offset >= directoryEnd && offset + size <= file.size, 'member bounds at index ' + i);
            assert.ok((kcap && !size) || flag <= 1, 'unsupported flag at index ' + i);
            const packed = flag === 1 && size !== 0;
            assert.ok(!packed || size >= (kcap ? 8 : 4), 'compressed header bounds at index ' + i);
            if (!size) { ++markers; continue; }
            let name = '';
            const from = p + (kcap ? 4 : 0);
            for (let j = from; j < from + (kcap ? 24 : 31) && rows[j]; ++j)
                name += String.fromCharCode(rows[j] ^ (kcap ? 0 : 255));
            members.push({i, offset, size, name, packed, ext: extname(name).toLowerCase()});
        }
        return {file, kind: kcap ? 'KCAP' : 'LAC', directoryEnd, regular: members.length, markers, members};
    } finally { closeSync(fd); }
}

// Size and physical position can exercise distinct cache and read-ahead branches.
// In each nonempty format/compression/size stratum choose smallest, largest,
// and earliest/latest stored offsets. Equal selections are replayed only once.
function stratify(c) {
    const buckets = new Map();
    for (const m of c.members) {
        if (!m.size) continue;
        const cut = [KiB, 64*KiB, MiB, 4*MiB].find(limit => m.size <= limit) || Infinity;
        const key = JSON.stringify([m.ext, m.packed, String(cut)]);
        const bucket = buckets.get(key) ?? {count: 0, small: m, big: m, early: m, late: m};
        if (m.size < bucket.small.size) bucket.small = m;
        if (m.size > bucket.big.size) bucket.big = m;
        if (m.offset < bucket.early.offset) bucket.early = m;
        if (m.offset > bucket.late.offset) bucket.late = m;
        ++bucket.count;
        buckets.set(key, bucket);
    }
    const selected = new Map(), strata = [];
    for (const [key, b] of buckets) {
        const members = [...new Set([b.small, b.big, b.early, b.late])];
        for (const m of members) selected.set(m.i, m);
        strata.push({key, count: b.count, sampled: members.map(m => m.i)});
    }
    return {selected: [...selected.values()].sort((a,b) => a.offset - b.offset), strata};
}

function workload(c, m, mode) {
    const requests = [];
    const put = (at, n, allowRefill = false) => {
        const bound = allowRefill ? c.file.size - m.offset : m.size;
        if (at < bound && n > 0) requests.push([m.offset + at, Math.min(n, bound - at)]);
    };
    if (c.kind === 'ASF') {
        // FFmpeg's probe rereads the header, followed by more contiguous
        // reads, backward packet seeks and a trailer probe.
        for (const at of [0, 0, 0, 32768]) { put(at, 32767); put(at + 32767, 1024); }
        const limit = Math.min(m.size, mode === 'full' ? m.size : 2 * MiB);
        for (let p = 0; p < limit; p += 32768) { put(p, 32767); put(p + 32767, 1024); }
        put(Math.max(0, limit - 65536), 4096);
        put(Math.max(0, m.size - 32768), 32768);
    } else if (c.kind === 'LAC' || m.ext === '.ogg' || m.ext === '.wav') {
        // Original Ogg readers first ask for four bytes, then 4 KiB input
        // blocks (including a duplicate first block). WAV also probes headers.
        put(0, 4); put(0, m.ext === '.wav' ? 44 : 4096);
        const limit = Math.min(m.size, mode === 'sustained' ? 6 * MiB : MiB);
        for (let p = 0; p < limit; p += 4096) put(p, Math.min(4096, limit - p));
    } else {
        // AOT's FILE* reads a 7-byte prefix, then musl refills 1 KiB.
        // The original resource reader consumes the remaining packed bytes
        // in bulk. Bound the replay of very large objects to two windows.
        put(0, 7); put(7, 1024, true);
        const limit = Math.min(m.size, 2 * MiB);
        for (let p = 1031; p < limit; p += 64 * KiB) put(p, Math.min(64 * KiB, limit - p));
        put(limit, 1023, true);
        if (m.size > limit) put(m.size - 1024, 1024);
    }
    // Reopen the beginning of the member while the same local cache is hot.
    put(0, Math.min(64, m.size));
    return requests;
}
function unionBytes(requests) {
    const sorted = [...requests].sort((a, b) => a[0] - b[0]);
    let end = 0, size = 0;
    for (const [start, length] of sorted) {
        size += Math.max(0, start + length - Math.max(start, end));
        end = Math.max(end, start + length);
    }
    return size;
}
for (const file of manifest.files) {
    try {
        const c = catalog(file);
        Object.assign(c, stratify(c));
        catalogs.push(c);
    } catch (error) { invalid.push({path: file.path, error: error.message}); }
}
if (args['full-movie'] && !catalogs.some(c => c.kind === 'ASF' && c.file.path === args['full-movie']))
    throw new Error('Unknown ASF object requested by --full-movie');
const coverage = catalogs.map(c => ({path: c.file.path, kind: c.kind, size: c.file.size, directoryBytes: c.directoryEnd,
    regular: c.regular, markers: c.markers, sampled: c.selected.length, metadataOnly: c.regular - c.selected.length, strata: c.strata}));
async function run(moduleName, baseline) {
    const {RemotePakStore} = await import(pathToFileURL(resolve(moduleName)));
    const rows = [];
    for (const c of catalogs) {
        const fd = openSync(join(args.assets, c.file.path), 'r'), f = c.file;
        try {
            const cases = c.selected.map(m => ({m, mode:'prefix'}));
            if (c.kind === 'ASF' && c.file.path === args['full-movie']) cases.push({m:c.selected[0], mode:'full'});
            if (c.kind === 'LAC') {
                const longest = new Map();
                for (const m of c.selected) {
                    if (m.size > MiB && (!longest.has(m.ext) || longest.get(m.ext).size < m.size)) longest.set(m.ext, m);
                }
                for (const m of longest.values()) cases.push({m, mode:'sustained'});
            }
            for (const {m, mode} of cases) {
                const network = [];
                // A fresh cache per representative avoids order-dependent hits.
                // Archive-directory probes follow the shipped fd and FILE* reads.
                const store = new RemotePakStore({version: 1, files: [f]}, {
                    movieReadAhead: true, bgmReadAhead: true, archiveReadAhead: true, retries: 0,
                    ...(baseline ? {} : {audioReadAhead: true, maxRangeBytes: 8 * MiB}),
                    fetch: async (url, options) => {
                        assert.equal(url, f.url);
                        const range = new Headers(options.headers).get('range');
                        const match = /^bytes=(\d+)-(\d+)$/.exec(range);
                        assert.ok(match, 'full object request');
                        const lo = Number(match[1]), hi = Number(match[2]);
                        assert.ok(lo >= 0 && hi >= lo && hi < f.size, 'invalid Range ' + range);
                        network.push({size: hi-lo+1, hint: options.priority === 'low'});
                        return new Response(bytes(fd, lo, hi-lo+1), {status: 206, headers: {
                            ETag: f.etag, 'Content-Length': String(hi-lo+1), 'Content-Range': 'bytes '+lo+'-'+hi+'/'+f.size
                        }});
                    }
                });
                const check = async (at, n) => {
                    const result = await store.read(f.path, at, n);
                    assert.ok(Buffer.from(result).equals(bytes(fd, at, n)), 'incorrect bytes '+f.path+' offset '+at);
                };
                if (c.kind === 'KCAP') {
                    let at = 0;
                    for (const requested of [15, 1024, Math.max(0, c.directoryEnd - 1039), 1023]) {
                        const n = Math.min(f.size - at, requested);
                        if (n) await check(at, n);
                        at += n;
                    }
                } else if (c.kind === 'LAC') {
                    await check(0, 8);
                    for (let at = 8; at < c.directoryEnd; at += MiB) await check(at, Math.min(MiB, c.directoryEnd - at));
                }
                // A task turn allows immediate mock media reads to settle.
                await nextTurn();
                const directoryRequests = network.length;
                const directoryBytes = network.reduce((s, r) => s + r.size, 0);
                const requests = workload(c, m, mode);
                for (const [at, n] of requests) await check(at, n);
                await nextTurn();
                store.stopMediaReadAhead?.();
                await nextTurn();
                const body = network.slice(directoryRequests);
                rows.push({path: f.path, index: m.i, name: m.name, size: m.size, offset: m.offset, kind: c.kind,
                    ext: m.ext, mode, logicalReads: requests.length, uniqueReadBytes: unionBytes(requests), directoryRequests, directoryBytes,
                    requests: body.length, bytes: body.reduce((s, r) => s + r.size, 0), hints: body.filter(r => r.hint).length});
            }
        } finally { closeSync(fd); }
    }
    return rows;
}
const summarize = rows => ({
    samples: rows.length, reads: rows.reduce((n, row) => n + row.logicalReads, 0),
    requests: rows.reduce((n, row) => n + row.requests, 0), bytes: rows.reduce((n, row) => n + row.bytes, 0),
    worstRequests: [...rows].sort((a, b) => b.requests - a.requests).slice(0, 6),
    worstBytes: [...rows].sort((a, b) => b.bytes - a.bytes).slice(0, 6)
});
function breakdown(rows) {
    const groups = {};
    for (const r of rows) {
        const k = r.kind + '/' + r.mode;
        const g = groups[k] ??= {cases:0, logicalReads:0, uniqueReadBytes:0, requests:0, bytes:0, hints:0, maxRequests:0};
        ++g.cases;
        for (const key of ['logicalReads','uniqueReadBytes','requests','bytes','hints']) g[key] += r[key];
        g.maxRequests = Math.max(g.maxRequests, r.requests);
    }
    return groups;
}
// Budgets apply to the repeatable fast local Range origin with the shipping
// 8 MiB request cap. Count both foreground and speculative GETs. The fixed
// allowance covers header probes, a seek/trailer and the final 64-byte reopen.
// Long ASF reads use the production 4 MiB sequential windows. Allow audio
// to advance in 512 KiB increments to accommodate partially observed tracks.
function budget(row) {
    const bytes = row.uniqueReadBytes;
    if (row.kind === 'ASF') return 5 + Math.ceil(bytes / (4 * MiB));
    if (row.kind === 'LAC') return 4 + Math.ceil(bytes / (512 * KiB));
    if (row.kind === 'KCAP') return 4 + Math.ceil(bytes / (2 * MiB));
    return 2 + Math.ceil(bytes / (4 * MiB));
}
const output = {manifestHash, invalid, coverage,
    workload: {audioPrefix:MiB, sustainedAudioPrefix:6*MiB, moviePrefix:2*MiB, otherPrefix:2*MiB}};
if (!invalid.length) {
    if (args.baseline) {
        output.baseline = await run(args.baseline, true);
        output.baselineSummary = summarize(output.baseline);
        output.baselineByKind = breakdown(output.baseline);
    }
    output.candidate = await run(args.candidate, false);
    output.candidateSummary = summarize(output.candidate);
    output.candidateByKind = breakdown(output.candidate);
    output.overBudget = [];
    const directoryBytes = new Map(catalogs.map(c => [c.file.path, c.directoryEnd]));
    for (const row of output.candidate) {
        row.requestBudget = budget(row);
        row.directoryBudget = 3 + Math.ceil(directoryBytes.get(row.path) / MiB);
        if (row.requests > row.requestBudget || row.directoryRequests > row.directoryBudget)
            output.overBudget.push({path:row.path, index:row.index, name:row.name, mode:row.mode, requests:row.requests,
                max:row.requestBudget, directoryRequests:row.directoryRequests, directoryMax:row.directoryBudget});
    }
}
if (args.report) writeFileSync(args.report, JSON.stringify(output, null, 2));
console.log(JSON.stringify({objects: catalogs.length, invalid, overBudget:output.overBudget?.length, regular: coverage.reduce((n, c) => n + c.regular, 0),
    bodies: coverage.reduce((n, c) => n + c.sampled, 0), baseline: output.baselineSummary, candidate: output.candidateSummary}));
assert.equal(invalid.length, 0);
assert.equal(output.overBudget.length, 0, 'request budget exceeded: ' + JSON.stringify(output.overBudget.slice(0, 8)));
