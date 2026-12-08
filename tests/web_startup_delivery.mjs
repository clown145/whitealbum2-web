// Run a recorded opening through the deployed launcher and VFS with a synthetic
// game factory. The browser never downloads the game executable or renders frames.
// Arguments: site URL, recorded logical-read JSON, path to the matching PAK copy.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, open, readFile, rm} from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {join, resolve, sep} from 'node:path';

const [origin, filename, root] = process.argv.slice(2);
assert(origin && filename && root, 'Supply the site URL, opening trace and copied resource directory');
const site = new URL(origin);
const trace = JSON.parse(await readFile(filename, 'utf8'));
const reads = trace.log?.map(({path, offset, length}) => ({path, offset, length})) ??
    trace.reads.filter(row => row.kind === 'demand').map(({path, start, end}) => ({path, offset:start, length:end-start}));
assert(reads.length);
const oracle = createHash('sha256');
for (const {path, offset, length} of reads) {
    const absolute = resolve(root, path);
    assert(absolute.startsWith(resolve(root) + sep));
    const handle = await open(absolute, 'r');
    try {
        const bytes = Buffer.alloc(length);
        let count = 0;
        while (count < length) {
            const {bytesRead} = await handle.read(bytes, count, length-count, offset+count);
            assert(bytesRead > 0);
            count += bytesRead;
        }
        oracle.update(bytes);
    } finally { await handle.close(); }
}
const digest = oracle.digest('hex');
const { chromium, webkit } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const isWebKit = process.env.WEBKIT === '1';
const engine = isWebKit ? webkit : chromium;
const profile = await mkdtemp(join(tmpdir(), 'wa2-opening-replay-'));
let context;
try {
    context = await engine.launchPersistentContext(profile, {
        headless:true, executablePath:isWebKit ? undefined : process.env.CHROME_BIN || undefined,
        viewport:{width:390,height:844}, isMobile:true, hasTouch:true, serviceWorkers:'block'
    });
    const errors = [];
    let bundles, ranges, indexGETs, failedPack;
    const failOnce = process.env.WA2_STARTUP_FAIL_ONCE === '1';
    await context.route('**/*', route => {
        const req = route.request(), url = new URL(req.url());
        if (url.origin !== site.origin || url.pathname.endsWith('.wasm')) {
            errors.push(req.url());
            return route.abort();
        }
        if (url.pathname === '/wa2-game.mjs') {
            return route.fulfill({contentType:'text/javascript',
                body:'export default async options => { window.fixture = options; }'});
        }
        if (url.pathname === '/startup/index.json') indexGETs++;
        if (url.pathname.startsWith('/startup/') && /\.bin(?:\.gz)?$/.test(url.pathname)) {
            bundles.push(url.pathname);
            if (failOnce && !failedPack) {
                failedPack = url.pathname;
                return route.fulfill({status:503, body:'temporary error'});
            }
        }
        if (req.headers().range) ranges.push([url.pathname, req.headers().range]);
        return route.continue();
    });
    for (const warm of [false, true]) {
        bundles = []; ranges = []; indexGETs = 0;
        const page = await context.newPage();
        page.on('pageerror', err => errors.push(err.message));
        if (process.env.WA2_STARTUP_DEBUG) {
            page.on('response', r => console.log(r.status(), new URL(r.url()).pathname));
            page.on('requestfailed', r => console.log(r.failure()?.errorText, new URL(r.url()).pathname));
        }
        await page.goto(site.href);
        await page.evaluate(() => {
            const meter = document.querySelector('#startup-meter');
            window.samples = [];
            new MutationObserver(() => {
                const {loaded, total} = meter.dataset;
                if (Number(total) > 1) window.samples.push([Number(loaded), Number(total)]);
            }).observe(meter, {attributes:true,attributeFilter:['data-loaded','data-total']});
        });
        await page.locator('#start-game').tap();
        if (failOnce && !warm) {
            await page.getByRole('button', {name:'重试启动'}).waitFor({timeout:150_000});
            assert(!(await page.evaluate(() => !!window.fixture)));
            assert(bundles.length >= 2);
            assert.deepEqual(ranges, []);
            bundles = [];
            await page.evaluate(() => { window.samples = []; });
            await page.locator('#start-game').tap();
        }
        await page.waitForFunction(() => window.fixture || (!document.querySelector('#settings').disabled &&
            document.querySelector('#launch-notice').textContent), null, {timeout:150_000});
        assert(await page.evaluate(() => !!window.fixture), await page.locator('#launch-notice').textContent());
        const replay = await page.evaluate(async reads => {
            const {wa2ReadRange, wa2Files} = window.fixture;
            const joined = new Uint8Array(reads.reduce((n,r) => n+r.length, 0));
            const indices = new Map(wa2Files.map((f,i) => [f.path,i]));
            let pos = 0;
            for (const {path, offset, length} of reads) {
                const bytes = await wa2ReadRange(indices.get(path), offset, length);
                if (bytes.length !== length) throw Error('Wrong length for '+path);
                joined.set(bytes, pos);
                pos += length;
            }
            const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', joined));
            return {digest:Array.from(hash, x => x.toString(16).padStart(2,'0')).join(''), samples:window.samples};
        }, reads);
        assert.equal(replay.digest, digest);
        assert.deepEqual(ranges, [], 'The preloaded opening issued more PAK requests');
        assert.equal(indexGETs, warm ? 0 : 1, 'Unexpected number of release index requests');
        assert.equal(new Set(bundles).size, bundles.length, 'Same startup pack downloaded twice');
        if (warm) assert.equal(bundles.length, 0, 'Reopening downloaded a cached pack');
        else if (failOnce) assert.deepEqual(bundles, [failedPack], 'Retry should fetch only the missing pack');
        else assert(bundles.length > 0 && bundles.length <= 6, 'Cold pack request budget');
        const samples = replay.samples;
        assert(samples.some(([done,total]) => done === total && total > 0));
        assert(warm || samples.some(([done,total]) => done > 0 && done < total), 'Missing live intermediate byte progress');
        assert(samples.every(([done,total], i) => done <= total && (!i || done >= samples[i-1][0])), 'Unstable progress');
        console.log(JSON.stringify({warm, reads:reads.length, indexGETs, packGETs:bundles.length, pakGETs:ranges.length,
            preparedBytes:samples.at(-1)[1], digest}));
        await page.close();
    }
    assert.deepEqual(errors, []);
} finally {
    await context?.close();
    await rm(profile, {force:true, recursive:true});
}
