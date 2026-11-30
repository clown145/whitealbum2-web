import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { localPakOrigin } from '../scripts/local_web_paks.mjs';

async function fixture(t, { includeArtwork = false } = {}) {
    const temp = await mkdtemp(join(tmpdir(), 'wa2-local-origin-'));
    const root = join(temp, 'copy');
    await mkdir(join(root, 'ic'), { recursive: true });
    const body = Buffer.from('abcdefghij');
    await writeFile(join(root, 'font.PAK'), body);
    await writeFile(join(root, 'ic', '有 空格.pak'), 'voice');
    await writeFile(join(root, 'empty.pak'), '');
    await writeFile(join(root, 'data.bin'), 'private');
    await writeFile(join(temp, 'outside.pak'), 'external');
    await mkdir(join(root, 'other'));
    await writeFile(join(root, 'other', 'unused.pak'), 'other directory');
    await symlink(join(temp, 'outside.pak'), join(root, 'excluded.pak'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    await mkdir(join(root, 'grp'));
    await writeFile(join(root, 'grp', 'menu.tga'), 'menu');
    await writeFile(join(root, 'grp', 'private.dat'), 'excluded');
    const origin = await localPakOrigin(root, { includeArtwork });
    const requests = [];
    const server = createServer(async (req, res) => {
        try {
            const { pathname } = new URL(req.url, 'http://localhost');
            if (!await origin.serve(req, res, pathname, data => requests.push(data)))
                res.writeHead(404).end();
        } catch (error) { res.destroy(error); }
    });
    await new Promise((ok, fail) => server.once('error', fail).listen(0, '127.0.0.1', ok));
    t.after(() => {
        const closed = new Promise(resolve => server.close(resolve));
        server.closeAllConnections();
        return closed;
    });
    const base = 'http://127.0.0.1:' + server.address().port + '/local/';
    return { temp, root, body, requests, base, get: (path, init) => fetch(base + path, init) };
}

test('exposes only selected root/IC PAKs with relative URLs and content SHA-256', async t => {
    const { get, body } = await fixture(t);
    const manifest = await (await get('manifest.json')).json();
    assert.equal(manifest.version, 1);
    assert.deepEqual(manifest.files.map(file => file.path), ['empty.pak', 'font.PAK', 'IC/有 空格.pak']);
    const font = manifest.files[1];
    assert.deepEqual(font, { path: 'font.PAK', url: './font.PAK', size: body.length,
        etag: '"' + createHash('sha256').update(body).digest('hex') + '"' });
    const ic = manifest.files[2];
    assert.equal(await (await get(ic.url)).text(), 'voice');
    for (const name of ['excluded.pak', 'other/unused.pak', 'data.bin', '%2e%2e%2foutside.pak', 'font.pak']) {
        assert.equal((await get(name)).status, 404, name);
    }
});

test('honors ranges, validators, suffixes, empty files and HEAD without sending extra bytes', async t => {
    const { get, body, requests } = await fixture(t);
    const etag = '"' + createHash('sha256').update(body).digest('hex') + '"';
    const partial = await get('font.PAK', { headers: { Range: 'bytes=2-4', 'If-Match': etag } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Range'), 'bytes 2-4/10');
    assert.equal(partial.headers.get('ETag'), etag);
    assert.equal(partial.headers.get('Content-Length'), '3');
    assert.equal(await partial.text(), 'cde');
    assert.deepEqual(requests.at(-1), { path: 'font.PAK', method: 'GET', status: 206,
        start: 2, endExclusive: 5, bytes: 3 });
    for (const [range, expected] of [['bytes=-3', 'hij'], ['bytes=8-', 'ij'], ['bytes=8-999', 'ij']]) {
        const result = await get('font.PAK', { headers: { Range: range } });
        assert.equal(result.status, 206);
        assert.equal(await result.text(), expected);
    }
    const head = await get('font.PAK', { method: 'HEAD', headers: { Range: 'bytes=2-4' } });
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('Content-Length'), '10');
    assert.equal(await head.text(), '');
    assert.equal((await get('font.PAK', { headers: { 'If-None-Match': 'W/' + etag } })).status, 304);
    assert.equal((await get('font.PAK', { headers: { 'If-Match': 'W/' + etag } })).status, 412);
    const fallback = await get('font.PAK', { headers: { Range: 'bytes=3-4', 'If-Range': '"expired"' } });
    assert.equal(fallback.status, 200);
    assert.equal(await fallback.text(), body.toString());
    for (const [name, size] of [['font.PAK', 10], ['empty.pak', 0]]) {
        const invalid = await get(name, { headers: { Range: 'bytes=999-' } });
        assert.equal(invalid.status, 416);
        assert.equal(invalid.headers.get('Content-Range'), 'bytes */' + size);
    }
    assert.equal((await get('font.PAK', { method: 'POST' })).status, 405);
});

test('refuses changed bytes, symlink substitutions and case-ambiguous inputs', async t => {
    const { get, root, temp } = await fixture(t);
    const file = join(root, 'font.PAK');
    const before = await stat(file);
    await writeFile(file, 'ABCDEFGHIJ');
    await utimes(file, before.atime, before.mtime);
    const stale = await get('font.PAK', { headers: { Range: 'bytes=1-2' } });
    assert.equal(stale.status, 409);
    assert.equal(stale.headers.get('ETag'), null);
    await rename(join(root, 'ic'), join(temp, 'moved'));
    await symlink(join(temp, 'moved'), join(root, 'ic'));
    assert.equal((await get('IC/' + encodeURIComponent('有 空格.pak'))).status, 409);
    await symlink(root, join(temp, 'alias'));
    await assert.rejects(localPakOrigin(join(temp, 'alias')));

    // Some supported volumes fold case themselves, so only assert ambiguity
    // rejection if the two names refer to distinct filesystem nodes.
    await writeFile(join(root, 'FONT.pak'), 'ambiguity');
    if ((await stat(file)).ino !== (await stat(join(root, 'FONT.pak'))).ino)
        await assert.rejects(localPakOrigin(root), /Ambiguous/);
});

test('game serves loose translated artwork from the selected copy', async t => {
    const { get } = await fixture(t, { includeArtwork: true });
    const manifest = await (await get('manifest.json')).json();
    assert.ok(manifest.files.some(entry => entry.path === 'grp/menu.tga'));
    const response = await get('grp/menu.tga', { headers: { Range: 'bytes=1-2' } });
    assert.equal(response.status, 206);
    assert.equal(await response.text(), 'en');
    assert.equal((await get('grp/private.dat')).status, 404);
});
