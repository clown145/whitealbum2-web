// Stored ranges in the selected Main game mount. The scheduler decides how
// much of each member to warm. Only a directory is read during resolution.
const maxRecords = 200_000;
const maxScriptBytes = 4 * 1024 * 1024;
const maxPackedScriptBytes = maxScriptBytes + maxScriptBytes / 8 + 8;
const cacheMiss = Symbol('uncached archive directory');
const ambiguousScript = Symbol('ambiguous archive script');
const imageGroup = /^(?:ic\/)?(grp|bak|char)$/;
const imageName = /^[a-z0-9_][a-z0-9_-]*\.(?:tga|bmp|ani|amp)$/i;
const sceneName = /^[a-z0-9_][a-z0-9_-]{0,19}$/i;
const scriptMemberName = /^[a-z0-9_][a-z0-9_-]{0,19}\.(?:bnr|txt)$/i;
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

export function decodeScript(range, bytes, kind) {
    if ((kind !== 'bnr' && kind !== 'txt') || typeof range?.compressed !== 'boolean' ||
        !(bytes instanceof Uint8Array) || bytes.length !== range.length || !bytes.length) {
        throw new Error('Invalid stored script range');
    }
    if (!range.compressed) {
        if (bytes.length > maxScriptBytes) throw new Error('Script exceeds prediction size limit');
        return bytes;
    }
    if (bytes.length < 8 || bytes.length > maxPackedScriptBytes) throw new Error('Invalid KCAP script length');
    const header = view(bytes);
    const declared = header.getUint32(0, true), expanded = header.getUint32(4, true);
    if (declared !== bytes.length && declared + 8 !== bytes.length) throw new Error('KCAP script stored length mismatch');
    if (!expanded || expanded > maxScriptBytes) throw new Error('Script exceeds prediction size limit');

    // Mirror the KCAP decoder's space-filled history. Its last 18 dictionary
    // bytes come from the live caller, so decline if a token needs that state.
    const ringStart = 0xfee, mask = 0xfff;
    const output = new Uint8Array(expanded);
    let input = 8, written = 0, flags = 0;
    while (written < expanded) {
        flags >>>= 1;
        if (!(flags & 0x100)) {
            if (input >= bytes.length) throw new Error('Truncated KCAP script flags');
            flags = bytes[input++] | 0xff00;
        }
        const literal = flags & 1;
        if (input + (literal ? 1 : 2) > bytes.length) throw new Error('Truncated KCAP script token');
        const low = bytes[input++];
        if (literal) {
            output[written++] = low;
            continue;
        }
        const high = bytes[input++], offset = low | ((high & 0xf0) << 4);
        const distance = ((ringStart + written - offset) & mask) || 4096;
        const end = written + (high & 15) + 3;
        if (end > expanded) throw new Error('KCAP script exceeds declared length');
        for (; written < end; ++written) {
            const from = written - distance;
            if (from < -ringStart) throw new Error('KCAP script requires the live LZSS dictionary tail');
            output[written] = from < 0 ? 0x20 : output[from];
        }
    }
    if (input !== bytes.length) throw new Error('KCAP script has trailing input');
    return output;
}

function memberName(table, at) {
    let name = '';
    for (let n = 0; n < 24 && table[at + n]; ++n) {
        name += String.fromCharCode(table[at + n]);
    }
    return name;
}

// The game's lookup order is a binary search. Keep the compact directory
// bytes so probing different voice names never produces network page faults.
function audioDirectory(count, end, file, table, error) {
    function compare(row, name) {
        for (let i = 0; i <= 31; ++i) {
            let code = i < 31 && row[i] ? row[i] ^ 255 : 0;
            if (code >= 65 && code <= 90) code += 32;
            const target = i < name.length ? name.charCodeAt(i) : 0;
            if (code !== target || !code) return code - target;
        }
    }
    return name => {
        let low = 0, high = count;
        while (low < high) {
            const mid = low + Math.floor((high - low) / 2);
            const row = table.subarray(mid * 40, (mid + 1) * 40);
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
    async function read(offset, length, callerSignal, indexed = false) {
        callerSignal?.throwIfAborted();
        const data = await readAhead(file.path, offset, length, callerSignal, false, indexed);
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
    const directoryBytes = await read(headerSize, count * stride, signal, true);
    if (!kcap) return audioDirectory(count, end, file, directoryBytes, error);

    // KCAP supports physically unsorted records and scoped translations.
    // Preserve physical order for same-name entries and yield between blocks.
    const members = new Map();
    const scripts = new Map();
    const directories = new Set();
    let section = '';
    for (let first = 0; first < count; first += 1024) {
        if (first) await new Promise(resume => setTimeout(resume, 0));
        const bytes = Math.min(1024, count - first) * stride;
        signal?.throwIfAborted();
        const table = directoryBytes.subarray(first * stride, first * stride + bytes);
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
            const script = scriptMemberName.test(name);
            const image = length && (!languagePack || section === 'grp' || section === 'bak') && imageName.test(name);
            if (!script && !image) continue;
            const key = (languagePack ? section + '/' : '') + name.toLowerCase();
            if (script) scripts.set(key, scripts.has(key) ? ambiguousScript : { offset, length, compressed: flag === 1 });
            if (image && !members.has(key)) members.set(key, { offset, length });
        }
    }
    return (name, icScript) => {
        if (icScript === undefined) return members.get(name);
        const splitIC = ukrainian && file.path.toLowerCase() === 'ua.pak';
        if (languagePack && splitIC && (!directories.has('script') || !directories.has('ic/script'))) throw error();
        const group = directories.size ? (icScript && splitIC ? 'ic/script' : 'script') : '';
        const script = scripts.get(languagePack ? group + '/' + name : name);
        if (script === ambiguousScript) throw error();
        return script;
    };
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

    async function lookup(path, name, format, signal, cachedOnly, languagePack = false, readRange = readAhead, icScript) {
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
                request = directory(file, format, languagePack, ukrainian, readRange, signal).then(index => {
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
        const member = members(name, icScript);
        signal?.throwIfAborted();
        return member ? { path: file.path, ...member } : null;
    }

    async function image(group, name, signal, cachedOnly, readRange) {
        if (name.length > 128 || !imageName.test(name)) return null;
        const base = group.replace(/^ic\//, '');
        const loose = files.get(group + '/' + name);
        if (loose && (files.has(base + '.pak') || files.has('ic/' + base + '.pak')))
            return { path: loose.path, offset: 0, length: loose.size };
        const patch = await lookup('patch.pak', name, 'KCAP', signal, cachedOnly, false, readRange);
        if (patch) return patch;
        if (translated && (base === 'grp' || base === 'bak')) {
            const member = await lookup(translation, base + '/' + name, 'KCAP', signal, cachedOnly, true, readRange);
            if (member) return member;
        }
        for (const path of group.startsWith('ic/') ? [group + '.pak'] : [base + '.pak', 'ic/' + base + '.pak']) {
            const member = await lookup(path, name, 'KCAP', signal, cachedOnly, false, readRange);
            if (member) return member;
        }
        return null;
    }

    async function findAsset(asset, signal, cachedOnly, readRange) {
        signal?.throwIfAborted();
        if (!asset || typeof asset.group !== 'string') return null;
        const group = asset.group.toLowerCase().replaceAll('\\', '/');
        const name = typeof asset.name === 'string' ? asset.name.toLowerCase() : '';
        if (imageGroup.test(group)) return image(group, name, signal, cachedOnly, readRange);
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
                const member = await lookup(path, candidate, 'LAC\0', signal, cachedOnly, false, readRange);
                if (member) return member;
            }
        }
        return null;
    }

    function resolve(asset, signal, readRange = readAhead) {
        return findAsset(asset, signal, false, readRange);
    }

    // undefined means resolving it would require IO, including waiting for an
    // unfinished directory. null means this mount is known to have no member.
    async function peek(asset, signal) {
        try { return await findAsset(asset, signal, true, readAhead); }
        catch (error) {
            if (error === cacheMiss) return undefined;
            throw error;
        }
    }

    async function scriptRange(scene, group, kind, signal, readRange = readAhead) {
        signal?.throwIfAborted();
        if (typeof scene !== 'string' || !sceneName.test(scene) || (kind !== 'bnr' && kind !== 'txt')) return null;
        let directory = '';
        if (group && typeof group === 'object') ({ group, directory } = group);
        if (typeof group !== 'string' || typeof directory !== 'string') return null;
        group = group.toLowerCase().replaceAll('\\', '/');
        directory = directory.toLowerCase();
        if (directory && directory !== 'ic') return null;
        const leaf = group.replace(/^ic\//, '');
        const alias = leaf === 'ck-gal' || leaf === 'script';
        if (!alias && (!translated || (leaf !== 'en' && !(ukrainian && leaf === 'ua')))) return null;
        if (directory && group !== leaf) return null;

        const name = scene.toLowerCase() + '.' + kind;
        const relativeGroup = directory ? directory + '/' + group : group;
        const ic = relativeGroup.startsWith('ic/');
        const source = language === 'zh-CN' ? 'ck-gal' : language === 'ja-JP' ? 'script' : null;
        if (!source && !translated) return null;
        const looseFolders = alias && translated ? ['script', ukrainian ? 'ua' : 'en'] : [source ?? leaf];
        for (const folder of looseFolders) {
            const loose = files.get((ic ? 'ic/' : '') + folder + '/' + name);
            if (loose) return loose.size ? { path: loose.path, offset: 0, length: loose.size, compressed: false } : null;
        }

        // The shared AOT loader tries the current directory's patch, the
        // named group, then IC/<group> (nested paths are not browser mounts).
        const read = (path, languagePack = false, icScript = false) =>
            lookup(path, name, 'KCAP', signal, false, languagePack, readRange, icScript);
        const patch = await read((directory ? directory + '/' : '') + 'patch.pak');
        if (patch?.length) return patch;
        if (source) {
            // Both Main aliases point to the selected root script pack. The
            // shared mount only creates an IC alias if that logical pack exists.
            if (ic && !files.has(relativeGroup + '.pak')) return null;
            const script = await read(source + '.pak');
            return script?.length ? script : null;
        }
        for (const scope of (ic ? [true] : [false, true])) {
            const localized = await read(translation, true, scope);
            if (localized?.length) return localized;
            const original = await read(scope ? 'ic/script.pak' : 'script.pak');
            if (original?.length) return original;
        }
        return null;
    }

    return { resolve, peek, scriptRange, decodeScript };
}
