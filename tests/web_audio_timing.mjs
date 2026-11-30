// Measure the real game's title music without retaining any PCM or operating game UI.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const { chromium } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const site = new URL(process.argv[2] || 'http://127.0.0.1:8081/');
if (!['127.0.0.1', 'localhost'].includes(site.hostname)) throw new Error('Use a local game server');

// This function runs inside each context's audio rendering thread.
function installMonitor() {
    class OutputMonitor extends AudioWorkletProcessor {
        constructor() {
            super();
            this.active = false;
            this.port.onmessage = ({ data }) => {
                if (data === 'start') {
                    this.observed = this.nonzero = this.silent = this.runs = this.missing = this.longest = 0;
                    this.active = true;
                } else {
                    this.active = false;
                    this.port.postMessage({
                        rate: sampleRate, observedFrames: this.observed, nonzeroFrames: this.nonzero,
                        internalSilentRuns: this.runs, internalSilentFrames: this.missing, maxSilentFrames: this.longest
                    });
                }
            };
        }
        process(inputs, outputs) {
            if (!this.active) return true;
            const size = outputs[0][0].length;
            this.observed += size;
            // Only count whole silent quanta between audible quanta; exclude the ends of the interval.
            let energy = 0;
            for (const channel of inputs[0]) for (const value of channel) energy += Math.abs(value);
            if (energy > 0.000001) {
                if (this.nonzero && this.silent) {
                    ++this.runs;
                    this.missing += this.silent;
                    this.longest = Math.max(this.longest, this.silent);
                }
                this.nonzero += size;
                this.silent = 0;
            } else {
                this.silent += size;
            }
            return true;
        }
    }
    registerProcessor('wa2-test-output', OutputMonitor);
}

const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
});
try {
    const page = await browser.newPage();
    await page.addInitScript(source => {
        const monitors = globalThis.wa2OutputMonitors = [];
        const tapped = new WeakSet();
        const modules = new WeakMap();
        const connect = AudioNode.prototype.connect;
        AudioNode.prototype.connect = function(...args) {
            const result = connect.apply(this, args);
            if (args[0] !== this.context.destination || tapped.has(this)) return result;
            tapped.add(this);
            const context = this.context;
            if (!modules.has(context)) {
                const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }));
                modules.set(context, context.audioWorklet.addModule(url).finally(() => URL.revokeObjectURL(url)));
            }
            monitors.push(modules.get(context).then(() => {
                const monitor = new AudioWorkletNode(context, 'wa2-test-output');
                connect.call(this, monitor);
                connect.call(monitor, context.destination); // Monitor outputs zeros.
                return monitor;
            }));
            return result;
        };
    }, '(' + installMonitor.toString() + ')()');

    const title = page.waitForEvent('console', {
        predicate: message => /^WA2 host frame 600 /.test(message.text()), timeout: 100000
    });
    page.on('console', message => {
        if (/^WA2 host (?:movie-frame|movie-graph|error) /.test(message.text())) console.log(message.text());
    });
    await Promise.all([title, (async () => {
        await page.goto(site.href);
        await page.locator('#launcher button[type=submit]').click();
    })()]);

    for (const blocked of [false, true]) {
        const result = await page.evaluate(async blocked => {
            const stats = () => globalThis.wa2AudioStats?.() ?? null;
            const monitors = await Promise.all(globalThis.wa2OutputMonitors);
            if (!monitors.length) throw new Error('Game has no Web Audio output');
            const before = stats();
            const hintsBefore = globalThis.wa2PrefetchStats?.();
            for (const node of monitors) node.port.postMessage('start');
            let stalls = 0;
            const interval = blocked && setInterval(() => {
                ++stalls;
                const end = performance.now() + 65;
                while (performance.now() < end) { /* bounded DOM thread delay */ }
            }, 2250);
            try { await new Promise(resolve => setTimeout(resolve, 16000)); }
            finally { if (interval) clearInterval(interval); }
            const after = stats();
            const outputs = await Promise.all(monitors.map(node => new Promise((resolve, reject) => {
                const timeout = setTimeout(() => reject(new Error('Audio monitor did not return its counters')), 3000);
                node.port.onmessage = ({ data }) => { clearTimeout(timeout); resolve(data); };
                node.port.postMessage('stop');
            })));
            return { stalls, before, after, outputs, hintsBefore, hintsAfter: globalThis.wa2PrefetchStats?.() };
        }, blocked);
        console.log(JSON.stringify({ phase: blocked ? 'with-main-thread-stalls' : 'normal', ...result }));
        assert.ok(result.outputs.some(output => output.nonzeroFrames > 0), 'No title music detected');
        // Older hosts have no device counters and serve as comparison runs.
        if (result.after?.backend === 'AudioWorklet') {
            assert.equal(result.after.error, '');
            assert.ok(result.after.renderedFrames > result.before.renderedFrames);
            assert.equal(result.after.underrunFrames, result.before.underrunFrames, 'PCM output ran dry');
            assert.equal(result.after.timelineGapFrames, result.before.timelineGapFrames, 'Missed audio render quanta');
            for (const output of result.outputs) assert.equal(output.internalSilentRuns, 0, 'Gaps in title music');
        }
    }
} finally {
    await browser.close();
}
