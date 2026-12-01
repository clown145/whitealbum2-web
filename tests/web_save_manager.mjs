// Editor-facing controls exercised in a fresh browser context with synthetic progress.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { packSaves, zipMembers } from '../platform/web/save-zip.mjs';

export async function checkSaveManager(page) {
    const opener = page.locator('#manage-saves'), close = page.locator('#close-saves');
    const choose = page.locator('#choose-saves'), files = page.locator('#save-files');
    const apply = page.locator('#apply-import'), feedback = page.locator('#save-feedback');
    const dropzone = page.locator('#save-dropzone'), badge = page.locator('#save-paths .save-badge');
    const progress = Buffer.alloc(0x80000 + 2 * 1000000 + 0x1000);
    progress[12345] = 57;
    const select = buffer => files.setInputFiles({name:'Sys.sav', mimeType:'application/octet-stream', buffer});
    const drop = (name, data, mimeType) => dropzone.evaluate((zone, {name, data, mimeType}) => {
        const transfer = new DataTransfer();
        const bytes = typeof data === 'number' ? new Uint8Array(data) : Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
        transfer.items.add(new File([bytes], name, {type:mimeType}));
        const fire = (type, target = zone) => target.dispatchEvent(new DragEvent(type, {
            bubbles:true, cancelable:true, dataTransfer:transfer,
        }));
        const nested = zone.querySelector('h3');
        fire('dragenter');
        const highlighted = zone.hasAttribute('data-dragging');
        fire('dragenter', nested);
        fire('dragleave');
        const stillHighlighted = zone.hasAttribute('data-dragging');
        fire('dragleave', nested);
        const cleared = !zone.hasAttribute('data-dragging');
        fire('dragenter', nested);
        const allowed = !fire('dragover', nested);
        const preventedNavigation = !fire('drop', nested);
        return { highlighted, stillHighlighted, cleared, allowed, preventedNavigation, released:!zone.hasAttribute('data-dragging') };
    }, {name, data, mimeType});
    const expectedDrop = {
        highlighted:true, stillHighlighted:true, cleared:true, allowed:true, preventedNavigation:true, released:true,
    };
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
        assert.deepEqual(await drop('Sys.sav', progress.length, 'application/octet-stream'), expectedDrop);
        await page.locator('#save-review').waitFor();
        assert.equal(await badge.textContent(), '新增');
        assert.equal(await badge.getAttribute('data-replace'), null);
        assert.equal(await readProgress(), null);
        await page.locator('#cancel-import').click();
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
        const archive = packSaves([{path:'Documents/Leaf/WHITE ALBUM2/Sys.sav', bytes:replacement}]);
        const zipData = Buffer.from(await archive.arrayBuffer()).toString('base64');
        assert.deepEqual(await drop('backup.zip', zipData, 'application/zip'), expectedDrop);
        await page.locator('#save-review').waitFor();
        assert.equal(await badge.textContent(), '覆盖');
        assert.equal(await badge.getAttribute('data-replace'), '');
        assert.equal(await readProgress(), 57);
        await page.locator('#cancel-import').click();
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
        assert.equal(await feedback.getAttribute('data-error'), '');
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
