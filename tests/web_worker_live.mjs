// Opt-in smoke check for the public Worker. Use a fresh Chromium context and
// the launcher document. No game factory, UI input, saved games or screen reads.
// CHROME_BIN=/path/to/chrome node tests/web_worker_live.mjs https://your-site.example/ [object-count]
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {resolve} from 'node:path';

const [, , siteArg, countArg] = process.argv;
assert.ok(siteArg, 'Provide the Worker URL explicitly');
const site = new URL(siteArg);
assert.ok(site.protocol === 'https:' || (site.protocol === 'http:' && ['127.0.0.1','localhost','[::1]'].includes(site.hostname)));
assert.ok(!site.username && !site.password && !site.search && !site.hash && site.pathname === '/');
const expectedObjects = countArg === undefined ? undefined : Number(countArg);
assert.ok(expectedObjects === undefined || (Number.isSafeInteger(expectedObjects) && expectedObjects > 0));
const {chromium} = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const browser = await chromium.launch({executablePath: process.env.CHROME_BIN || undefined});
try {
    const context = await browser.newContext({serviceWorkers: 'block'});
    const page = await context.newPage(), unexpected = [], errors = [];
    await context.route('**/*', async route => {
        const request = route.request(), url = new URL(request.url());
        if (url.origin !== site.origin ||
            (request.method() !== 'HEAD' && /\/wa2-game\.(?:wasm|mjs)$/.test(url.pathname))) {
            unexpected.push(request.method() + ' ' + url.origin + url.pathname);
            return route.abort('blockedbyclient');
        }
        return route.continue();
    });
    page.on('pageerror', error => errors.push(error.message));
    const pageResponse = await page.goto(site.href, {waitUntil: 'load'});
    assert.equal(pageResponse.status(), 200);
    assert.equal(new URL(pageResponse.url()).origin, site.origin);
    const headers = await pageResponse.allHeaders();
    assert.equal(headers['cross-origin-opener-policy'], 'same-origin');
    assert.equal(headers['cross-origin-embedder-policy'], 'require-corp');

    const result = await page.evaluate(async () => {
        function check(ok, message) { if (!ok) throw new Error(message); }
        check(crossOriginIsolated && typeof SharedArrayBuffer === 'function', 'launcher context is not isolated');
        const probeURL = URL.createObjectURL(new Blob(['postMessage(self.crossOriginIsolated && new WebAssembly.Memory({initial:1,maximum:1,shared:true}).buffer instanceof SharedArrayBuffer)'], {type:'text/javascript'}));
        const probe = new Worker(probeURL);
        let timer;
        try {
            const isolated = await new Promise((resolve, reject) => {
                timer = setTimeout(() => reject(new Error('isolated Worker did not answer')), 8000);
                probe.onmessage = e => resolve(e.data);
                probe.onerror = () => reject(new Error('isolated test Worker could not start'));
            });
            check(isolated, 'dedicated Worker cannot use shared Wasm memory');
        } finally { clearTimeout(timer); probe.terminate(); URL.revokeObjectURL(probeURL); }
        for (const [path, mime] of [['/wa2-game.wasm', /^application\/wasm\b/i],
            ['/wa2-game.mjs', /javascript/i], ['/audio-processor.mjs', /javascript/i]]) {
            const r = await fetch(path, {method: 'HEAD', redirect: 'error', signal: AbortSignal.timeout(20000)});
            check(r.ok && mime.test(r.headers.get('Content-Type') || ''), 'wrong module/MIME at ' + path);
            check(r.headers.get('Cross-Origin-Embedder-Policy') === 'require-corp', 'missing module COEP at '+path);
        }
        const {normalizeManifest, RemotePakStore} = await import('/remote-pak.mjs');
        const {OpfsRangeCache} = await import('/opfs-cache.mjs');
        const response = await fetch('/assets/manifest.json', {redirect:'error', cache:'no-store', signal: AbortSignal.timeout(30000)});
        check(response.ok, 'manifest returned ' + response.status);
        const manifest = normalizeManifest(await response.json(), response.url);
        check(manifest.files.every(f => new URL(f.url).origin === location.origin), 'manifest exposes an external URL');
        const file = manifest.files.find(f => f.path.toLowerCase() === 'bgm.pak');
        check(file?.size > 64, 'missing root music bank');
        const samples = [];
        async function read(from, to) {
            const r = await fetch(file.url, {headers:{Range:'bytes='+from+'-'+to}, cache:'no-store', redirect:'error', signal: AbortSignal.timeout(30000)});
            try {
                check(r.status === 206, 'range returned ' + r.status);
                check(r.headers.get('Content-Range') === 'bytes '+from+'-'+to+'/'+file.size, 'incorrect Content-Range');
                check(r.headers.get('ETag') === file.etag && !file.etag.startsWith('W/'), 'strong manifest ETag changed');
                check((r.headers.get('Content-Encoding') || 'identity') === 'identity', 'encoded resource range');
                const length = r.headers.get('Content-Length');
                check(length === null || Number(length) === to-from+1, 'incorrect Content-Length');
                const bytes = new Uint8Array(await r.arrayBuffer());
                check(bytes.length === to-from+1, 'incorrect payload size');
                const cache = r.headers.get('X-WA2-Cache');
                check(cache === 'HIT' || cache === 'MISS', 'missing gateway cache status: '+cache);
                samples.push({cache, pop: r.headers.get('CF-Ray')?.split('-').at(-1) || null, from, to});
                return bytes;
            } finally { if (!r.bodyUsed) await r.body?.cancel(); }
        }
        const first = await read(0, 63);
        check(first[0] === 0x4c && first[1] === 0x41 && first[2] === 0x43 && first[3] === 0, 'unexpected LAC header');
        // An edge may publish a new interval via waitUntil after the first response.
        let repeatHit = false;
        const pops = new Set([samples[0].pop]);
        for (const delay of [0,125,250,500,1000,1500,2000]) {
            if (delay) await new Promise(done => setTimeout(done, delay));
            const again = await read(0, 63);
            check(again.every((b, i) => b === first[i]), 'edge re-read produced different bytes');
            const last = samples.at(-1);
            repeatHit = last.cache === 'HIT' && pops.has(last.pop);
            if (repeatHit) break;
            pops.add(last.pop);
        }
        check(repeatHit, 'no same-PoP repeated Range HIT: '+JSON.stringify(samples));
        if (!['localhost','127.0.0.1','[::1]'].includes(location.hostname))
            check(samples.at(-1).pop, 'missing Cloudflare point of presence');
        const middle = await read(9, 30);
        check(middle.every((b, i) => b === first[9+i]), 'overlapping Range returned incorrect slice');

        const fresh = () => new RemotePakStore(manifest, {persistentCache: new OpfsRangeCache(), retries: 0});
        const cold = fresh(), coldBytes = await cold.read(file.path, 0, 64);
        check(coldBytes.every((b, i) => b === first[i]) && cold.stats().networkRequests === 1, 'cold VFS read failed');
        await cold.read(file.path, 0, 64);
        check(cold.stats().networkRequests === 1, 'in-memory read fell through to the network');
        const warm = fresh(), warmBytes = await warm.read(file.path, 0, 64);
        check(warmBytes.every((b, i) => b === first[i]) && warm.stats().networkRequests === 0, 'fresh store missed OPFS');
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', first));
        return {origin: location.origin, crossOriginIsolated, manifestObjects: manifest.files.length, path:file.path,
            rangeSHA256: Array.from(digest, x => x.toString(16).padStart(2,'0')).join(''),
            requests: samples, coldNetwork: cold.stats().networkRequests, reopenedNetwork: warm.stats().networkRequests};
    });
    if (expectedObjects !== undefined)
        assert.equal(result.manifestObjects, expectedObjects, 'unexpected release manifest object count');
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    console.log(JSON.stringify(result));
} finally { await browser.close(); }
