// Transfer the same .sav bytes used by the shared Main AOT reader/writer.
// The caller holds the origin's game/save lock while checking or changing OPFS.
import {maxSaveSize, maxTransferSize, packSaves, transferError, zipMembers} from './save-zip.mjs';

const banks = ['WHITE ALBUM2', 'WHITE ALBUM2 -introductory chapter-', 'WHITE ALBUM2 -closing chapter-'];
const journalName = 'wa2-main-save-transfer-v1';
const marker = 'pending.json';
const maxSlots = 102 * banks.length;
const prefix = 'Documents/Leaf/';
export const cloudSaveBindingFile = 'wa2-cloud-save-v1.json';
export const maxCloudSaveBindingSize = 192 * 1024;
function fail(code, message) { throw transferError(code, message); }
function invalidSave() { fail('invalid-save', 'Invalid or unsupported Main save file'); }
function sizeLimit() { fail('save-limit', 'Save transfer exceeds its size limit'); }
function slotName(name) {
    if (/^sys\.sav$/i.test(name)) return 'Sys.sav';
    if (/^save_q\.sav$/i.test(name)) return 'save_Q.sav';
    return /^save_[0-9]{2}\.sav$/i.test(name) ? name.toLowerCase() : null;
}
export function canonicalizeSavePath(name) {
    if (typeof name !== 'string') return null;
    const normalized = name.replaceAll('\\', '/');
    const parts = normalized.split('/');
    if (parts.at(-1) === '') parts.pop(); // ZIP directory entry.
    if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[:\x00-\x1f\x7f]/.test(part)))
        fail('unsafe-path', 'Unsafe path in save import');
    if (normalized.endsWith('/') || parts.includes('__MACOSX') || parts.at(-1).startsWith('._')) return null;
    const leaf = parts.pop();
    if (!/\.sav$/i.test(leaf)) return null;
    const slot = slotName(leaf);
    if (!slot) invalidSave();
    const parent = parts.join('/').toLowerCase();
    const bank = !parent ? banks[0] : banks.find(b => {
        const allowed = b.toLowerCase();
        return [allowed, 'leaf/' + allowed, 'documents/leaf/' + allowed, 'wa2-main/documents/leaf/' + allowed].includes(parent);
    });
    if (!bank) fail('unsafe-path', 'Unrecognized Main save bank');
    return prefix + bank + '/' + slot;
}

export function validateSaveBytes(path, bytes) {
    if (typeof path !== 'string' || canonicalizeSavePath(path) !== path || !(bytes instanceof Uint8Array)) invalidSave();
    if (bytes.length > maxSaveSize) sizeLimit();
    // Sys.sav has no signature. The AOT writer can stop after any of three
    // complete blocks: read history, the combined gallery banks, global flags.
    if (path.endsWith('/Sys.sav')) {
        const galleryEnd = 0x80000 + 2 * 1000000;
        if (![0x80000, galleryEnd, galleryEnd + 0x1000].includes(bytes.length)) invalidSave();
        return;
    }
    if (bytes.length < 88) invalidSave();
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = at => view.getUint32(at,true), half = at => view.getUint16(at,true);
    const version = word(0), script = version === 1 ? 0x140d4 : 0x134d4;
    if ((version !== 1 && version !== 2) || bytes.length < script + 20 || word(4) > 9999999) invalidSave();
    const year = half(8), month = half(10), day = half(14);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const monthDays = [31, leap ? 29 : 28, 31,30,31,30,31,31,30,31,30,31];
    if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1 || day > monthDays[month-1] ||
        half(12) > 6 || half(16) > 23 || half(18) > 59 || half(20) > 59 || half(22) > 999 ||
        !bytes.subarray(24,88).includes(0)) invalidSave();
    // Original script save 1.00: header, 1..5 fixed VM frames, then a
    // length-prefixed global variable bank. Script identities and offsets
    // are resolved by the original loader against the selected game data.
    const frames = word(script + 4) + 1, vmSize = word(script + 8), globals = script + vmSize;
    if (word(script) !== 0x30302e31 || frames > 5 || vmSize !== 12 + frames * 0xd190 ||
        globals + 8 > bytes.length || word(globals) !== bytes.length - globals) invalidSave();
    const count = word(globals + 4);
    if (count > 1024) invalidSave();
    let at = globals + 8;
    function readString(maximum) {
        if (at + 4 > bytes.length) invalidSave();
        const length = word(at); at += 4;
        if (!length || length > maximum || length > bytes.length - at ||
            bytes.subarray(at, at + length).indexOf(0) !== length - 1) invalidSave();
        at += length;
    }
    for (let i = 0; i < count; ++i) {
        readString(4097);
        const type = bytes[at++];
        if (type === 5) readString(1024 * 1024 + 1);
        else {
            if (!(type >= 1 && type <= 4)) invalidSave();
            at += type === 3 || type === 4 ? 4 : type;
            if (at > bytes.length) invalidSave();
        }
    }
    if (at !== bytes.length) invalidSave();
}

async function optional(operation) {
    try { return await operation(); }
    catch (error) { if (error.name === 'NotFoundError') return null; throw error; }
}
async function directory(root, names, create = false) {
    let dir = root;
    for (const name of names) {
        dir = await optional(() => dir.getDirectoryHandle(name, {create}));
        if (!dir) break;
    }
    return dir;
}
function physical(path) {
    // Main saves are canonicalized in Saves::physical. Explicit legacy
    // chapter paths pass through the same adapter's lower-case Win32 folding.
    const parts = (path.startsWith(prefix + banks[0] + '/') ? path : path.toLowerCase()).split('/');
    return ['wa2-main', ...parts];
}
async function destination(root, path, create = false) {
    if (path === cloudSaveBindingFile) return {dir:root, name:cloudSaveBindingFile};
    const parts = physical(path), name = parts.pop();
    return {dir: await directory(root, parts, create), name};
}
async function openFile(dir, name) {
    return dir && optional(async () => (await dir.getFileHandle(name)).getFile());
}
async function writeFile(dir, name, contents) {
    const handle = await dir.getFileHandle(name, {create:true});
    const writer = await handle.createWritable();
    try { await writer.write(contents); await writer.close(); }
    catch (error) { try { await writer.abort(); } catch { /* The stream may already be closed. */ } throw error; }
}
async function digestBytes(bytes) {
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    return Array.from(hash, n => n.toString(16).padStart(2,'0')).join('');
}
async function digest(file) {
    if (!file) return null;
    if (file.size > maxSaveSize) sizeLimit();
    return digestBytes(await file.arrayBuffer());
}
async function currentFile(root, path) {
    const {dir, name} = await destination(root, path);
    return openFile(dir, name);
}
async function removeJournal(root) {
    await optional(() => root.removeEntry(journalName, {recursive:true}));
}
async function pendingJournal(root) { return directory(root, [journalName]); }
export async function hasPendingSaveImport(root) { return !!await pendingJournal(root); }

export async function recoverSaveImport(root) {
    const journal = await pendingJournal(root);
    if (!journal) return;
    const pending = await openFile(journal, marker);
    if (!pending || !pending.size) { await removeJournal(root); return; }
    // Backups and marker were published before touching live saves. An
    // interrupted rollback can be retried; only retire the marker at the end.
    try {
        if (pending.size > 128 * 1024) invalidSave();
        const entries = JSON.parse(await pending.text());
        if (!Array.isArray(entries) || !entries.length || entries.length > maxSlots + 1) invalidSave();
        const seen = new Set();
        let total = 0;
        const backups = [];
        for (const [i, entry] of entries.entries()) {
            const path = entry?.path;
            const binding = path === cloudSaveBindingFile;
            if (typeof path !== 'string' || (!binding && canonicalizeSavePath(path) !== path) || seen.has(path)) invalidSave();
            seen.add(path);
            let backup = null;
            if (entry.previous !== null) {
                if (typeof entry.previous !== 'string' || !/^[0-9a-f]{64}$/.test(entry.previous)) invalidSave();
                backup = await openFile(journal, String(i));
                if (!backup) invalidSave();
                if (binding ? backup.size > maxCloudSaveBindingSize : (total += backup.size) > maxTransferSize) invalidSave();
                if (await digest(backup) !== entry.previous) invalidSave();
            }
            backups.push(backup);
        }
        // A quota failure can leave little space for restoring old slots.
        // Release files created by this import before opening replacement streams.
        for (const [i, entry] of entries.entries()) {
            if (backups[i]) continue;
            const {dir, name} = await destination(root, entry.path);
            if (dir) await optional(() => dir.removeEntry(name));
        }
        for (const [i, entry] of entries.entries()) {
            if (!backups[i]) continue;
            const {dir, name} = await destination(root, entry.path, true);
            if (await digest(await openFile(dir, name)) !== entry.previous)
                await writeFile(dir, name, backups[i]);
        }
        await journal.removeEntry(marker);
    } catch (cause) {
        const error = transferError('restore-failed', 'Could not restore the interrupted save import');
        error.cause = cause;
        throw error;
    }
    await removeJournal(root);
}

async function* saveFiles(root) {
    for (const bank of banks) {
        const {dir} = await destination(root, prefix + bank + '/Sys.sav');
        if (!dir) continue;
        for await (const item of dir.values()) {
            const slot = slotName(item.name);
            if (!slot || item.kind !== 'file') continue;
            const path = prefix + bank + '/' + slot;
            if (item.name !== physical(path).at(-1)) continue;
            yield {path, file:await item.getFile()};
        }
    }
}

export async function exportSaveBackup(root) {
    if (await pendingJournal(root)) fail('save-changed', 'Recover the previous save import first');
    const entries = [];
    let total = 0;
    for await (const {path, file} of saveFiles(root)) {
        total += file.size;
        if (file.size > maxSaveSize || total > maxTransferSize) sizeLimit();
        const bytes = new Uint8Array(await file.arrayBuffer());
        // A backup preserves the user's existing bytes, including damaged
        // saves which may be repairable on PC. Import validates every file.
        entries.push({path, bytes, modified:file.lastModified});
    }
    entries.sort((a,b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    return {blob:entries.length ? packSaves(entries) : null, count:entries.length};
}

export async function snapshotCloudSaves(root) {
    if (await pendingJournal(root)) fail('save-changed', 'Recover the previous save import first');
    const entries = new Map();
    for await (const {path, file} of saveFiles(root)) {
        entries.set(path, {path, hash:await digest(file), size:file.size, file});
    }
    return entries;
}

export async function readCloudSaveSnapshot(root, path) {
    if (canonicalizeSavePath(path) !== path) invalidSave();
    const file = await currentFile(root,path);
    return file ? {path,file,size:file.size,hash:await digest(file)} : null;
}

async function applySaveChanges(root, entries, previous) {
    let journal, live = false;
    try {
        if (await pendingJournal(root)) fail('save-changed', 'Another save import is pending');
        journal = await directory(root, [journalName], true);
        let backupSize = 0;
        for (const [i, item] of previous.entries()) {
            const old = await currentFile(root, item.path);
            if (await digest(old) !== item.previous) fail('save-changed', 'A save changed after the import was prepared');
            if (!old) continue;
            if (item.path === cloudSaveBindingFile ? old.size > maxCloudSaveBindingSize : (backupSize += old.size) > maxTransferSize) sizeLimit();
            await writeFile(journal, String(i), old);
        }
        await writeFile(journal, marker, JSON.stringify(previous));
        live = true;
        for (const {path, bytes} of entries) {
            const {dir, name} = await destination(root, path, bytes !== null);
            if (bytes !== null) await writeFile(dir, name, bytes);
            else if (dir) await optional(() => dir.removeEntry(name));
        }
        await journal.removeEntry(marker);
    } catch (error) {
        if (live) await recoverSaveImport(root);
        else if (journal) await removeJournal(root);
        throw error;
    }
    // The marker's removal committed the import. A leftover staging
    // directory can be cleaned on the next lock owner’s recovery.
    try { await removeJournal(root); } catch { /* Live saves are committed. */ }
}

// All callers hold the game/save lock. The expected hashes describe local
// bytes at the time the sync was planned, including null for absent slots.
// The binding records the same common version as the changes, so publish both
// under one journal marker even when that version changes no local saves.
export async function applyCloudSaveChanges(root, {writes, deletes, expected, binding}) {
    const entries = [], previous = [], seen = new Set();
    let total = 0;
    function checkPath(path) {
        if (typeof path !== 'string' || canonicalizeSavePath(path) !== path || seen.has(path)) invalidSave();
        const oldHash = expected.get(path);
        if (oldHash !== null && (typeof oldHash !== 'string' || !/^[0-9a-f]{64}$/.test(oldHash))) invalidSave();
        seen.add(path);
        previous.push({path, previous:oldHash});
    }
    for (const {path, bytes, hash} of writes) {
        checkPath(path);
        const size = bytes instanceof Blob ? bytes.size : bytes instanceof Uint8Array ? bytes.byteLength : null;
        if (size === null) invalidSave();
        total += size;
        if (size > maxSaveSize || total > maxTransferSize) sizeLimit();
        const body = bytes instanceof Blob ? bytes : new Blob([bytes]);
        const data = new Uint8Array(await body.arrayBuffer());
        validateSaveBytes(path, data);
        if (await digestBytes(data) !== hash) invalidSave();
        entries.push({path, bytes:body});
    }
    for (const path of deletes) {
        checkPath(path);
        entries.push({path, bytes:null});
    }
    if (binding !== undefined) {
        if (typeof binding !== 'string') invalidSave();
        const bytes = new TextEncoder().encode(binding);
        if (bytes.length > maxCloudSaveBindingSize) sizeLimit();
        const old = await currentFile(root, cloudSaveBindingFile);
        if (old?.size > maxCloudSaveBindingSize) sizeLimit();
        entries.push({path:cloudSaveBindingFile, bytes});
        previous.push({path:cloudSaveBindingFile, previous:await digest(old)});
    }
    if (entries.length) await applySaveChanges(root, entries, previous);
}

export async function prepareSaveImport(root, files) {
    if (await pendingJournal(root)) fail('save-changed', 'Recover the previous save import first');
    const candidates = new Map();
    let total = 0;
    function add(path, size, read) {
        if (candidates.has(path)) {
            const error = transferError('duplicate-save', 'More than one input targets the same save');
            error.path = path;
            throw error;
        }
        total += size;
        if (!Number.isSafeInteger(size) || size < 0 || size > maxSaveSize || total > maxTransferSize || candidates.size >= maxSlots) sizeLimit();
        candidates.set(path, read);
    }
    for (const file of files) {
        if (/\.zip$/i.test(file.name)) {
            for (const member of await zipMembers(file)) {
                const path = canonicalizeSavePath(member.name);
                if (path) add(path, member.size, member.read);
            }
        } else {
            const path = canonicalizeSavePath(file.webkitRelativePath || file.name);
            if (!path) invalidSave();
            add(path, file.size, async () => new Uint8Array(await file.arrayBuffer()));
        }
    }
    if (!candidates.size) fail('no-saves', 'No Main saves found');
    const entries = [], previous = [];
    let oldSize = 0;
    for (const [path, read] of candidates) {
        let bytes;
        try { bytes = await read(); validateSaveBytes(path, bytes); }
        catch (error) {
            if (error instanceof Error) error.path = path;
            throw error;
        }
        const old = await currentFile(root, path);
        if (old && (oldSize += old.size) > maxTransferSize) sizeLimit();
        previous.push({path, previous:await digest(old)});
        entries.push({path, bytes});
    }
    let applied = false, applying = false;
    return {
        paths:entries.map(entry => entry.path),
        overwrites:previous.filter(entry => entry.previous !== null).map(entry => entry.path),
        async apply() {
            if (applied) return;
            if (applying) fail('save-changed', 'This save import is already running');
            applying = true;
            try {
                await applySaveChanges(root, entries, previous);
                applied = true;
            } finally {
                applying = false;
            }
        },
    };
}
