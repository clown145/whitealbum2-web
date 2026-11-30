// The same temporary browser profile is closed between each phase.
// Only the AOT save routines run, with synthetic slot data and a constructed script archive.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serveWebPak } from '../../scripts/serve_web_pak.mjs';

const { chromium, webkit } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const engine = process.env.WEBKIT === '1' ? webkit : chromium;
const server = await serveWebPak(resolve(process.argv[2] || 'build/web-game/save-check'));
const profile = await mkdtemp(join(tmpdir(), 'wa2-browser-save-check-'));
const snapshots = [];
try {
    for (const phase of ['write', 'update', 'read']) {
        const context = await engine.launchPersistentContext(profile, {
            headless: true, viewport: {width:390, height:844}, hasTouch:true, isMobile:true,
            ...(engine === chromium && {executablePath:process.env.CHROME_BIN || undefined, args:['--disable-dev-shm-usage']})
        });
        try {
            const page = await context.newPage();
            page.on('pageerror', e => console.error(e));
            page.on('console', m => { if (m.type() === 'error') console.error(m.text()); });
            await page.route('**/favicon.ico', route => route.fulfill({status: 204}));
            await page.goto(server.url + '/demo/manifest.json');
            const story = await page.evaluate(async phase => {
                const factory = (await import('/game-saves-check.mjs')).default;
                const story = [];
                await new Promise((ok, fail) => {
                    const timer = setTimeout(() => fail(new Error('AOT save check timed out in ' + phase)), 60000);
                    let passed = false;
                    factory({
                        arguments: [phase], wa2Files: [],
                        wa2StoryPosition(pos) {
                            if (!pos) { story.push(null); return; }
                            const image = pos.bytes;
                            story.push([pos.scene, pos.group, pos.offset, pos.command, pos.continuation, pos.voiceChapter,
                                image?.length ?? 0, image ? new TextDecoder().decode(image.slice(0, 4)) : '',
                                image?.buffer instanceof ArrayBuffer, image ? image[24] : null, pos.skin]);
                        },
                        wa2StoryEventCount() { return story.length; },
                        wa2ReadRange() { throw new Error('Unexpected resource read'); },
                        wa2SaveTest(problem) { if (problem) fail(new Error(problem)); else passed = true; },
                        onExit(code) { clearTimeout(timer); passed && code === 0 ? ok() : fail(new Error('Save check exited ' + code)); },
                        onAbort(reason) { clearTimeout(timer); fail(new Error(String(reason))); }
                    }).catch(fail);
                });
                return story;
            }, phase);
            if (phase !== 'write') {
                assert.deepEqual(story, [
                    ['1001', 'ck-gal', 28, null, false, 1001, 36, 'LSCR', true, 1, 4],
                    ['1001', 'ck-gal', 20, null, false, 1001, 0, '', false, null, 4],
                    ['child', 'ck-gal', 28, 165, true, 1001, 36, 'LSCR', true, 165, 4],
                    null, ['1001', 'ck-gal', 28, null, false, 1001, 36, 'LSCR', true, 1, 4],
                    null, null
                ]);
                console.log(JSON.stringify({phase, storyUpdates: 6, sourceScriptBytes: 36,
                    duplicateFrames: 0, invalidated: true, shutdownReset: true}));
            }
            const files = await page.evaluate(async () => {
                const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('wa2-main');
                let bank = root;
                for (const name of ['Documents', 'Leaf', 'WHITE ALBUM2']) bank = await bank.getDirectoryHandle(name);
                const read = async (dir, name) => {
                    const file = await (await dir.getFileHandle(name)).getFile();
                    const bytes = await file.arrayBuffer();
                    const sha = await crypto.subtle.digest('SHA-256', bytes);
                    return { size: bytes.byteLength, sha: Array.from(new Uint8Array(sha), n => n.toString(16).padStart(2,'0')).join('') };
                };
                return { slot: await read(bank, 'save_17.sav'), quick: await read(bank, 'save_Q.sav'),
                    systemIni: await read(root, 'system.ini'), d3dIni: await read(root, 'd3d.ini') };
            });
            snapshots.push(files);
            console.log('AOT save check', phase, files.slot.size, files.quick.size);
        } finally { await context.close(); }
    }
    assert.notEqual(snapshots[0].slot.sha, snapshots[1].slot.sha);
    assert.notEqual(snapshots[0].systemIni.sha, snapshots[1].systemIni.sha);
    assert.deepEqual(snapshots[0].quick, snapshots[1].quick);
    assert.deepEqual(snapshots[0].d3dIni, snapshots[1].d3dIni);
    assert.deepEqual(snapshots[1], snapshots[2]);
    console.log('Passed original manual/quick serialization, thumbnails, restored scene fields, script positions, variables and INI updates across ' + engine.name() + ' process restarts.');
} finally {
    await server.close();
    await rm(profile, {recursive: true, force: true});
}
