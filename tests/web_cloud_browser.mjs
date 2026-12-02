// Two independent browser profiles and a synthetic account on a local Worker.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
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
}

async function importSave(page, directory, value) {
    const bytes = Buffer.alloc(0x80000);
    bytes[2] = value;
    const blob = packSaves([{path:`Documents/Leaf/${directory}/Sys.sav`,bytes}]);
    await page.locator('#save-files').setInputFiles({name:'fixture.zip',mimeType:'application/zip',buffer:Buffer.from(await blob.arrayBuffer())});
    await page.locator('#apply-import').click();
    await page.locator('#save-feedback').filter({hasText:'已导入 1 个'}).waitFor();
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
} finally {
    await browser.close();
}
