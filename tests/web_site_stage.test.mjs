import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { serveWebPak } from '../scripts/serve_web_pak.mjs';
import { stageWebSite, webVersion } from '../scripts/stage_web_site.mjs';

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');

test('stage and serve the synthetic launcher without game artifacts', async t => {
    const temp = await mkdtemp(join(tmpdir(), 'wa2-site-test-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const shell = join(temp, 'shell');
    await stageWebSite('shell', { output: shell });
    const shellHtml = await readFile(join(shell, 'index.html'), 'utf8');
    assert.ok(shellHtml.includes(`data-version="${webVersion}"`));
    assert.doesNotMatch(shellHtml, /src="\.\/title-(background|logo)\.webp"/);
    await assert.rejects(stat(join(shell, 'wa2-game.mjs')), { code: 'ENOENT' });

    const fixture = join(temp, 'fixture');
    await stageWebSite('fixture', { output: fixture });
    assert.match(await readFile(join(fixture, 'index.html'), 'utf8'), /src="\.\/title-background\.webp"/);
    await assert.rejects(stat(join(fixture, 'wa2-game.wasm')), { code: 'ENOENT' });
    const server = await serveWebPak(fixture, { fixture: true });
    try {
        for (const [name, mime] of [
            ['manifest.webmanifest', 'application/manifest+json'],
            ['app-icon.svg', 'image/svg+xml'],
            ['app-icon-192.png', 'image/png'],
            ['site-config.mjs', 'text/javascript; charset=utf-8'],
        ]) {
            const response = await fetch(`${server.url}/${name}`, { method: 'HEAD' });
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('content-type'), mime);
            assert.equal(response.headers.get('cross-origin-opener-policy'), 'same-origin');
            assert.equal(response.headers.get('cross-origin-embedder-policy'), 'require-corp');
        }
        const response = await fetch(`${server.url}/assets/manifest.json`);
        const manifest = await response.json();
        const range = await fetch(new URL(manifest.files[0].url, response.url), { headers: { range: 'bytes=0-0' } });
        assert.equal(range.status, 206);
        assert.equal(range.headers.get('content-range'), 'bytes 0-0/1');
        assert.equal((await range.arrayBuffer()).byteLength, 1);
    } finally {
        await server.close();
    }
});

test('fresh deploy publishes declared files and drops stale startup bundles', async t => {
    const temp = await mkdtemp(join(tmpdir(), 'wa2-deploy-test-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const wasmDir = join(temp, 'wasm');
    await mkdir(wasmDir);
    await writeFile(join(wasmDir, 'wa2-game.wasm'), Buffer.from('0061736d01000000', 'hex'));
    await writeFile(join(wasmDir, 'wa2-game.mjs'), 'export default () => {};\n');
    await writeFile(join(wasmDir, 'stray.mjs'), '// never staged\n');
    const resources = join(temp, 'resources');
    await mkdir(resources);
    const body = Buffer.from('synthetic resource');
    const digest = sha256(body);
    const file = { path: 'test.pak', size: body.length, etag: '"fixture"', localSha256: digest };
    await writeFile(join(resources, file.path), body);
    const startupProfile = join(temp, 'profile.json');
    const revisions = { manifestRevision: 'a'.repeat(40), assetRevision: 'b'.repeat(40) };
    await writeFile(startupProfile, JSON.stringify({
        version: 1, ...revisions, files: [{ ...file, ranges: [[0, body.length, digest]] }],
    }));
    const index = {
        version: 1, ...revisions, files: [file], bundles: [{ sha256: digest, size: body.length, spans: [[0, 0, body.length]] }],
    };
    const siteConfig = join(temp, 'site-config.mjs');
    const indexHash = sha256(JSON.stringify(index) + '\n');
    const writeConfig = (hash, hub) => writeFile(siteConfig, `export const siteConfig = ${JSON.stringify({
        cloudSave: false, startup: { ...revisions, indexHash: hash, hub },
    })};\n`);
    await writeConfig(indexHash);

    const output = join(temp, 'deploy');
    const staging = { output, wasmDir, siteConfig, startupResources: resources, startupProfile };
    await stageWebSite('deploy', staging);
    const rules = await readFile(join(output, '.assetsignore'), 'utf8');
    assert.ok(rules.includes('!site-config.mjs\n'));
    assert.ok(rules.includes('!wa2-game.wasm\n'));
    assert.ok(rules.includes(`!startup/${digest}.bin\n`));
    assert.ok(!rules.includes('startup/*.bin'));
    assert.deepEqual(await readdir(join(output, 'startup')), [`${digest}.bin`, 'index.json']);
    await assert.rejects(stat(join(output, 'stray.mjs')), { code: 'ENOENT' });
    await assert.rejects(stat(join(output, 'title-background.webp')), { code: 'ENOENT' });

    await writeConfig(indexHash, 'https://example.invalid/');
    await assert.rejects(stageWebSite('deploy', staging), /Invalid startup bundle profile/);
    await writeConfig('0'.repeat(64));
    await assert.rejects(stageWebSite('deploy', staging), /does not match site-config/);
    assert.equal(sha256(await readFile(join(output, 'startup/index.json'))), indexHash);

    await stageWebSite('deploy', { output, wasmDir });
    await assert.rejects(stat(join(output, 'startup')), { code: 'ENOENT' });
    assert.ok(!(await readFile(join(output, '.assetsignore'), 'utf8')).includes('startup/'));
});

test('deploy stages pre-compressed gzip startup bundles and exposes them in .assetsignore', async t => {
    const temp = await mkdtemp(join(tmpdir(), 'wa2-deploy-gz-test-'));
    t.after(() => rm(temp, { recursive: true, force: true }));
    const wasmDir = join(temp, 'wasm');
    await mkdir(wasmDir);
    await writeFile(join(wasmDir, 'wa2-game.wasm'), Buffer.from('0061736d01000000', 'hex'));
    await writeFile(join(wasmDir, 'wa2-game.mjs'), 'export default () => {};\n');
    const resources = join(temp, 'resources');
    await mkdir(resources);
    const body = Buffer.alloc(64 * 1024, 0x41);
    const digest = sha256(body);
    const file = { path: 'font.pak', size: body.length, etag: '"font-gz"', localSha256: digest };
    await writeFile(join(resources, file.path), body);
    const startupProfile = join(temp, 'profile.json');
    const revisions = { manifestRevision: 'c'.repeat(40), assetRevision: 'd'.repeat(40) };
    await writeFile(startupProfile, JSON.stringify({
        version: 1, ...revisions, files: [{ ...file, ranges: [[0, body.length, digest]] }],
    }));
    const preview = join(temp, 'preview');
    const { execFileSync } = await import('node:child_process');
    execFileSync('python3', ['scripts/build_web_startup.py', '--resources', resources, '--profile', startupProfile, '--output', preview]);
    const indexHash = sha256(await readFile(join(preview, 'index.json')));
    const siteConfig = join(temp, 'site-config.mjs');
    await writeFile(siteConfig, `export const siteConfig = ${JSON.stringify({
        cloudSave: false, startup: { ...revisions, indexHash },
    })};\n`);
    const output = join(temp, 'deploy');
    await stageWebSite('deploy', { output, wasmDir, siteConfig, startupResources: resources, startupProfile });
    const rules = await readFile(join(output, '.assetsignore'), 'utf8');
    assert.ok(rules.includes(`!startup/${digest}.bin.gz\n`));
    assert.deepEqual(await readdir(join(output, 'startup')), [`${digest}.bin.gz`, 'index.json']);
});
