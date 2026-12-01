// Editor-facing controls exercised in a fresh browser context with synthetic progress.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { zipMembers } from '../platform/web/save-zip.mjs';

export async function checkSaveManager(page) {
    const opener = page.locator('#manage-saves'), close = page.locator('#close-saves');
    const choose = page.locator('#choose-saves'), files = page.locator('#save-files');
    const apply = page.locator('#apply-import'), feedback = page.locator('#save-feedback');
    const progress = Buffer.alloc(0x80000 + 2 * 1000000 + 0x1000);
    progress[12345] = 57;
    const select = buffer => files.setInputFiles({name:'Sys.sav', mimeType:'application/octet-stream', buffer});
    const readProgress = () => page.evaluate(async () => {
        let dir = await navigator.storage.getDirectory();
        try {
            for (const name of ['wa2-main','Documents','Leaf','WHITE ALBUM2']) dir = await dir.getDirectoryHandle(name);
            const file = await (await dir.getFileHandle('Sys.sav')).getFile();
            return new Uint8Array(await file.slice(12345, 12346).arrayBuffer())[0];
        } catch (error) { if (error.name === 'NotFoundError') return null; throw error; }
    });
    const uploads = [];
    const observe = req => { if (req.method() !== 'GET' && req.method() !== 'HEAD') uploads.push(req.url()); };
    page.on('request', observe);
    try {
        await opener.click();
        await page.locator('#export-saves').click();
        await feedback.filter({hasText:'还没有本篇存档'}).waitFor();
        await select(progress);
        await page.locator('#save-review').waitFor();
        assert.equal(await apply.textContent(),'导入');
        assert.equal(await readProgress(),null);
        await page.locator('#cancel-import').click();
        assert.equal(await readProgress(),null);
        await select(progress);
        await apply.click();
        await feedback.filter({hasText:'已导入 1 个'}).waitFor();
        assert.equal(await readProgress(),57);

        const replacement = Buffer.from(progress);
        replacement[12345] = 91;
        await select(replacement);
        await page.getByRole('button',{name:'覆盖并导入'}).waitFor();
        assert.match(await page.locator('#save-summary').textContent(),/1 个会覆盖/);
        await close.click(); // Dismiss the review before confirming an overwrite.
        assert.equal(await readProgress(),57);
        await opener.click();
        await choose.waitFor();
        await page.waitForFunction(()=>!document.querySelector('#choose-saves').disabled);
        await select(replacement);
        await page.getByRole('button',{name:'覆盖并导入'}).click();
        await feedback.filter({hasText:'已导入 1 个'}).waitFor();
        assert.equal(await readProgress(),91);
        await select(Buffer.alloc(42));
        await feedback.filter({hasText:'不是受支持的本篇存档'}).waitFor();
        assert.equal(await readProgress(),91);

        const [download] = await Promise.all([page.waitForEvent('download'),page.locator('#export-saves').click()]);
        assert.match(download.suggestedFilename(), /^WHITE-ALBUM2-saves-.*\.zip$/);
        const zip = new Blob([await readFile(await download.path())]);
        const entries = await zipMembers(zip);
        assert.equal(entries.length,1);
        assert.equal(entries[0].name,'Documents/Leaf/WHITE ALBUM2/Sys.sav');
        assert.deepEqual(Buffer.from(await entries[0].read()),replacement);
        await feedback.filter({hasText:'备份已就绪'}).waitFor();
        await close.click();
        assert.equal(await opener.evaluate(el=>document.activeElement===el),true);
        assert.deepEqual(uploads,[]);
    } finally { page.off('request',observe); }
}
