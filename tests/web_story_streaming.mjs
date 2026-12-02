// Opt-in check against the copied Chinese Main assets. Only the module-level
// position snapshot is supplied; the renderer, game UI and player saves are unused.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createRequire } from 'node:module';

const directory = process.argv[2];
if (!directory) throw new Error('Pass the private directory containing the decoded 1001.bnr and 1002.bnr');
const site = new URL(process.argv[3] || 'http://127.0.0.1:8081/');
if (!['127.0.0.1','localhost'].includes(site.hostname)) throw new Error('Expected a local test server');
const { chromium } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
try {
    for (const scene of ['1002', '1001']) {
        const bytes = await readFile(resolve(directory, scene + '.bnr'));
        const context = await browser.newContext();
        try {
            const page = await context.newPage();
            await page.goto(new URL('remote-pak.mjs', site).href);
            await page.evaluate(async withStartup => {
                const { RemotePakStore, normalizeManifest } = await import('/remote-pak.mjs');
                const { OpfsRangeCache } = await import('/opfs-cache.mjs');
                const { createPrefetchResolver, uiPrefetchCandidates } = await import('/prefetch-assets.mjs');
                const { StoryPrefetch } = await import('/story-prefetch.mjs');
                const { predictStory } = await import('/story-prediction.mjs');
                const url = new URL('/local/manifest.json', location.href);
                const manifest = normalizeManifest(await (await fetch(url)).json(), url.href);
                let startupCache;
                if (withStartup) {
                    const {createStartupBundleLoader} = await import('/startup-bundles.mjs');
                    const {siteConfig} = await import('/site-config.mjs');
                    const load = createStartupBundleLoader({ profile: siteConfig.startup });
                    startupCache = await load(manifest);
                    if (startupCache.status !== 'ready') throw Error('Opening packs failed to load');
                }
                const store = new RemotePakStore(manifest, { startupCache, persistentCache: new OpfsRangeCache(),
                    maxRangeBytes: 8 * 1024 * 1024, archiveReadAhead: true, audioReadAhead: true });
                const resolver = createPrefetchResolver(manifest, store.readAhead.bind(store));
                const planner = new StoryPrefetch(store, resolver, predictStory, uiPrefetchCandidates);
                window.fixture = { store, resolver, planner, predictStory };
            }, process.argv.includes('--with-startup'));
            const network = await context.newCDPSession(page);
            await network.send('Network.enable');
            await network.send('Network.emulateNetworkConditions', { offline: false, latency: 80,
                downloadThroughput: 20e6 / 8, uploadThroughput: 20e6 / 8 });
            const result = await page.evaluate(async ({ scene, bytes }) => {
                const { store, planner, resolver, predictStory } = window.fixture;
                const opening = scene === '1001';
                const position = { scene, bytes: Uint8Array.from(bytes), offset: opening ? 0x168 : 0x450,
                    voiceChapter: 1002, voiceOffset: 0, continuation: opening, command: opening ? 193 : null };
                const predicted = predictStory(position);
                const wanted = opening ? predicted.filter(asset => asset.line === 1) : predicted;
                const time = performance.now();
                planner.start();
                planner.position(position);
                const sufficient = opening ? 4 : 14;
                while (planner.stats().completed < sufficient && performance.now() - time < 60000) {
                    await new Promise(resolve => setTimeout(resolve, 25));
                }
                planner.setVisible(false);
                const readyMs = Math.round(performance.now() - time);
                const ranges = [];
                for (const asset of wanted) {
                    const member = await resolver.resolve(asset);
                    if (!member) throw new Error('Missing test member ' + JSON.stringify(asset));
                    const length = asset.group === 'se' && member.length > 512 * 1024 ? 256 * 1024 : member.length;
                    ranges.push({ ...member, kind: asset.group, length });
                }
                const before = store.stats();
                for (const {path, offset, length} of ranges) await store.read(path, offset, length);
                const extraRequests = store.stats().networkRequests - before.networkRequests;
                const stats = planner.stats();
                planner.dispose();
                return { readyMs, ranges, extraRequests, stats };
            }, { scene, bytes: [...bytes] });
            assert.equal(result.stats.errors, 0);
            assert.equal(result.extraRequests, 0, 'Predicted reads fell through to the network');
            const kinds = result.ranges.map(r => r.kind);
            if (scene === '1002') {
                const voices = result.ranges.filter(r => r.kind === 'voice');
                assert.equal(voices.length, 10);
                assert.equal(voices[0].offset, 290848);
                assert.ok(voices.every(r => r.path === 'IC/VOICE.PAK'));
                assert.equal(voices.reduce((sum, r) => sum + r.length, 0), 455392);
                assert.equal(result.ranges.filter(r => r.kind === 'char' && r.path === 'IC/char.pak').length, 4);
            } else {
                assert.ok(result.ranges.some(r => r.path === 'bak.pak' && r.offset === 192302733 && r.length === 1031687));
                assert.ok(kinds.includes('se') && kinds.includes('grp'));
            }
            console.log(JSON.stringify({ scene, readyMs: result.readyMs, assets: kinds.length,
                extraRequests: result.extraRequests, stats: result.stats }));
        } finally { await context.close(); }
    }
} finally { await browser.close(); }
