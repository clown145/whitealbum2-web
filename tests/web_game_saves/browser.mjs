// The same temporary browser profile is closed between each phase.
// Only the AOT save routines run, with synthetic slot data and a constructed script archive.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serveWebPak } from '../../scripts/serve_web_pak.mjs';
import { checkPcSaveExchange, installTransferModules, transferAotSlots } from './transfer.mjs';

const { chromium, webkit } = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const engine = process.env.WEBKIT === '1' ? webkit : chromium;
const site = resolve(process.argv[2] || 'build/web-game/save-check');
const server = await serveWebPak(site);
const profile = await mkdtemp(join(tmpdir(), 'wa2-browser-save-check-'));
const snapshots = [];
const pcSamples = process.env.WA2_PC_SAVE_SAMPLE_DIR;
// A second loopback origin keeps the PC fixture isolated even on WebKit
// versions that share origin storage between persistent context directories.
const pcServer = pcSamples ? await serveWebPak(site) : null;
let pcSlotCount;
try {
    for (const phase of ['write', 'update', 'transfer', 'read', ...(pcSamples ? ['pc-exchange','pc-preview'] : [])]) {
        const context = await engine.launchPersistentContext(join(profile, phase.startsWith('pc-') ? 'pc' : 'aot'), {
            headless: true, viewport: {width:390, height:844}, hasTouch:true, isMobile:true,
            ...(engine === chromium && {executablePath:process.env.CHROME_BIN || undefined, args:['--disable-dev-shm-usage']})
        });
        try {
            const page = await context.newPage();
            page.on('pageerror', e => console.error(e));
            page.on('console', m => { if (m.type() === 'error') console.error(m.text()); });
            await page.route('**/favicon.ico', route => route.fulfill({status: 204}));
            await page.goto((phase.startsWith('pc-') ? pcServer : server).url + '/demo/manifest.json');
            if (phase === 'transfer' || phase === 'pc-exchange') {
                await installTransferModules(page);
                if (phase === 'transfer') await transferAotSlots(page);
                else pcSlotCount = await checkPcSaveExchange(page, resolve(pcSamples), profile);
                continue;
            }
            const {story, previews, publications} = await page.evaluate(async phase => {
                const factory = (await import('/game-saves-check.mjs')).default;
                const story = [], completedSaves = [];
                let previews, capture = true;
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
                        wa2CloudCaptureEnabled() { return capture; },
                        wa2EnableTestCapture(enable) { capture = enable; },
                        wa2SavePublished(path, bytes) { completedSaves.push({path, bytes}); },
                        wa2PcPreviewed(count) { previews = count; },
                        wa2ReadRange() { throw new Error('Unexpected resource read'); },
                        wa2SaveTest(problem) { if (problem) fail(new Error(problem)); else passed = true; },
                        onExit(code) { clearTimeout(timer); passed && code === 0 ? ok() : fail(new Error('Save check exited ' + code)); },
                        onAbort(reason) { clearTimeout(timer); fail(new Error(String(reason))); }
                    }).catch(fail);
                });
                const publications = [];
                for (const {path, bytes} of completedSaves) {
                    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
                    const sha = Array.from(digest, n => n.toString(16).padStart(2,'0')).join('');
                    publications.push({path, size:bytes.length, sha, copied:bytes.buffer instanceof ArrayBuffer});
                }
                return {story, previews, publications};
            }, phase);
            if (phase === 'pc-preview') {
                assert.equal(previews, pcSlotCount);
                console.log('The original AOT preview routine read all ' + previews + ' imported PC slots and matched every header and thumbnail byte.');
                continue;
            }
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
            const {system, ...files} = await page.evaluate(async () => {
                const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('wa2-main');
                let bank = root;
                for (const name of ['Documents', 'Leaf', 'WHITE ALBUM2']) bank = await bank.getDirectoryHandle(name);
                const read = async (dir, name) => {
                    const file = await (await dir.getFileHandle(name)).getFile();
                    const bytes = await file.arrayBuffer();
                    const sha = await crypto.subtle.digest('SHA-256', bytes);
                    return { size: bytes.byteLength, sha: Array.from(new Uint8Array(sha), n => n.toString(16).padStart(2,'0')).join('') };
                };
                const system = await read(bank, 'Sys.sav').catch(error => {
                    if (error.name === 'NotFoundError') return null;
                    throw error;
                });
                return { system, slot: await read(bank, 'save_17.sav'), quick: await read(bank, 'save_Q.sav'),
                    systemIni: await read(root, 'system.ini'), d3dIni: await read(root, 'd3d.ini') };
            });
            const bank = 'Documents/Leaf/WHITE ALBUM2/';
            const summary = ({size, sha}) => ({size, sha});
            assert(publications.every(item => item.copied));
            if (phase === 'write') {
                assert.deepEqual(publications.map(item => item.path), ['save_17.sav','save_17.sav','save_Q.sav','Sys.sav'].map(name => bank + name));
                assert.notEqual(publications[0].sha, publications[1].sha);
                assert.deepEqual(summary(publications[1]), files.slot);
                assert.deepEqual(summary(publications[2]), files.quick);
                assert.equal(publications[3].size, 0x80000);
            } else {
                // Loading slots also writes original global progress. The
                // read-only preview/file operations do not publish a slot.
                const slots = publications.filter(item => item.path !== bank + 'Sys.sav');
                assert.deepEqual(slots.map(item => item.path), phase === 'update' ? [bank + 'save_17.sav'] : []);
                if (slots.length) assert.deepEqual(summary(slots[0]), files.slot);
                const systemWrites = publications.filter(item => item.path === bank + 'Sys.sav');
                assert(systemWrites.length >= 1);
                assert.deepEqual(summary(systemWrites.at(-1)), system);
            }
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
    await pcServer?.close();
    await rm(profile, {recursive: true, force: true});
}
