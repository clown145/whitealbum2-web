// ZIP32 transfer for the fixed Main save banks. Member data stays in Blobs;
// deflated imports are consumed up to the declared size before checking CRC.
export const maxSaveSize = 64 * 1024 * 1024;
export const maxTransferSize = 256 * 1024 * 1024;
const maxArchiveSize = maxTransferSize + 2 * 1024 * 1024;
const utf8 = new TextEncoder();
const decode = new TextDecoder('utf-8', {fatal:true});
export function transferError(code, message) {
    return Object.assign(new Error(message), {code});
}
function invalid() { throw transferError('unsupported-zip', 'Invalid or unsupported ZIP archive'); }

const crcTable = Uint32Array.from({length:256}, (_, n) => {
    for (let i = 0; i < 8; ++i) n = n & 1 ? (n >>> 1) ^ 0xedb88320 : n >>> 1;
    return n;
});
function crc32(bytes) {
    let n = 0xffffffff;
    for (const byte of bytes) n = (n >>> 8) ^ crcTable[(n ^ byte) & 255];
    return (n ^ 0xffffffff) >>> 0;
}
function header(size, signature) {
    const view = new DataView(new ArrayBuffer(size));
    view.setUint32(0, signature, true);
    return view;
}
export function packSaves(entries) {
    const parts = [], directory = [];
    let offset = 0, centralSize = 0;
    for (const {path, bytes, modified} of entries) {
        const name = utf8.encode(path);
        const local = header(30, 0x04034b50), central = header(46, 0x02014b50);
        central.setUint16(4, 20, true);
        const crc = crc32(bytes);
        const date = new Date(modified), year = date.getFullYear();
        const dated = year >= 1980 && year <= 2107;
        const day = dated ? ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate() : 0x21;
        const time = dated ? (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1) : 0;
        for (const [view, start] of [[local,4],[central,6]]) {
            view.setUint16(start, 20, true);
            view.setUint16(start + 2, 0x800, true); // UTF-8, stored members.
            view.setUint16(start + 6, time, true);
            view.setUint16(start + 8, day, true);
            view.setUint32(start + 10, crc, true);
            view.setUint32(start + 14, bytes.length, true);
            view.setUint32(start + 18, bytes.length, true);
            view.setUint16(start + 22, name.length, true);
        }
        central.setUint32(42, offset, true);
        parts.push(local.buffer, name, bytes);
        directory.push(central.buffer, name);
        offset += local.byteLength + name.length + bytes.length;
        centralSize += central.byteLength + name.length;
    }
    const end = header(22, 0x06054b50);
    end.setUint16(8, entries.length, true);
    end.setUint16(10, entries.length, true);
    end.setUint32(12, centralSize, true);
    end.setUint32(16, offset, true);
    return new Blob([...parts, ...directory, end.buffer], {type:'application/zip'});
}
async function bytesAt(file, start, size) {
    return new Uint8Array(await file.slice(start, start + size).arrayBuffer());
}
function viewOf(bytes) { return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); }

async function readMember(file, entry, directoryAt) {
    const {offset, flags, method, compressed, size, crc, nameBytes} = entry;
    if (size > maxSaveSize) throw transferError('save-limit', 'Save exceeds the import limit');
    if (offset + 30 > directoryAt) invalid();
    const local = viewOf(await bytesAt(file, offset, 30));
    if (local.getUint32(0,true) !== 0x04034b50 || local.getUint16(6,true) !== flags ||
        local.getUint16(8,true) !== method || local.getUint16(26,true) !== nameBytes.length) invalid();
    if (!(flags & 8) && (local.getUint32(14,true) !== crc || local.getUint32(18,true) !== compressed ||
        local.getUint32(22,true) !== size)) invalid();
    const start = offset + 30 + nameBytes.length + local.getUint16(28,true);
    if (start + compressed > directoryAt) invalid();
    const localName = await bytesAt(file, offset + 30, nameBytes.length);
    if (!nameBytes.every((value, i) => value === localName[i])) invalid();
    const payload = file.slice(start, start + compressed);
    let bytes;
    if (method === 0) {
        if (compressed !== size) invalid();
        bytes = new Uint8Array(await payload.arrayBuffer());
    } else {
        let decoder, compressedData = payload;
        try { decoder = new DecompressionStream('deflate-raw'); }
        catch {
            // Some browsers expose gzip before raw DEFLATE. The ZIP directory
            // already supplies everything a one-member gzip trailer requires.
            try { decoder = new DecompressionStream('gzip'); } catch { invalid(); }
            const trailer = new DataView(new ArrayBuffer(8));
            trailer.setUint32(0, crc, true);
            trailer.setUint32(4, size, true);
            compressedData = new Blob([Uint8Array.of(31,139,8,0,0,0,0,0,0,255), payload, trailer.buffer]);
        }
        const reader = compressedData.stream().pipeThrough(decoder).getReader();
        bytes = new Uint8Array(size);
        let written = 0;
        try {
            while (true) {
                const {value, done} = await reader.read();
                if (done) break;
                if (value.length > size - written) { await reader.cancel(); invalid(); }
                bytes.set(value, written);
                written += value.length;
            }
        } catch { invalid(); }
        if (written !== size) invalid();
    }
    if (crc32(bytes) !== crc) invalid();
    return bytes;
}
export async function zipMembers(file) {
    if (file.size > maxArchiveSize) throw transferError('save-limit', 'Archive exceeds the import limit');
    const tail = await bytesAt(file, Math.max(0, file.size - 65557), 65557);
    const end = viewOf(tail);
    let pos = tail.length - 22;
    while (pos >= 0 && (end.getUint32(pos,true) !== 0x06054b50 ||
        pos + 22 + end.getUint16(pos + 20,true) !== tail.length)) --pos;
    if (pos < 0 || end.getUint32(pos + 4,true) !== 0) invalid();
    const count = end.getUint16(pos + 10,true), centralSize = end.getUint32(pos + 12,true);
    const directoryAt = end.getUint32(pos + 16,true);
    if (count !== end.getUint16(pos + 8,true) || count > 2048 || centralSize > 2 * 1024 * 1024 ||
        directoryAt + centralSize !== file.size - tail.length + pos) invalid();
    const directory = await bytesAt(file, directoryAt, centralSize), view = viewOf(directory);
    const members = [];
    let at = 0;
    for (let i = 0; i < count; ++i) {
        if (at + 46 > centralSize || view.getUint32(at,true) !== 0x02014b50 || view.getUint16(at + 34,true) !== 0) invalid();
        const flags = view.getUint16(at + 8,true), method = view.getUint16(at + 10,true);
        if (flags & ~0x080e || (method !== 0 && method !== 8)) invalid();
        const nameSize = view.getUint16(at + 28,true), extra = view.getUint16(at + 30,true);
        const next = at + 46 + nameSize + extra + view.getUint16(at + 32,true);
        if (!nameSize || next > centralSize) invalid();
        const nameBytes = directory.subarray(at + 46, at + 46 + nameSize);
        let name;
        try { name = decode.decode(nameBytes); } catch { invalid(); }
        const entry = {nameBytes, flags, method, offset:view.getUint32(at + 42,true),
            compressed:view.getUint32(at + 20,true), size:view.getUint32(at + 24,true), crc:view.getUint32(at + 16,true)};
        const fileType = (view.getUint32(at + 38,true) >>> 16) & 0xf000;
        if (fileType && fileType !== 0x4000 && fileType !== 0x8000) invalid();
        members.push({name, size:entry.size, read:() => readMember(file, entry, directoryAt)});
        at = next;
    }
    if (at !== centralSize) invalid();
    return members;
}
