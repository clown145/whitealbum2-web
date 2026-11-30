// Opt-in audio component check. Supply private BGM.PAK and a local static module server.
// node tests/web_bgm_timeline.mjs --assets build/web-local-paks --self-test
// Compile the finite component with c++ -std=c++20 -O1 tests/web_bgm_mixer_fixture.cpp
// engine/pcm_audio.cpp engine/pcm_stream.cpp -o /tmp/wa2-bgm-fixture (on one line).
// Use --component /tmp/wa2-bgm-fixture and --protect to exercise the browser
// device after blocking uploads at 8 seconds. --stall 0 supplies the uninterrupted control.
import assert from 'node:assert/strict';
import {closeSync, openSync, readSync, writeFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';
import {parseArgs} from 'node:util';
import {Spectrum, align} from './web_audio_fingerprint.mjs';

const {values: args} = parseArgs({options: {
    assets: {type: 'string'}, site: {type: 'string', default: 'http://127.0.0.1:8081/'},
    stall: {type: 'string', default: '6000'},
    report: {type: 'string'}, protect: {type: 'boolean'}, component: {type: 'string'}, 'self-test': {type: 'boolean'}
}});
if (!args.assets) throw new Error('Pass --assets <directory with the local BGM.PAK>');
const wanted = ['BGM_031_A.OGG', 'BGM_031_B.OGG'];
function readAt(fd, offset, length) {
    const bytes = Buffer.alloc(length);
    assert.equal(readSync(fd, bytes, 0, length, offset), length);
    return bytes;
}
function bgmMembers() {
    const fd = openSync(resolve(args.assets, 'BGM.PAK'), 'r');
    try {
        const h = readAt(fd, 0, 8);
        assert.equal(h.subarray(0, 3).toString(), 'LAC');
        const n = h.readUInt32LE(4);
        assert.ok(n > 0 && n <= 100000);
        const directory = readAt(fd, 8, n * 40), members = [];
        for (let i = 0; i < n; ++i) {
            const e = directory.subarray(i * 40, i * 40 + 40);
            let str = '';
            for (let j = 0; j < 31 && e[j]; ++j) str += String.fromCharCode(e[j] ^ 255);
            if (!wanted.includes(str.toUpperCase())) continue;
            assert.equal(e[31], 0);
            members.push({name: str, start: e.readUInt32LE(36), size: e.readUInt32LE(32)});
        }
        assert.equal(members.length, 2);
        return members;
    } finally { closeSync(fd); }
}
const members = bgmMembers().sort((a, b) => a.name.localeCompare(b.name));
function decodeMember(fd, m, rate, stereo16 = false) {
    const run = spawnSync('ffmpeg', ['-v','error','-threads','1','-i','pipe:0','-ac',stereo16 ? '2':'1',
        '-ar',String(rate),'-f',stereo16 ? 's16le':'f32le','pipe:1'], {
        input: readAt(fd, m.start, m.size), maxBuffer: 64 * 1024 * 1024
    });
    if (run.status !== 0) throw new Error(run.error?.message || run.stderr.toString());
    return run.stdout;
}
function reference(rate) {
    const refs = {}, fd = openSync(resolve(args.assets, 'BGM.PAK'), 'r');
    try {
        for (const m of members) {
            const decoded = decodeMember(fd, m, rate);
            const s = new Spectrum(rate), output = [];
            const pcm = new Float32Array(decoded.buffer, decoded.byteOffset, decoded.length / 4);
            for (let off = 0; off + s.n <= pcm.length; off += s.n) {
                s.samples.set(pcm.subarray(off, off + s.n));
                output.push(s.fingerprint());
            }
            refs[m.name] = output;
        }
    } finally { closeSync(fd); }
    return refs;
}
if (args['self-test']) {
    const rate = 44100, refs = reference(rate), a = refs[members[0].name];
    const simulated = [...a.slice(0, 180), ...a.slice(25, 110)];
    const points = align(simulated, refs, rate);
    const nearest = seconds => points.reduce((p, q) => Math.abs(p.time - seconds) < Math.abs(q.time - seconds) ? p : q);
    const before = nearest(7.6), after = nearest(9);
    assert.ok(Math.abs(before.time - before.at) < .16 && Math.abs(after.time - after.at - 155*2048/rate) < .16);
    console.log(JSON.stringify({injectedRollbackSeconds: 155*2048/rate, before, after}));
    process.exit(0);
}

function registerFingerprint() {
    class OutputFingerprint extends AudioWorkletProcessor {
        constructor() {
            super();
            this.s = new Spectrum(sampleRate);
            this.used = 0;
            this.start = currentFrame;
            this.rows = [];
            this.port.onmessage = () => this.port.postMessage({rate: sampleRate, first: this.start, rows: this.rows});
        }
        process(inputs, outputs) {
            const input = inputs[0], n = outputs[0][0].length;
            for (let j = 0; j < n; ++j) {
                let total = 0;
                for (const channel of input) total += channel[j];
                this.s.samples[this.used++] = total / (input.length || 1);
                if (this.used === this.s.n) {
                    const value = this.s.fingerprint();
                    this.rows.push(value ? Array.from(value) : null);
                    this.used = 0;
                }
            }
            return true; // The extra worklet's output remains silent.
        }
    }
    registerProcessor('wa2-diagnostic-fingerprint', OutputFingerprint);
}
if (!args.component) throw new Error('Pass --component <compiled web_bgm_mixer_fixture>');
const site = new URL(args.site);
if (!['localhost','127.0.0.1','[::1]'].includes(site.hostname)) throw new Error('Use a local game host');
const stallMs = Number(args.stall);
assert.ok(stallMs === 0 || stallMs === 6000, 'Use --stall 0 or --stall 6000');
const {chromium} = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    args: ['--mute-audio','--autoplay-policy=no-user-gesture-required']
});
try {
    const context = await browser.newContext(), page = await context.newPage();
    // The module document has isolation headers and never starts the game.
    await page.goto(new URL('/audio-device.mjs', site).href);
    const rate = 44100, sourceRate = 48000, half = sourceRate, hold = stallMs / 1000;
    const fd = openSync(resolve(args.assets, 'BGM.PAK'), 'r');
    let rendered;
    try {
        const result = spawnSync(args.component, [String(rate), String(half), String(hold), ...(args.protect ? ['guard'] : [])], {
            input: decodeMember(fd, members[0], sourceRate, true).subarray(0, 4*(sourceRate*(14+hold)+2*half)),
            maxBuffer: 64*1024*1024
        });
        if (result.status !== 0) throw new Error('Mixer fixture failed ' + (result.error?.message || result.status));
        rendered = result.stdout;
    } finally { closeSync(fd); }
    await page.route('**/__wa2_mixer_pcm', route => route.fulfill({body: rendered, contentType:'application/octet-stream'}));
    const device = await page.evaluate(async ({rate, source}) => {
        const {createWorkletOutput} = await import('/audio-device.mjs');
        const samples = new Float32Array(await (await fetch('/__wa2_mixer_pcm')).arrayBuffer());
        const ctx = new AudioContext({sampleRate: rate});
        await ctx.resume();
        const out = await createWorkletOutput(ctx);
        const capacity = 4096, heap = new SharedArrayBuffer(128+capacity*8);
        const words = new Uint32Array(heap, 0, 3), pcm = new Float32Array(heap, 128);
        const url = URL.createObjectURL(new Blob([source], {type:'text/javascript'}));
        try { await ctx.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
        const tap = new AudioWorkletNode(ctx, 'wa2-diagnostic-fingerprint');
        const connect = AudioNode.prototype.connect;
        let id;
        AudioNode.prototype.connect = function(...args) {
            if (args[0] === ctx.destination) connect.call(this, tap);
            return connect.apply(this, args);
        };
        try { id = out.open(heap, 128, 0, 4, 8, capacity); }
        finally { AudioNode.prototype.connect = connect; }
        tap.connect(ctx.destination);
        let sent = 0;
        function fill() {
            const consumed = Atomics.load(words, 0);
            const end = Math.min(samples.length/2, consumed + capacity);
            while (sent < end) {
                const at = (sent & (capacity-1)) * 2;
                pcm[at] = samples[sent*2]; pcm[at+1] = samples[sent*2+1];
                ++sent;
            }
            Atomics.store(words, 1, sent);
        }
        fill();
        const start = ctx.currentTime;
        out.pause(id, false);
        const timer = setInterval(fill, 4);
        try {
            const end = samples.length / 2;
            const deadline = performance.now() + 5000 + 1500 * end / rate;
            const poll = async target => {
                while (Atomics.load(words, 0) < target) {
                    if (performance.now() > deadline) throw new Error('Audio device stopped consuming PCM');
                    await new Promise(r => setTimeout(r, 10));
                }
            };
            await poll(end - rate / 4);
            const stats = out.stats();
            await poll(end);
            const tailStats = out.stats();
            out.pause(id, true);
            const fp = await new Promise(ok => {tap.port.onmessage = e => ok(e.data); tap.port.postMessage('report');});
            return {fp, stats, tailStats, start};
        } finally { clearInterval(timer); await ctx.close(); }
    }, {rate, source:Spectrum.toString() + '\n(' + registerFingerprint.toString() + ')();'});
    await context.close();
    const points = align(device.fp.rows, reference(rate), rate)
        .map(p => ({...p, time: p.time + device.fp.first/rate - device.start}));
    const credible = points.filter(p => p.score > .94 && p.margin > .012);
    assert.ok(credible.length > 25, 'missing confident device-output matches');
    const regressions = [];
    for (let i = 1; i < credible.length; ++i) {
        const p = credible[i-1], n = credible[i];
        if (n.time-p.time < 1 && p.at-n.at > .5)
            regressions.push({time: n.time, from: p.at, to: n.at, loss: n.time-p.time+p.at-n.at});
    }
    const silence = [];
    for (let i = 0; i < device.fp.rows.length; ++i) {
        if (device.fp.rows[i]) continue;
        const start = (device.fp.first + i * 2048) / rate - device.start;
        if (start < .5 || start > 13 + hold) continue;
        const last = silence.at(-1);
        if (last && Math.abs(last.end - start) < 1e-6) last.end = start + 2048/rate;
        else silence.push({start, end:start+2048/rate});
    }
    const result = {component:true, protected:!!args.protect, rate, sourceRate, halfFrames:half, hold:hold ? [8,8+hold] : null,
        regressions, silence, stats:device.stats, tailStats:device.tailStats, points};
    if (args.report) writeFileSync(args.report, JSON.stringify(result));
    console.log(JSON.stringify({...result, points: points.length, credible: credible.length}));
    assert.equal(device.stats.timelineGapFrames, 0);
    assert.equal(device.stats.underrunFrames, 0, 'output FIFO drained before sample end');
    if (!hold || args.protect) assert.deepEqual(regressions, []);
    if (!hold) assert.deepEqual(silence, []);
    if (hold && args.protect) {
        assert.ok(silence.some(r => r.end - r.start > .5), 'expected drained music to remain silent until refilled');
        const mutedSeconds = silence.reduce((sum, interval) => sum + interval.end - interval.start, 0);
        const after = credible.filter(p => p.time > 9 + hold);
        assert.ok(after.length >= 6 && after.every(p => Math.abs(p.at - (p.time - mutedSeconds)) < .2),
            'decoded music must resume from the consumed position after refill');
    }
} finally { await browser.close(); }
