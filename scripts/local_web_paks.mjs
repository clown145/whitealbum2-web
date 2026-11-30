import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const prefix = '/local/';
const blockSize = 256 * 1024;
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function sameNode(a, b) {
    return a.dev === b.dev && a.ino === b.ino;
}
function sameFile(a, b) {
    return sameNode(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}
async function checkDirectory(path, expected) {
    const current = await lstat(path, { bigint: true });
    if (!current.isDirectory() || (expected && !sameNode(current, expected)) || await realpath(path) !== path)
        throw new Error('The local PAK directory changed or is a symbolic link');
    return current;
}

async function exactBlock(handle, buffer, offset) {
    let done = 0;
    while (done < buffer.length) {
        const { bytesRead } = await handle.read(buffer, done, buffer.length - done, offset + done);
        if (!bytesRead) throw new Error('The local PAK was truncated');
        done += bytesRead;
    }
}
function digest(bytes) { return createHash('sha256').update(bytes).digest(); }

async function indexFile(directory, directoryStat, name, path) {
    await checkDirectory(directory, directoryStat);
    const filename = join(directory, name);
    const prior = await lstat(filename, { bigint: true });
    if (!prior.isFile()) throw new Error('Expected a regular PAK: ' + path);
    const handle = await open(filename, readFlags);
    try {
        await checkDirectory(directory, directoryStat);
        const initial = await handle.stat({ bigint: true });
        if (!initial.isFile() || !sameFile(initial, prior) || initial.size > BigInt(Number.MAX_SAFE_INTEGER))
            throw new Error('The local PAK is too large or changed while opening: ' + path);
        const size = Number(initial.size);
        const blocks = [];
        const hash = createHash('sha256');
        const buffer = Buffer.allocUnsafe(Math.min(size, blockSize));
        for (let offset = 0; offset < size; offset += blockSize) {
            const block = buffer.subarray(0, Math.min(blockSize, size - offset));
            await exactBlock(handle, block, offset);
            hash.update(block);
            blocks.push(digest(block));
        }
        if (!sameFile(initial, await handle.stat({ bigint: true })))
            throw new Error('The local PAK changed during indexing: ' + path);
        const url = './' + path.split('/').map(encodeURIComponent).join('/');
        const entry = { path, url, size, etag: '"' + hash.digest('hex') + '"' };
        return { filename, directory, directoryStat, initial, blocks, entry };
    } finally {
        await handle.close();
    }
}

// Take an immutable manifest snapshot. Check each block before streaming its
// requested slice, so an in-place write racing an open descriptor can never
// publish different bytes with the manifest's strong ETag.
async function* slices(handle, file, start, end) {
    const { size } = file.entry;
    for (let offset = Math.floor(start / blockSize) * blockSize; offset < end; offset += blockSize) {
        const buffer = Buffer.allocUnsafe(Math.min(blockSize, size - offset));
        await exactBlock(handle, buffer, offset);
        if (!digest(buffer).equals(file.blocks[offset / blockSize]))
            throw new Error('The local PAK changed during the response');
        yield buffer.subarray(Math.max(0, start - offset), Math.min(end - offset, buffer.length));
    }
}

function parseRange(value, size) {
    const match = /^bytes=(\d*)-(\d*)$/i.exec(value);
    if (!match || (!match[1] && !match[2]) || !size) return null;
    const length = BigInt(size);
    if (!match[1]) {
        const suffix = BigInt(match[2]);
        return suffix > 0n ? [Number(suffix >= length ? 0n : length - suffix), size] : null;
    }
    const start = BigInt(match[1]);
    const end = match[2] ? BigInt(match[2]) + 1n : length;
    if (start >= length || end <= start) return null;
    return [Number(start), Number(end < length ? end : length)];
}

function matchesTag(header, etag, weak = false) {
    return header === '*' || header.split(',').some(part => {
        const tag = part.trim();
        return tag === etag || (weak && tag === 'W/' + etag);
    });
}

function finish(res, code, headers = {}) {
    res.writeHead(code, headers);
    res.end();
}

export async function localPakOrigin(root, { includeArtwork = false } = {}) {
    // The parent path may have a normal OS alias (e.g. /var on macOS). The
    // user-selected leaf itself, IC and the exposed files must be real nodes.
    const selected = resolve(root);
    if (!(await lstat(selected)).isDirectory()) throw new Error('Select a copied local PAK directory');
    const base = await realpath(selected);
    const rootStat = await checkDirectory(base);
    const entries = await readdir(base, { withFileTypes: true });
    const ic = entries.filter(item => item.isDirectory() && item.name.toLowerCase() === 'ic');
    if (ic.length > 1) throw new Error('Ambiguous IC directories in local PAK copy');
    const directories = [[base, rootStat, '', entries]];
    if (ic.length) {
        const dir = join(base, ic[0].name);
        directories.push([dir, await checkDirectory(dir), 'IC/', await readdir(dir, { withFileTypes: true })]);
    }
    // Main's Chinese patch supplies loose title/menu artwork in grp/. Only
    // copy and serve those asset types when starting the game host.
    if (includeArtwork) {
        for (const [parent, , prefix, children] of [...directories]) {
            const groups = children.filter(item => item.isDirectory() && item.name.toLowerCase() === 'grp');
            if (groups.length > 1) throw new Error('Ambiguous grp directories in local copy');
            if (!groups.length) continue;
            const dir = join(parent, groups[0].name);
            directories.push([dir, await checkDirectory(dir), prefix + 'grp/',
                await readdir(dir, { withFileTypes: true }), true]);
        }
    }
    const paths = new Set();
    const files = new Map();
    for (const [dir, info, logical, children, artwork] of directories) {
        for (const item of children.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
            if (!item.isFile() || item.name.startsWith('.') || !(artwork ? /\.tga$/i : /\.pak$/i).test(item.name)) continue;
            if (/[\\:%?#\x00-\x1f\x7f]/u.test(item.name)) throw new Error('Unsafe PAK filename in copied directory');
            const path = logical + item.name;
            const folded = path.toLowerCase();
            if (paths.has(folded)) throw new Error('Ambiguous local PAK filename: ' + path);
            paths.add(folded);
            const file = await indexFile(dir, info, item.name, path);
            files.set(prefix + file.entry.url.slice(2), file);
        }
    }
    const manifest = { version: 1, files: Array.from(files.values(), file => file.entry) };
    const manifestBytes = Buffer.from(JSON.stringify(manifest));

    async function serve(req, res, pathname, onRequest = () => {}) {
        if (!pathname.startsWith(prefix)) return false;
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            finish(res, 405, { Allow: 'GET, HEAD' });
            return true;
        }
        if (pathname === prefix + 'manifest.json') {
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8',
                'Content-Length': manifestBytes.length, 'Cache-Control': 'no-store' });
            res.end(req.method === 'HEAD' ? undefined : manifestBytes);
            return true;
        }
        const file = files.get(pathname);
        if (!file) {
            finish(res, 404);
            return true;
        }
        let handle;
        try {
            await checkDirectory(file.directory, file.directoryStat);
            if (!sameFile(file.initial, await lstat(file.filename, { bigint: true })))
                throw new Error('The local PAK changed');
            handle = await open(file.filename, readFlags);
            await checkDirectory(file.directory, file.directoryStat);
            if (!sameFile(file.initial, await handle.stat({ bigint: true })))
                throw new Error('The local PAK changed while opening');
        } catch {
            if (handle) await handle.close();
            finish(res, 409, { 'Cache-Control': 'no-store' });
            return true;
        }
        try {
            const { path, size, etag } = file.entry;
            const h = req.headers;
            if (h['if-match'] && !matchesTag(h['if-match'], etag)) {
                finish(res, 412);
                return true;
            }
            if (h['if-none-match'] && matchesTag(h['if-none-match'], etag, true)) {
                finish(res, 304, { ETag: etag });
                return true;
            }
            let start = 0, end = size, status = 200;
            const headers = { 'Content-Type': 'application/octet-stream', 'Accept-Ranges': 'bytes', ETag: etag };
            if (req.method === 'GET' && h.range && (!h['if-range'] || h['if-range'] === etag)) {
                const interval = parseRange(h.range, size);
                if (!interval) {
                    finish(res, 416, { ...headers, 'Content-Range': 'bytes */' + size });
                    return true;
                }
                [start, end] = interval;
                status = 206;
                headers['Content-Range'] = 'bytes ' + start + '-' + (end - 1) + '/' + size;
            }
            headers['Content-Length'] = end - start;
            const bytes = req.method === 'HEAD' ? 0 : end - start;
            onRequest({ path, method: req.method, status, start, endExclusive: end, bytes });
            res.writeHead(status, headers);
            if (!bytes) res.end();
            else await pipeline(Readable.from(slices(handle, file, start, end)), res);
        } finally {
            await handle.close();
        }
        return true;
    }
    return { manifest, serve };
}
