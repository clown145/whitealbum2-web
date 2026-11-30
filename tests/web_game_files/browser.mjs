// Run only the component WASM; the application and game resources are never loaded.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { serveWebPak } from '../../scripts/serve_web_pak.mjs';

const { chromium } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const requests = [];
const server = await serveWebPak(resolve(process.argv[2] || 'build/web-game-files'), {
    onRequest: request => requests.push(request)
});
let browser;
try {
    browser = await chromium.launch({
        headless: true, executablePath: process.env.CHROME_BIN || undefined,
        args: ['--disable-dev-shm-usage']
    });
    const page = await browser.newPage();
    page.on('pageerror', error => console.error(error));
    await page.goto(server.url + '/demo/manifest.json');
    for (const previous of [0, 1]) {
        const result = await page.evaluate(async () => {
            const { RemotePakStore } = await import('/remote-pak.mjs');
            const manifest = await (await fetch('/demo/manifest.json')).json();
            const store = new RemotePakStore(manifest, { baseUrl: location.href });
            const size = 0x100000005;
            const files = [...store.manifest.files, { path: 'large.pak', size }];
            const module = (await import('/game-files-check.mjs')).default;
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Game filesystem check timed out')), 30000);
                module({
                    wa2Files: files,
                    wa2ReadRange(i, offset, length) {
                        if (i !== files.length - 1) return store.read(files[i].path, offset, length);
                        if (length > 1024 * 1024) throw new Error('Unbounded file transfer');
                        const bytes = new Uint8Array(length);
                        if (offset === 4096) bytes[0] = 0x12;
                        if (offset + length === 4096 + 1024 * 1024 + 17) bytes[length - 1] = 0x34;
                        if (offset === 0) bytes[0] = 0x5a;
                        if (offset + length === size) bytes[length - 1] = 0x5b;
                        return bytes;
                    },
                    wa2TestDone(result) { clearTimeout(timer); resolve(result); },
                    onAbort(error) { clearTimeout(timer); reject(new Error(String(error))); }
                }).catch(reject);
            });
        });
        assert.equal(result, previous);
        await page.reload();
    }
    assert.ok(requests.length > 0);
    assert.ok(requests.every(r => r.status === 206 && r.path === 'IC/demo-lac.pak' && r.endExclusive - r.start <= 4096));
    console.log('Passed concurrent PAK reads, 64-bit seeks, read-only protection and OPFS saves across reload.');
} finally {
    await browser?.close();
    await server.close();
}
