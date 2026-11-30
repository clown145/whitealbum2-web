import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const project = fileURLToPath(new URL('../', import.meta.url));

function checkRange(events, path, start, end) {
    let at = start;
    for (const event of [...events].sort((a, b) => a.start - b.start)) {
        assert.equal(event.path, path, 'Unexpected PAK fetched');
        assert.equal(event.status, 206, 'Expected HTTP Partial Content');
        assert.equal(event.start, at, 'Unrequested, overlapping, or missing bytes');
        assert.ok(Number.isSafeInteger(event.endExclusive) && event.endExclusive > at && event.endExclusive <= end);
        at = event.endExclusive;
    }
    assert.equal(at, end, 'HTTP ranges must cover exactly the native reader extent');
    return end - start;
}

function displayName(hex) {
    let text = '';
    for (const byte of Buffer.from(hex, 'hex')) {
        if (byte === 92) text += '\\\\';
        else if (byte >= 32 && byte <= 126) text += String.fromCharCode(byte);
        else text += '\\x' + byte.toString(16).padStart(2, '0');
    }
    return text;
}

// A fresh initialized reader and cold cache let the HTTP observations serve
// as the independent bound on bytes needed by the browser.
export async function checkCopiedPaks(request, trace, root, referenceBinary, paths) {
    assert.ok(paths.length > 0 && paths.length === new Set(paths).size, 'Expected distinct copied PAKs');
    const { stdout } = await execute(resolve(referenceBinary), [resolve(root), ...paths], {
        cwd: project, timeout: 120_000, maxBuffer: 8 * 1024 * 1024,
    });
    const references = JSON.parse(stdout);
    assert.deepEqual(references.map(item => item.path), paths);
    const totals = { archives: 0, compressed: 0, archiveBytes: 0, directoryBytes: 0,
        storedBytesRead: 0, decodedBytes: 0, requests: 0, repeatBytes: 0 };
    for (const ref of references) {
        const before = (await trace()).length;
        const opened = await request({ op: 'open', path: ref.path });
        assert.deepEqual(opened, { path: ref.path, count: ref.count });
        const listing = await request({ op: 'list', start: ref.index, limit: 1 });
        assert.deepEqual(listing, { count: ref.count, members: [{ index: ref.index,
            name: displayName(ref.nameHex), storedSize: ref.storedSize, compressed: ref.compressed }] });
        const afterDirectory = await trace();
        const payloadFrom = afterDirectory.length;
        totals.directoryBytes += checkRange(afterDirectory.slice(before), ref.path, 0, ref.directoryEnd);
        const expected = { index: ref.index, bytes: ref.bytes, sha256: ref.sha256 };
        assert.deepEqual(await request({ op: 'read', index: ref.index }), expected);
        const afterPayload = await trace();
        const repeatFrom = afterPayload.length;
        totals.storedBytesRead += checkRange(afterPayload.slice(payloadFrom), ref.path, ref.start, ref.endExclusive);
        assert.ok(ref.directoryEnd + ref.endExclusive - ref.start < ref.size, 'Sample fetched the whole PAK');
        assert.deepEqual(await request({ op: 'read', index: ref.index }), expected);
        assert.equal((await trace()).length, repeatFrom, 'Repeat read fetched additional bytes');
        totals.archives++;
        totals.compressed += Number(ref.compressed);
        totals.archiveBytes += ref.size;
        totals.decodedBytes += ref.bytes;
        totals.requests += repeatFrom - before;
    }
    console.log('Copied PAK native/browser comparison', totals);
    return totals;
}
