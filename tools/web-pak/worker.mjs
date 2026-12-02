import createPakModule from './pak-module.mjs';
import { createPakBridge } from './pak-bridge.mjs';
import { mountRemotePakFS } from './remote-fs.mjs';

let session;
let queue = Promise.resolve();

function closeSession() {
    if (!session) return;
    session.wasm._pak_close();
    session.bridge.close();
    session = undefined;
}

async function initialize(message) {
    if (!self.crossOriginIsolated || typeof SharedArrayBuffer === 'undefined') {
        throw new Error('此页面需要 HTTPS 或 localhost，并启用 COOP/COEP 跨源隔离。');
    }
    if (typeof message.manifestUrl !== 'string' || !message.manifestUrl.trim())
        throw new Error('请填写资源清单地址。');
    const url = new URL(message.manifestUrl, self.location.href);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
        throw new Error('请使用 HTTP 或 HTTPS 清单地址。');
    const controller = new AbortController();
    const deadline = setTimeout(() => controller.abort(), 20000);
    let manifest, manifestBase;
    try {
        const response = await fetch(url, { credentials: 'omit', cache: 'no-store', signal: controller.signal });
        if (!response.ok) throw new Error('无法读取资源清单（HTTP ' + response.status + '）。');
        manifest = await response.json();
        manifestBase = response.url;
    } catch (error) {
        if (controller.signal.aborted) throw new Error('读取资源清单超时，请重试。');
        throw error;
    } finally {
        clearTimeout(deadline);
    }
    const wasm = await createPakModule();
    const bridge = await createPakBridge(manifest, {
        baseUrl: manifestBase,
        persistentCache: message.persistentCache !== false
    });
    try {
        mountRemotePakFS(wasm.FS, bridge.manifest, bridge);
        const files = bridge.manifest.files.map(({ path, size }) => ({ path, size }));
        const paths = new Set(files.map(file => file.path));
        closeSession();
        session = { wasm, bridge, paths, path: null };
        return { files };
    } catch (error) {
        bridge.close();
        throw error;
    }
}

function checkResult(errorPointer) {
    if (!errorPointer) return;
    const detail = session.bridge.lastError;
    const message = session.wasm.UTF8ToString(errorPointer);
    throw new Error(detail ? message + ' (' + detail + ')' : message);
}

function listMembers(start, limit) {
    const { wasm } = session;
    const count = wasm._pak_count();
    if (!Number.isSafeInteger(start) || start < 0 || start > count ||
        !Number.isSafeInteger(limit) || limit <= 0 || limit > 256)
        throw new Error('Invalid member page');
    const members = [];
    for (let index = start; index < Math.min(count, start + limit); index++) {
        const at = wasm._pak_name(index) >>> 0;
        const length = wasm._pak_name_size(index);
        // KCAP/LAC names may be CP932 or CP936. Preserve ambiguous raw bytes
        // in the display and use the directory index for the actual read.
        const name = Array.from(wasm.HEAPU8.subarray(at, at + length), byte => {
            if (byte === 92) return '\\\\';
            if (byte >= 32 && byte <= 126) return String.fromCharCode(byte);
            return '\\x' + byte.toString(16).padStart(2, '0');
        }).join('');
        members.push({ index, name, storedSize: wasm._pak_stored_size(index) >>> 0,
            compressed: !!wasm._pak_compressed(index) });
    }
    return { members, count };
}

async function digestOutput() {
    const wasm = session.wasm;
    const at = wasm._pak_bytes() >>> 0;
    const bytes = wasm._pak_size() >>> 0;
    const digest = await crypto.subtle.digest('SHA-256', wasm.HEAPU8.subarray(at, at + bytes));
    const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return { bytes, sha256 };
}

async function readMember(index) {
    const { wasm } = session;
    if (!Number.isSafeInteger(index) || index < 0 || index >= wasm._pak_count())
        throw new Error('Invalid member index');
    try {
        checkResult(wasm._pak_read(index));
        return { index, ...await digestOutput() };
    } finally {
        wasm._pak_release();
    }
}

async function readRange(offset, length) {
    const wasm = session.wasm;
    const size = wasm._pak_media_size();
    if (size < 0) throw new Error('Open a direct media file first');
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size ||
        !Number.isSafeInteger(length) || length < 0 || length > 262144 || length > size - offset)
        throw new Error('Invalid media byte range (maximum 256 KiB)');
    try {
        checkResult(wasm._pak_media_read(offset, length));
        return { offset, ...await digestOutput() };
    } finally {
        wasm._pak_release();
    }
}

async function run(message) {
    if (message.op === 'init') return initialize(message);
    if (message.op === 'close') {
        closeSession();
        return { closed: true };
    }
    if (!session) throw new Error('Load a manifest first');
    if (message.op === 'stats') return session.bridge.stats();
    if (message.op === 'open') {
        if (!session.paths.has(message.path)) throw new Error('Unknown archive path');
        checkResult(session.wasm.ccall('pak_open', 'number', ['string'], ['/wa2/' + message.path]));
        session.path = message.path;
        const size = session.wasm._pak_media_size();
        if (size >= 0) return { path: session.path, kind: 'media', size, count: 0 };
        return { path: session.path, count: session.wasm._pak_count() };
    }
    if (!session.path) throw new Error('Open an archive first');
    if (message.op === 'readRange') return readRange(message.offset, message.length);
    if (message.op === 'list') return listMembers(message.start ?? 0, message.limit ?? 50);
    if (message.op === 'read') return readMember(message.index);
    throw new Error('Unknown worker operation');
}

self.onmessage = ({ data }) => {
    // Archive and output memory live in one WASM instance. Serialize requests
    // through the async digest and I/O stages, including init and close.
    queue = queue.then(async () => {
        const id = data?.id;
        try {
            const result = await run(data);
            self.postMessage({ id, ok: true, result });
        } catch (error) {
            self.postMessage({ id, ok: false, error: error.message || String(error) });
        }
    });
};
