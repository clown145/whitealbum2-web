// Explicit full-game launch check against the user's local copy. Start the
// --game server first. Observe host counters and HTTP headers only.
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const site = new URL(process.argv[2] || 'http://127.0.0.1:8081/');
if (site.hostname !== '127.0.0.1' && site.hostname !== 'localhost')
    throw new Error('Provide the local browser game server URL');
const { chromium } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const browser = await chromium.launch({
    executablePath: process.env.CHROME_BIN || undefined,
    args: ['--enable-webgl', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader']
});
try {
    const context = await browser.newContext();
    for (const run of ['cold', 'warm']) {
        const page = await context.newPage();
        let start, requests = 0, bytes = 0, bundles = 0, bundleBytes = 0, timer, first;
        const archives = new Set();
        const finished = new Promise((ok, fail) => {
            timer = setTimeout(() => fail(new Error('Timed out waiting for 120 submitted frames')), 180000);
            page.on('pageerror', fail);
            page.on('response', response => {
                const path = new URL(response.url()).pathname;
                if (/^\/startup\/[0-9a-f]{64}\.bin(?:\.gz)?$/.test(path)) {
                    if (response.status() !== 200) return fail(new Error('Unexpected startup bundle HTTP ' + response.status()));
                    ++bundles;
                    bundleBytes += Number(response.headers()['content-length']);
                    return;
                }
                if (!path.startsWith('/local/') || path.endsWith('.json')) return;
                if (response.status() !== 206) return fail(new Error('Unexpected HTTP ' + response.status() + ' for ' + path));
                ++requests;
                bytes += Number(response.headers()['content-length']);
                archives.add(path);
            });
            page.on('console', msg => {
                const message = msg.text();
                if (message.startsWith('WA2 host error') || message.includes('Aborted(')) return fail(new Error(message));
                if (message.startsWith('WA2 host enter ')) start = performance.now();
                const match = /^WA2 host frame (\d+) (\{.*\})$/.exec(message);
                if (!match) return;
                const elapsedMs = Math.round(performance.now() - start);
                const stats = JSON.parse(match[2]);
                if (match[1] === '1') first = { elapsedMs, ...stats };
                if (match[1] === '120') ok({ run, first, frame120: { elapsedMs, ...stats },
                    requests, bytes, files: archives.size, bundles, bundleBytes });
            });
        });
        try {
            const [result] = await Promise.all([finished, (async () => {
                await page.goto(site.href);
                await page.locator('#launcher button[type=submit]').click();
            })()]);
            assert.equal(await page.evaluate(() => globalThis.crossOriginIsolated), true);
            assert.ok(result.first && Number.isFinite(result.first.elapsedMs));
            if (run === 'cold') assert.ok((bundles > 0 && bundleBytes > 0) || (requests > 0 && bytes > 0),
                'Cold startup must read startup bundles or PAK ranges');
            console.log(JSON.stringify(result));
        } finally {
            clearTimeout(timer);
            await page.close();
        }
    }
} finally {
    await browser.close();
}
