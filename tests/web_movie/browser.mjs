// Feed authorized clips to the real wasm32 player and mixer without opening the game.
// Prepare the signed wasm32 FFmpeg libraries as described in docs/WEB_GAME.md, then:
// nice -n 10 emcmake cmake -S tests/web_movie -B build/web-movie -G Ninja -DCMAKE_BUILD_TYPE=MinSizeRel
// EMCC_CORES=1 nice -n 10 cmake --build build/web-movie --target movie-check --parallel 1
// CHROME_BIN=/path/to/chrome nice -n 10 node tests/web_movie/browser.mjs build/web-movie build/web-local-paks mv000.pak IC/mv010.pak IC/mv020.pak mv100.pak
// Output counts distinct returned pictures, codec-decompressed video/audio frames,
// the last sampled timestamp, and HTTP range traffic through the local test server.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { serveWebPak } from '../../scripts/serve_web_pak.mjs';

const [build, localRoot, ...names] = process.argv.slice(2);
if (!build || !localRoot || !names.length)
    throw new Error('Usage: node tests/web_movie/browser.mjs <build> <copied-pak-dir> <clip.pak> [...]');
const { chromium } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const requests = [];
const server = await serveWebPak(resolve(build), { localRoot: resolve(localRoot), onRequest: r => requests.push(r) });
let browser;
try {
    browser = await chromium.launch({ executablePath: process.env.CHROME_BIN || undefined });
    const page = await browser.newPage();
    await page.goto(server.url + '/local/manifest.json');
    const results = await page.evaluate(async names => {
        const { RemotePakStore } = await import('/remote-pak.mjs');
        const store = new RemotePakStore(await (await fetch(location.href)).json(), { baseUrl: location.href });
        const files = store.manifest.files.filter(f => names.includes(f.path));
        if (files.length !== names.length) throw new Error('Missing or repeated clip path');
        const create = (await import('/movie-check.mjs')).default;
        return new Promise((resolve, reject) => {
            const results = [];
            const timeout = setTimeout(() => reject(new Error('Movie component timed out')), names.length * 45000 + 15000);
            function fail(error) { clearTimeout(timeout); reject(new Error(String(error))); }
            create({
                arguments: names, wa2Files: files,
                wa2ReadRange(i, offset, length) { return store.read(files[i].path, offset, length); },
                wa2ClipResult(name, width, height, pictures, decodedVideo, decodedAudio, ptsUs) {
                    results.push({ name, width, height, pictures, decodedVideo, decodedAudio, ptsUs });
                },
                wa2ClipError: fail, onAbort: fail,
                onExit(code) {
                    clearTimeout(timeout);
                    if (code) fail('Movie component exited with ' + code);
                    else resolve(results);
                }
            }).catch(fail);
        });
    }, names);
    assert.deepEqual(results.map(r => r.name), names);
    assert.ok(requests.length && requests.every(r => r.status === 206 && names.includes(r.path)));
    for (const clip of results) {
        assert.ok(clip.pictures >= 3 && clip.decodedAudio >= 2 && clip.ptsUs > 0);
        const ranges = requests.filter(r => r.path === clip.name);
        assert.ok(ranges.length);
        console.log(JSON.stringify({ ...clip, requests: ranges.length, bytes: ranges.reduce((n, r) => n + r.bytes, 0) }));
    }
} finally {
    await browser?.close();
    await server.close();
}
