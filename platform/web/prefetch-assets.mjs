// Stored ranges in the selected Main game mount. The scheduler decides how
// much of each member to warm. Only a directory is read during resolution.
const maxRecords = 200_000;
const cacheMiss = Symbol('uncached archive directory');
const imageGroup = /^(?:ic\/)?(grp|bak|char)$/;
const imageName = /^[a-z0-9_][a-z0-9_-]*\.(?:tga|bmp|ani|amp)$/i;
const voiceName = /^\d{4,5}_\d{4,5}_\d{2,3}\.ogg$/i;
const menuHeaders = new Set(['04010', '05010', '05011', '05012']);
const systemSounds = [9211, 9212, 9213, 9214, 9015];
const commonSlots = ['09000','01010','01014','01013','01020','01021','s0100','00101','s0110','01022','09100','01015','01016','header'];
const uiPages = new Map([
    ['dialogue', ['s0001','s0000','s0010','s0011']],
    ['save', ['01000','01011', ...commonSlots]],
    ['load', ['02000','02011','02030','02031','02050', ...commonSlots]],
    ['settings', ['03000','09000','03010','03011','03100','03101','03102','03200','03201','03210','03211',
        '03220','03221','03040','03041','03042','03020','03030','s0100','00101','09100','header']],
]);

export function uiPrefetchCandidates(section, { skin = 0, header = '04010' } = {}) {
    if (section === 'sounds') return systemSounds.map(id => ({ kind: 'se', group: 'se', id }));
    const result = [];
    for (let code of uiPages.get(section) ?? []) {
        if (code.startsWith('s')) {
            if (!Number.isInteger(skin) || skin < 0 || skin > 9) continue;
            code = skin + code.slice(1);
        } else if (code === 'header') {
            if (!menuHeaders.has(header)) continue;
            code = header;
        }
        result.push({ kind: 'ui', group: 'grp', name: 'sys_' + code + '.tga' });
    }
    return result;
}

function view(bytes) {
    return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function memberName(table, at) {
    let name = '';
    for (let n = 0; n < 24 && table[at + n]; ++n) {
        name += String.fromCharCode(table[at + n]);
    }
    return name;
}

// The original LAC lookup is a binary search on its initialized directory.
// Fetch a few nearby records together so adjacent lines reuse the same pages.
function audioDirectory(count, end, file, read, error) {
    const pageRecords = 128;
    const pages = new Map();
    async function record(index, signal, cachedOnly) {
        signal?.throwIfAborted();
        const first = Math.floor(index / pageRecords) * pageRecords;
        let page = pages.get(first);
        if (!page) {
            if (cachedOnly) throw cacheMiss;
            const entries = Math.min(pageRecords, count - first);
            page = await read(8 + first * 40, entries * 40, signal);
            if (pages.size >= 64) pages.delete(pages.keys().next().value);
        } else pages.delete(first);
        pages.set(first, page);
        return page.subarray((index - first) * 40, (index - first + 1) * 40);
    }
    function compare(row, name) {
        for (let i = 0; i <= 31; ++i) {
            let code = i < 31 && row[i] ? row[i] ^ 255 : 0;
            if (code >= 65 && code <= 90) code += 32;
            const target = i < name.length ? name.charCodeAt(i) : 0;
            if (code !== target || !code) return code - target;
        }
    }
    return async (name, signal, cachedOnly) => {
        let low = 0, high = count;
        while (low < high) {
            const mid = low + Math.floor((high - low) / 2);
            const row = await record(mid, signal, cachedOnly);
            const order = compare(row, name);
            if (!order) {
                const fields = view(row);
                const length = fields.getUint32(32, true);
                const offset = fields.getUint32(36, true);
                if (offset < end || offset + length > file.size || row[31] > 1 || (row[31] && length < 4)) throw error();
                return length ? { offset, length } : null;
            }
            if (order > 0) high = mid;
            else if (mid === low) break;
            else low = mid;
        }
        return null;
    };
}

async function directory(file, format, languagePack, ukrainian, readAhead, signal) {
    const kcap = format === 'KCAP';
    const headerSize = kcap ? 16 : 8;
    const stride = kcap ? 44 : 40;
    const error = () => new Error('Invalid prefetch archive directory: ' + file.path);
    async function read(offset, length, callerSignal) {
        callerSignal?.throwIfAborted();
        const data = await readAhead(file.path, offset, length, callerSignal);
        callerSignal?.throwIfAborted();
        if (!(data instanceof Uint8Array) || data.length !== length) throw error();
        return data;
    }
    if (file.size < headerSize) throw error();
    const header = await read(0, headerSize, signal);
    if (String.fromCharCode(...header.subarray(0, 4)) !== format) throw error();
    const count = view(header).getUint32(headerSize - 4, true);
    const end = headerSize + count * stride;
    if (count > maxRecords || end > file.size) throw error();
    if (!kcap) return audioDirectory(count, end, file, read, error);

    // KCAP supports physically unsorted records and scoped translations.
    // Preserve physical order for same-name entries and yield between blocks.
    const members = new Map();
    const directories = new Set();
    let section = '';
    for (let first = 0; first < count; first += 1024) {
        if (first) await new Promise(resume => setTimeout(resume, 0));
        const bytes = Math.min(1024, count - first) * stride;
        const table = await read(headerSize + first * stride, bytes, signal);
        const fields = view(table);
        for (let at = 0; at < table.length; at += stride) {
            const offset = fields.getUint32(at + 36, true);
            const length = fields.getUint32(at + 40, true);
            const flag = fields.getUint32(at, true);
            if (offset < end || offset + length > file.size || (length && (flag > 1 || (flag && length < 8)))) throw error();
            const name = memberName(table, at + 4);
            if (languagePack && !length && (['bak','grp','fnt','script'].includes(name) || (ukrainian && name === 'ic/script'))) {
                if (directories.has(name)) throw error();
                directories.add(name);
                section = name;
                continue;
            }
            if (!length || (languagePack && section !== 'grp' && section !== 'bak') || !imageName.test(name)) continue;
            const key = (languagePack ? section + '/' : '') + name.toLowerCase();
            if (!members.has(key)) members.set(key, { offset, length });
        }
    }
    return name => members.get(name);
}

export function createPrefetchResolver(manifest, readAhead, { language = 'zh-CN' } = {}) {
    const files = new Map();
    for (const file of manifest.files) {
        const key = file.path.toLowerCase();
        if (files.has(key)) throw new Error('Ambiguous mounted resource: ' + file.path);
        if (!Number.isSafeInteger(file.size) || file.size < 0) throw new Error('Invalid mounted resource size');
        files.set(key, file);
    }
    const cached = new Map();
    const loading = new Map();
    const translated = language === 'en-US' || language === 'uk-UA';
    const ukrainian = language === 'uk-UA';
    const translation = ukrainian && files.has('ua.pak') ? 'ua.pak' : 'en.pak';

    async function lookup(path, name, format, signal, cachedOnly, languagePack = false) {
        signal?.throwIfAborted();
        const file = files.get(path);
        if (!file) return null;
        let members = cached.get(path);
        if (!members) {
            if (cachedOnly) throw cacheMiss;
            // A canceled scheduler generation must not cancel another caller
            // or publish a partial index. The underlying Range store dedupes IO.
            let requests = loading.get(path);
            if (!requests) loading.set(path, requests = new Map());
            let request = requests.get(signal);
            if (!request) {
                request = directory(file, format, languagePack, ukrainian, readAhead, signal).then(index => {
                    cached.set(path, index);
                    return index;
                }).finally(() => {
                    requests.delete(signal);
                    if (!requests.size) loading.delete(path);
                });
                requests.set(signal, request);
            }
            members = await request;
        }
        signal?.throwIfAborted();
        const member = await members(name, signal, cachedOnly);
        signal?.throwIfAborted();
        return member ? { path: file.path, ...member } : null;
    }

    async function image(group, name, signal, cachedOnly) {
        if (name.length > 128 || !imageName.test(name)) return null;
        const base = group.replace(/^ic\//, '');
        const loose = files.get(group + '/' + name);
        if (loose && (files.has(base + '.pak') || files.has('ic/' + base + '.pak')))
            return { path: loose.path, offset: 0, length: loose.size };
        const patch = await lookup('patch.pak', name, 'KCAP', signal, cachedOnly);
        if (patch) return patch;
        if (translated && (base === 'grp' || base === 'bak')) {
            const member = await lookup(translation, base + '/' + name, 'KCAP', signal, cachedOnly, true);
            if (member) return member;
        }
        for (const path of group.startsWith('ic/') ? [group + '.pak'] : [base + '.pak', 'ic/' + base + '.pak']) {
            const member = await lookup(path, name, 'KCAP', signal, cachedOnly);
            if (member) return member;
        }
        return null;
    }

    async function resolve(asset, signal, cachedOnly = false) {
        signal?.throwIfAborted();
        if (!asset || typeof asset.group !== 'string') return null;
        const group = asset.group.toLowerCase().replaceAll('\\', '/');
        const name = typeof asset.name === 'string' ? asset.name.toLowerCase() : '';
        if (imageGroup.test(group)) return image(group, name, signal, cachedOnly);
        const id = asset.id;
        let names;
        if (group === 'voice' && voiceName.test(name)) names = [name];
        else if (group === 'se' && Number.isInteger(id) && id >= 0 && id <= 65535) {
            const prefix = 'se_' + String(id).padStart(4, '0');
            names = [prefix + '.ogg', prefix + '.wav'];
        } else if (group === 'bgm' && Number.isInteger(id) && id >= 0 && id < 200) {
            const prefix = 'bgm_' + String(id).padStart(3, '0');
            names = [prefix + '.ogg', prefix + '_a.ogg'];
        } else return null;
        for (const path of [group + '.pak', 'ic/' + group + '.pak']) {
            for (const candidate of names) {
                const member = await lookup(path, candidate, 'LAC\0', signal, cachedOnly);
                if (member) return member;
            }
        }
        return null;
    }

    // undefined means resolving it would require IO, including waiting for an
    // unfinished directory. null means this mount is known to have no member.
    async function peek(asset, signal) {
        try { return await resolve(asset, signal, true); }
        catch (error) {
            if (error === cacheMiss) return undefined;
            throw error;
        }
    }
    return { resolve, peek };
}
