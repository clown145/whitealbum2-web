// Two independent browser profiles and a synthetic account on a local Worker.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { packSaves } from '../platform/web/save-zip.mjs';

const url = new URL(process.argv[2] ?? 'http://127.0.0.1:8791');
assert.ok(['127.0.0.1','localhost'].includes(url.hostname), 'Use a disposable local Worker');
const {chromium,webkit} = createRequire(resolve('build/web-test-deps/package.json'))('playwright-core');
const browser = process.env.WEBKIT === '1' ? await webkit.launch() : await chromium.launch({
    headless:true, executablePath:process.env.CHROME_BIN || undefined
});
const profiles = [await browser.newContext({locale:'zh-CN'}), await browser.newContext({locale:'zh-CN'})];
const bank = 'WHITE ALBUM2', introductory = bank + ' -introductory chapter-', closing = bank + ' -closing chapter-';

async function start(context) {
    const page = await context.newPage();
    await page.route('**/assets/**', route => route.abort());
    await page.goto(url.href);
    return page;
}

async function login(page) {
    await page.locator('#manage-saves').click();
    await page.locator('#cloud-username').fill('fixture');
    await page.locator('#cloud-password').fill('Fixture test password only');
    await page.locator('#cloud-auth-submit').click();
    await page.locator('#cloud-sync').waitFor();
    assert.match(await page.locator('#cloud-user').textContent(), /^fixture$/);
    assert.equal(await page.locator('#cloud-auto-enabled').isChecked(), true);
    await page.locator('#cloud-auto-enabled').uncheck();
}

function systemSave(value) {
    const bytes = Buffer.alloc(0x80000);
    bytes[2] = value;
    return bytes;
}

function manualSave(value) {
    const script = 0x134d4, frames = 12 + 0xd190;
    const bytes = Buffer.alloc(script + frames + 8);
    bytes.writeUInt32LE(2,0);
    bytes.writeUInt16LE(2026,8);
    bytes.writeUInt16LE(1,10);
    bytes.writeUInt16LE(1,14);
    bytes[88] = value;
    bytes.writeUInt32LE(0x30302e31,script);
    bytes.writeUInt32LE(frames,script + 8);
    bytes.writeUInt32LE(8,script + frames);
    return bytes;
}

const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const savePath = (name, directory = bank) => `Documents/Leaf/${directory}/${name}`;

async function importFile(page, path, bytes) {
    const blob = packSaves([{path,bytes}]);
    await page.locator('#save-files').setInputFiles({name:'fixture.zip',mimeType:'application/zip',buffer:Buffer.from(await blob.arrayBuffer())});
    await page.locator('#apply-import').click();
    await page.locator('#save-feedback').filter({hasText:'已导入 1 个'}).waitFor();
    await until(() => page.locator('#choose-saves').isEnabled(),'import queue');
}

async function importSave(page, directory, value) {
    await importFile(page,savePath('Sys.sav',directory),systemSave(value));
}

async function readCloud(page, path) {
    return page.evaluate(async path => {
        const session = await (await fetch('/api/cloud-save/v1/auth/session')).json();
        const reply = await fetch('/api/cloud-save/v1' + path,{headers:{'X-WA2-Cloud-Account':session.userId}});
        if (!reply.ok) throw new Error(`Could not read cloud fixture ${path}: ${reply.status}`);
        return reply.json();
    },path);
}

async function waitForCloudSave(page, path, bytes) {
    const hash = digest(bytes);
    await until(async () => (await readCloud(page,'/repository')).head?.entries.some(entry => entry.path === path && entry.hash === hash),path);
}

async function until(predicate, label) {
    const end = Date.now() + 12000;
    do {
        if (await predicate()) return;
        await delay(100);
    } while (Date.now() < end);
    throw new Error('Timed out waiting for ' + label);
}

async function sync(page, confirmation = false) {
    await page.locator('#cloud-sync').click();
    if (confirmation) await page.locator('#cloud-apply').click();
    await page.locator('#cloud-feedback').filter({hasText:'存档已同步'}).waitFor();
}

async function restore(page, oldest = false) {
    await page.locator('#cloud-history').click();
    const versions = page.locator('#cloud-version-list button');
    await (oldest ? versions.last() : versions.first()).click();
    await page.locator('#cloud-review').waitFor();
    await page.locator('#cloud-apply').click();
    await page.locator('#cloud-feedback').filter({hasText:'已恢复该版本'}).waitFor();
}

async function savedValue(page, directory) {
    return page.evaluate(async directory => {
        try {
            let home = await navigator.storage.getDirectory();
            const path = ['Documents','Leaf',directory];
            for (const part of ['wa2-main', ...(directory === 'WHITE ALBUM2' ? path : path.map(part => part.toLowerCase()))]) {
                home = await home.getDirectoryHandle(part);
            }
            const file = await (await home.getFileHandle(directory === 'WHITE ALBUM2' ? 'Sys.sav' : 'sys.sav')).getFile();
            return new Uint8Array(await file.slice(2,3).arrayBuffer())[0];
        } catch (error) {
            if (error.name === 'NotFoundError') return null;
            throw error;
        }
    }, directory);
}

try {
    const [a,b] = await Promise.all(profiles.map(start));
    await login(a);
    await a.locator('#cloud-usage').filter({hasText:/^0 \/ 16 MiB$/}).waitFor();
    await importSave(a, bank, 21);
    await sync(a, true);
    await login(b);
    await sync(b);
    assert.equal(await savedValue(b, bank), 21);

    await importSave(a, introductory, 41);
    await importSave(b, closing, 52);
    await sync(a);
    await sync(b);
    assert.equal(await savedValue(b, introductory), 41);
    await sync(a);
    assert.equal(await savedValue(a, closing), 52);

    await importSave(a, bank, 81);
    await importSave(b, bank, 92);
    await sync(a);
    await b.locator('#cloud-sync').click();
    await b.locator('#cloud-review').waitFor();
    assert.equal(await savedValue(b, bank), 92);
    assert.equal(await b.locator('#cloud-apply').isDisabled(), true);
    await b.getByRole('radio',{name:'保留浏览器版'}).check();
    await b.locator('#cloud-apply').click();
    await b.locator('#cloud-feedback').filter({hasText:'存档已同步'}).waitFor();
    await sync(a);
    assert.equal(await savedValue(a, bank), 92);

    await restore(a, true);
    assert.equal(await savedValue(a, bank), 21);
    assert.equal(await savedValue(a, introductory), null);
    assert.match(await a.locator('#cloud-usage').textContent(), /\/ 16 MiB$/);
    await sync(b);
    assert.equal(await savedValue(b, bank), 21);
    assert.equal(await savedValue(b, closing), null);

    await importSave(a, bank, 61);
    const publish = '**/api/cloud-save/v1/commits';
    await a.route(publish, async route => {
        const remote = await route.fetch();
        assert.equal(remote.ok(), true);
        await route.abort();
    });
    await a.locator('#cloud-sync').click();
    await a.locator('#cloud-feedback').filter({hasText:'暂时无法连接云存档'}).waitFor();
    await a.unroute(publish);
    await sync(b);
    assert.equal(await savedValue(b, bank), 61);
    await restore(b);
    assert.equal(await savedValue(b, bank), 21);
    await sync(a);
    assert.equal(await savedValue(a, bank), 21);
    console.log('Two local profiles passed independent login, import, upload, pull, disjoint merge, conflict, history restore, and retry after an interrupted commit.');

    await a.locator('#cloud-auto-enabled').check();
    await b.locator('#cloud-auto-enabled').check();
    const baseline = (await readCloud(a,'/history')).commits.length;
    const normal = savePath('save_01.sav'), quick = savePath('save_Q.sav'), system = savePath('Sys.sav');
    await importFile(a,normal,manualSave(1));
    await importFile(a,normal,manualSave(2));
    await importFile(a,quick,manualSave(3));
    await waitForCloudSave(a,quick,manualSave(3));
    const recent = (await readCloud(a,'/history')).commits;
    assert.equal(recent.length,baseline+3);
    const first = await readCloud(a,'/commits/'+recent[2].id);
    const second = await readCloud(a,'/commits/'+recent[1].id);
    assert.equal(first.entries.find(entry => entry.path === normal).hash,digest(manualSave(1)));
    assert.equal(second.entries.find(entry => entry.path === normal).hash,digest(manualSave(2)));

    await a.clock.install();
    await importSave(a,bank,111);
    await a.clock.fastForward(120000);
    await importSave(a,bank,112);
    await a.clock.fastForward(120000);
    await importSave(a,bank,113);
    assert.equal((await readCloud(a,'/history')).commits.length,recent.length);
    await a.clock.fastForward(61000);
    await waitForCloudSave(a,system,systemSave(113));
    assert.equal((await readCloud(a,'/history')).commits.length,recent.length+1);

    await importSave(a,bank,114);
    await sync(a);
    await waitForCloudSave(a,system,systemSave(114));
    await importSave(a,bank,115);
    await a.evaluate(async () => {
        const {createAutomaticCloudSync} = await import('/cloud-save-auto.mjs');
        await createAutomaticCloudSync().normalExit();
    });
    await a.reload();
    await waitForCloudSave(a,system,systemSave(115));

    await b.locator('#close-saves').click();
    await b.reload();
    await until(async () => await savedValue(b,bank) === 115,'automatic pull in second browser');
    console.log('Automatic sync passed default enablement, distinct successive commits, quick save, fixed Sys deadline, immediate flush, clean-exit reload, and safe automatic pull.');

    await a.locator('#manage-saves').click();
    await b.locator('#manage-saves').click();
    await a.locator('#cloud-sync').waitFor();
    await b.locator('#cloud-sync').waitFor();
    const repositoryRoute = '**/api/cloud-save/v1/repository';
    await a.route(repositoryRoute, route => route.abort());
    await importFile(a,normal,manualSave(10));
    await importFile(a,normal,manualSave(11));
    await importFile(b,normal,manualSave(12));
    await waitForCloudSave(b,normal,manualSave(12));
    const conflictHead = (await readCloud(b,'/repository')).head.id;
    await a.unroute(repositoryRoute);
    await a.locator('#cloud-sync').click();
    await a.locator('#cloud-review').waitFor();
    await a.getByRole('radio',{name:'保留云端版'}).check();
    await a.locator('#cloud-apply').click();
    await a.locator('#cloud-feedback').filter({hasText:'存档已同步'}).waitFor();
    const history = (await readCloud(a,'/history')).commits;
    assert.equal((await readCloud(a,'/repository')).head.id,conflictHead);
    const archives = await Promise.all(history.slice(0,2).map(({id}) => readCloud(a,'/commits/'+id)));
    assert.deepEqual(archives.map(archive => archive.entries.find(entry => entry.path === normal).hash),
        [digest(manualSave(11)),digest(manualSave(10))]);
    console.log('Explicit cloud conflict resolution kept both queued local versions in history without replacing HEAD.');
} finally {
    await browser.close();
}
