// End-to-end component test. No game executable, original assets, screen access
// or UI automation is involved. Assertions use worker replies and HTTP ranges.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { cp, mkdtemp, open, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { demoArchive, demoMedia, serveWebPak } from "../scripts/serve_web_pak.mjs";

const requireDeps = createRequire(resolve("build/web-test-deps/package.json"));
const { chromium } = requireDeps("playwright-core");
const digest = data => createHash("sha256").update(data).digest("hex");

async function connectReader(page, manifestUrl, expectedCount) {
    await page.evaluate(() => {
        let sequence = 0;
        const pending = new Map();
        const worker = new Worker("/worker.mjs", { type: "module" });
        globalThis.stopPakTest = () => worker.terminate();
        worker.onmessage = ({ data }) => {
            const entry = pending.get(data.id);
            if (!entry) return;
            pending.delete(data.id);
            if (data.ok) entry.resolve(data.result);
            else entry.reject(new Error(data.error));
        };
        worker.onerror = event => {
            for (const entry of pending.values()) entry.reject(new Error(event.message));
            pending.clear();
        };
        globalThis.pakRequest = message => new Promise((resolve, reject) => {
            const id = ++sequence;
            const timer = setTimeout(() => { pending.delete(id); reject(Error("Reader timed out: " + message.op)); }, 30000);
            pending.set(id, { resolve: x => { clearTimeout(timer); resolve(x); },
                reject: e => { clearTimeout(timer); reject(e); } });
            worker.postMessage({ ...message, id });
        });
    });
    const request = message => page.evaluate(input => globalThis.pakRequest(input), message);
    const { files } = await request({ op: "init", manifestUrl });
    if (expectedCount !== undefined) assert.equal(files.length, expectedCount);
    return request;
}

async function checkArchive(request, trace, path, fixture) {
    const before = (await trace()).length;
    const opened = await request({ op: "open", path });
    assert.equal(opened.count, 2);
    const { members } = await request({ op: "list", start: 0, limit: 2 });
    const index = members.find(member => member.name === "intro.txt").index;
    const directory = (await trace()).slice(before);
    let cursor = 0;
    for (const read of directory) {
        assert.equal(read.path, path);
        assert.equal(read.status, 206);
        assert.equal(read.start, cursor);
        cursor = read.endExclusive;
    }
    assert.equal(cursor, fixture.directoryEnd);
    const expected = { index, bytes: fixture.decoded.length, sha256: digest(fixture.decoded) };
    assert.deepEqual(await request({ op: "read", index }), expected);
    const reads = (await trace()).slice(before + directory.length);
    cursor = fixture.memberOffset;
    for (const read of reads) {
        assert.equal(read.path, path);
        assert.equal(read.status, 206);
        assert.equal(read.start, cursor);
        cursor = read.endExclusive;
    }
    assert.equal(cursor, fixture.memberOffset + fixture.storedSize);
    const after = (await trace()).length;
    assert.deepEqual(await request({ op: "read", index }), expected);
    assert.equal((await trace()).length, after);
    console.log(`${path}: ${fixture.bytes.length} bytes total, directory ${fixture.directoryEnd}, selected member ${fixture.storedSize}, repeat 0`);
}

async function checkMedia(request, trace, path, size, readLocal) {
    const before = (await trace()).length;
    assert.deepEqual(await request({ op: "open", path }), { path, kind: "media", size, count: 0 });
    const length = Math.min(65536, Math.floor(size / 2));
    for (const offset of [0, size - length]) {
        const expected = { offset, bytes: length, sha256: digest(await readLocal(offset, length)) };
        assert.deepEqual(await request({ op: "readRange", offset, length }), expected);
        const count = (await trace()).length;
        assert.deepEqual(await request({ op: "readRange", offset, length }), expected);
        assert.equal((await trace()).length, count);
    }
    const reads = (await trace()).slice(before);
    let fetched = 0;
    for (const read of reads) {
        assert.equal(read.path, path);
        assert.equal(read.status, 206);
        assert(read.endExclusive <= length || read.start >= size - length, "Unselected media bytes were fetched");
        fetched += read.endExclusive - read.start;
    }
    assert.equal(fetched, 2 * length);
    return fetched;
}

const buildSite = resolve(process.argv[2] ?? "build/web-pak/site");
const testSite = await mkdtemp(join(tmpdir(), "wa2-web-pak-"));
let browser, server;
try {
    await cp(buildSite, testSite, { recursive: true });
    await cp(join(dirname(buildSite), "fd-check"), testSite, { recursive: true });
    const localRoot = process.argv[3];
    const observed = [];
    server = await serveWebPak(testSite, { onRequest: item => observed.push(item), localRoot });
    const manifest = server.url + "/demo/manifest.json";
    const trace = async () => observed;
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_BIN || undefined });
    const page = await browser.newPage();
    page.on("pageerror", error => console.error(error));
    // A same-origin document with the real server headers and no auto-start UI.
    await page.goto(manifest);
    assert.equal(await page.evaluate(() => globalThis.crossOriginIsolated), true);
    const request = await connectReader(page, manifest, 3);
    assert.equal(observed.length, 0, "manifest lookup fetched a PAK payload");
    await checkArchive(request, trace, "demo.pak", demoArchive(true));
    await checkArchive(request, trace, "IC/demo-lac.pak", demoArchive(false));
    const media = demoMedia();
    await checkMedia(request, trace, "test-movie.pak", media.length,
        (start, length) => media.subarray(start, start + length));
    await assert.rejects(() => request({ op: "readRange", offset: -1, length: 1 }));
    await assert.rejects(() => request({ op: "readRange", offset: media.length, length: 1 }));
    await assert.rejects(() => request({ op: "readRange", offset: 0, length: 256 * 1024 + 1 }));
    const count = observed.length;
    assert.deepEqual(await request({ op: "stats" }), {
        networkRequests: count, networkBytes: observed.reduce((n, event) => n + event.endExclusive - event.start, 0)
    });
    await request({ op: "close" });
    await page.evaluate(() => globalThis.stopPakTest());
    await page.reload();
    const warm = await connectReader(page, manifest, 3);
    await warm({ op: "open", path: "demo.pak" });
    await warm({ op: "read", index: 0 });
    assert.equal(observed.length, count, "a new Worker fetched previously persisted data");
    await warm({ op: "close" });
    console.log("New Worker after reload: 0 additional PAK bytes");

    const fixture = demoArchive(true).bytes;
    const reply = await page.evaluate(args => new Promise((resolve, reject) => {
        const worker = new Worker("/web_pak_fd_worker.mjs", { type: "module" });
        const timer = setTimeout(() => { worker.terminate(); reject(Error("fd test timeout")); }, 30000);
        worker.onmessage = ({ data }) => { clearTimeout(timer); worker.terminate(); resolve(data); };
        worker.onerror = event => { clearTimeout(timer); worker.terminate(); reject(Error(event.message)); };
        worker.postMessage(args);
    }), { manifestUrl: manifest, path: "demo.pak", size: fixture.length, first: fixture[0], last: fixture.at(-1) });
    assert.equal(reply.ok, true, reply.error);
    console.log("Native libc read/seek/fstat/pread/stdio/EOF and read-only checks passed");

    const { checkLargeFd } = await import("./web_large_fd.mjs");
    await checkLargeFd(page);

    if (localRoot) {
        const { checkCopiedPaks } = await import("./web_copied_paks.mjs");
        const copied = await connectReader(page, server.url + "/local/manifest.json");
        const args = process.argv.slice(4);
        const mediaStart = args.indexOf("--media");
        const paths = mediaStart < 0 ? args : args.slice(0, mediaStart);
        const mediaPaths = mediaStart < 0 ? [] : args.slice(mediaStart + 1);
        assert(paths.length, "Pass copied archive path(s) to test after the resource root");
        await checkCopiedPaks(copied, trace, localRoot, resolve("build/web-pak-reference"), paths);
        let mediaBytes = 0;
        for (const path of mediaPaths) {
            if (!/^(?:IC\/)?[a-zA-Z0-9_.-]+\.pak$/i.test(path)) throw Error("Invalid copied media path");
            const file = await open(join(localRoot, path), "r");
            try {
                mediaBytes += await checkMedia(copied, trace, path, (await file.stat()).size, async (offset, length) => {
                    const result = Buffer.alloc(length);
                    const { bytesRead } = await file.read(result, 0, length, offset);
                    assert.equal(bytesRead, length);
                    return result;
                });
            } finally { await file.close(); }
        }
        if (mediaPaths.length) console.log("Copied media header/tail comparisons", { files: mediaPaths.length, mediaBytes });
        await copied({ op: "close" });
    }
    // Observe the viewer's normal startup through its Worker protocol only.
    const homepage = await browser.newPage();
    await homepage.addInitScript(() => {
        globalThis.viewerCheck = {};
        const NativeWorker = globalThis.Worker;
        globalThis.Worker = class extends NativeWorker {
            constructor(...args) {
                super(...args);
                this.addEventListener("message", ({ data }) => {
                    if (!data.ok) globalThis.viewerCheck.error = data.error;
                    else if (data.result?.path) globalThis.viewerCheck.path = data.result.path;
                    else if (data.result?.members) globalThis.viewerCheck.listed = true;
                    else if (data.result?.networkBytes > 0) globalThis.viewerCheck.counted = true;
                });
            }
        };
    });
    const initialRequests = observed.length;
    await homepage.goto(server.url);
    await homepage.waitForFunction(() => viewerCheck.error || (viewerCheck.listed && viewerCheck.counted));
    const startup = await homepage.evaluate(() => viewerCheck);
    assert.equal(startup.error, undefined);
    assert(startup.path);
    assert(observed.slice(initialRequests).every(event => event.path === startup.path && event.status === 206));
    console.log("Viewer root loaded its configured manifest and listed", startup.path);
} finally {
    try { await browser?.close(); } finally {
        try { await server?.close(); } finally { await rm(testSite, { recursive: true, force: true }); }
    }
}
