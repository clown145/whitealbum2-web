// Read-only lookahead for the Main game's version 20 LSCR (engine/script_runtime.cpp).
// Inputs are immutable scene bytes and the NEXT instruction from the live AOT frame.
// Hints describe logical assets. Archive choice, cache limits and fetches belong to the caller.
const programs = new WeakMap();
const textTables = new WeakMap();
const maxScriptBytes = 2 * 1024 * 1024;
const maxScanBytes = 16 * 1024;
const maxHints = 64;
const maxLinesAhead = 40;
const maxTextEntries = 4196;
const defaultText = Symbol('LSCR default text');
const prefixes = 'har kaz set koh izu mar a a a a tak ioo chi pap mam oto you tan shi tom sat hon nak say aco mih mhh ueh yos tan ham mat kiz suz saw miy yan mas'.split(' ');

// Main's known straight-line callbacks and their argument counts. Handle SLoad
// separately; SCall/call, GoTitle, choices and unknown extensions are barriers.
const arity = new Map([
    [3,0], [18,0],
    [130,3], [131,3], [132,1], [133,3], [134,0], [135,0], [136,2],
    [137,2], [138,5], [139,6], [140,2], [141,2], [142,3], [143,2], [144,1], [145,1],
    [146,9], [147,9], [148,9], [149,9], [150,5], [151,0], [152,5], [153,4],
    [154,8], [155,6], [156,3], [157,1], [158,4], [159,1], [160,0], [161,2], [162,0], [163,0],
    [164,2], [165,6], [166,2], [167,3], [168,2], [169,1], [170,1], [171,2], [172,2],
    [173,6], [174,5], [175,0], [193,2], [194,3], [195,0], [196,1],
    [198,1], [199,2], [200,1], [204,0], [205,0], [206,0], [207,0],
    [210,5], [211,7], [212,6], [213,0], [214,2], [215,1], [216,8],
    [219,0], [220,1], [221,2], [222,0], [223,2], [224,2], [225,11],
    [226,11], [227,11], [228,11], [229,7], [230,6], [231,6], [232,5],
    [233,2], [234,2], [235,3], [236,4],
]);

function indexProgram(bytes) {
    if (bytes.length < 12 || bytes.length > maxScriptBytes || bytes.length % 4) return null;
    const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const word = at => data.getUint32(at, true);
    if (word(0) !== 0x5243534c || word(4) !== 20) return null;
    const labelCount = word(8);
    const start = 12 + 8 * labelCount;
    if (labelCount > 256 || start >= bytes.length) return null;

    const boundaries = new Uint8Array(bytes.length / 4);
    for (let at = start; at < bytes.length;) {
        if (bytes.length - at < 8) return null;
        const kind = word(at);
        const argument = word(at + 4);
        let length = 8;
        if (kind === 0) {
            if (argument > 16) return null;
            if (argument === 2) length = 16;
            if (argument === 3 || argument === 6 || argument === 12) length = 12;
            if (argument === 5) length = 24;
            if (argument === 7) {
                if (bytes.length - at < 16 || word(at + 8) > 64) return null;
                length = 16 + 8 * word(at + 8);
            }
        } else if (kind === 5) {
            length = 12;
        } else if (kind > 6) {
            return null;
        }
        if (length > bytes.length - at) return null;
        boundaries[at / 4] = length / 4;
        at += length;
    }
    const labels = new Map();
    for (let i = 0; i < labelCount; i++) {
        const entry = 12 + i * 8;
        const id = data.getInt32(entry, true);
        const offset = word(entry + 4);
        if (offset % 4 || !boundaries[offset / 4]) return null;
        if (!labels.has(id)) labels.set(id, offset);
    }
    return { data, boundaries, labels };
}

const within = (n, low, high) => Number.isInteger(n) && n >= low && n <= high;
const padded = (n, digits) => String(n).padStart(digits, '0');
const isText = value => value === defaultText || Number.isInteger(value?.textIndex);

// Match the LSCR parser's comma, first NUL, empty fields and game-specific
// Shift-JIS lead-byte handling. Only a transfer's target needs decoding.
function indexText(bytes) {
    if (bytes.length > maxScriptBytes) return null;
    const entries = [];
    let start = 0;
    let end = 0;
    for (; end < bytes.length && bytes[end]; end++) {
        const byte = bytes[end];
        if ((within(byte, 0x81, 0x9f) || within(byte, 0xe0, 0xea) || byte === 0xf0) && bytes[end + 1]) {
            end++;
        } else if (byte === 0x2c) {
            if (entries.length === maxTextEntries - 1) return null;
            entries.push([start, end]);
            start = end + 1;
        }
    }
    entries.push([start, end]);
    return entries;
}

function sceneTransfer(stack, text, line, state) {
    const label = stack.pop();
    const source = stack.pop();
    if (!within(label, -0x80000000, 0x7fffffff) || !within(source?.textIndex, 0, maxTextEntries - 1)) return null;
    if (text === undefined) return { kind: 'text', line };
    if (!(text instanceof Uint8Array)) return null;
    if (!textTables.has(text)) textTables.set(text, indexText(text));
    const entry = textTables.get(text)?.[source.textIndex];
    if (!entry || !within(entry[1] - entry[0], 1, 63)) return null;
    const [start, end] = entry;
    const scene = String.fromCharCode(...text.subarray(start, end));
    if (scene[0] === '-' || /[^A-Za-z0-9_-]/.test(scene)) return null;
    // Main SLoad replaces the root VM and sets its PC. The script-controlled
    // time and voice values live outside that VM and carry into the target.
    return { kind: 'scene', scene, label, line, state: { voiceChapter: state.chapter,
        voiceOffset: state.voiceOffset, timeMode: state.time, speaker: state.speaker } };
}

function collect(id, args, state, emit) {
    const [a, b, c, d, e, f] = args;
    switch (id) {
    case 137: // VI: a chapter override also resets the line offset.
        if (b !== -1) {
            state.chapter = b;
            // A dynamic chapter might resolve to -1 and retain both values.
            state.voiceOffset = Number.isInteger(b) ? 0 : undefined;
        }
        break;
    case 215: // VA -> 0x406120 (zero resets, other values accumulate).
        if (a === 0) state.voiceOffset = 0;
        else if (Number.isInteger(a) && Number.isInteger(state.voiceOffset)) {
            state.voiceOffset = (state.voiceOffset + a) | 0;
        } else state.voiceOffset = undefined;
        break;
    case 142: // W retains the speaker for -1.
        if (a !== -1) state.speaker = a;
        break;
    case 144: case 223: // WN/WN2 may select by name, independent of the displayed text.
        state.speaker = isText(a) && id === 223 ? b : a;
        break;
    case 145: case 224:
        state.speaker = id === 224 ? b : undefined;
        break;
    case 138: case 139: { // VV(speaker, gain, mode, channel, line), VX has an explicit chapter.
        const speaker = a === -1 ? state.speaker : a;
        const chapter = id === 138 || b === -1 ? state.chapter : b;
        const channel = id === 138 ? d : f;
        if (!within(speaker, 0, 99) || !within(chapter, 0, 9999) || !within(channel, 0, 3) ||
            !Number.isInteger(e) || !Number.isInteger(state.voiceOffset)) break;
        const n = e + state.voiceOffset;
        if (within(n, 0, 9999)) {
            emit({ kind: 'voice', group: 'voice', channel,
                name: padded(chapter, 4) + '_' + padded(n, 4) + '_' + padded(speaker, 2) + '.ogg' });
        }
        break;
    }
    case 158: case 232:
        if (within(a, 0, 199) && Number.isInteger(c)) {
            emit({ kind: 'bgm', group: 'bgm', id: a, loop: c === 0 });
        }
        break;
    case 164:
        if (within(a, 0, 9999)) emit({ kind: 'se', group: 'se', id: a });
        break;
    case 165:
        // Mode 2 starts a sound already prepared on this channel.
        if (within(a, 0, 15) && within(b, 0, 9999) && (f === 0 || f === 1)) {
            emit({ kind: 'se', group: 'se', id: b, channel: a });
        }
        break;
    case 170:
        state.time = a;
        break;
    case 146: case 147: case 148: case 149: case 225: case 226: case 227: case 228: {
        const event = id === 148 || id === 149 || id === 227 || id === 228;
        if (within(c, 0, 9)) {
            if (event && within(b, 0, 99999)) {
                const prefix = id === 148 || id === 227 ? 'v' : 'h';
                emit({ kind: 'event', group: 'grp', name: prefix + padded(b * 10 + c, 6) + '.tga' });
            } else if (!event && within(b, 0, 9999) && within(state.time, 0, 9)) {
                emit({ kind: 'background', group: 'bak', name: 'B' + padded(b, 4) + c + state.time + '.tga' });
            }
        }
        if (Number.isInteger(a) && a >= 128 && (a & ~0x19ff) === 0 && Number.isInteger(d) && d > 0) {
            emit({ kind: 'mask', group: 'grp', name: 'f0' + padded(a & 0x7f, 3) + '.bmp' });
        }
        break;
    }
    case 154: case 155: case 216:
        if (within(a, 0, prefixes.length - 1) && within(b, 0, 999999)) {
            emit({ kind: 'character', group: 'char', name: prefixes[a] + padded(b, 6) + '.tga' });
        }
        break;
    }
}

// Only integer atoms and static integer +/- are needed for these resource names.
// Reads of locals/globals, text payloads and callback results never execute or resolve.
// An unknown pre-existing stack value (including from a suspended call) stays unknown.
function expression(op, stack) {
    if (op === 30) { stack.pop(); return true; }
    if (op === 28 || op === 29) return true;
    if (op === 23 || op === 24) {
        const a = stack.pop();
        stack.push(Number.isInteger(a) ? (op === 23 ? -a | 0 : Number(a === 0)) : undefined);
        return true;
    }
    if (op >= 8 && op <= 22) {
        const b = stack.pop(), a = stack.pop();
        if (Number.isInteger(a) && Number.isInteger(b) && (op === 16 || op === 17)) {
            stack.push(op === 16 ? (a + b) | 0 : (a - b) | 0);
        } else stack.push(undefined);
        return true;
    }
    return false;
}

export function scanStory(position) {
    const hints = [];
    const result = { hints, next: null };
    if (!position || !(position.bytes instanceof Uint8Array)) return result;
    const { bytes, offset, label, command, continuation, text, firstLine = 1, maxLines = 10 } = position;
    if (!Number.isInteger(maxLines)) return result;
    const lastLine = Math.min(maxLines, maxLinesAhead);
    if (!within(firstLine, 1, lastLine)) return result;
    if (!programs.has(bytes)) programs.set(bytes, indexProgram(bytes));
    const source = programs.get(bytes);
    if (!source) return result;
    const { data, boundaries, labels } = source;
    let at = label === undefined ? offset : labels.get(label);
    if (!Number.isSafeInteger(at) || at % 4 || !boundaries[at / 4]) return result;
    if (continuation && (label !== undefined || at < 8 || boundaries[(at - 8) / 4] !== 2 ||
        data.getUint32(at - 8, true) !== 4 || data.getUint32(at - 4, true) !== command || !arity.has(command))) return result;
    const state = { chapter: position.voiceChapter, voiceOffset: position.voiceOffset,
        time: position.timeMode, speaker: position.speaker };
    const stack = [], visited = new Set();
    let line = firstLine;
    let scanBytes = 0;
    while (at < bytes.length && line <= lastLine && hints.length < maxHints) {
        const end = at + 4 * boundaries[at / 4];
        scanBytes += end - at;
        if (scanBytes > maxScanBytes || visited.has(at)) break;
        visited.add(at);
        const kind = data.getUint32(at, true);
        const value = data.getUint32(at + 4, true);
        switch (kind) {
        case 0: {
            if (value === 12) {
                const target = data.getUint32(at + 8, true);
                if (target % 4 || !boundaries[target / 4]) return result;
                at = target;
                continue;
            }
            if (value !== 0 && value !== 8 && value !== 9) return result;
            break;
        }
        case 1: case 2: case 3:
            stack.push(kind === 3 ? { textIndex: value } : undefined);
            break;
        case 4: {
            if (value === 0) {
                result.next = sceneTransfer(stack, text, line, state);
                return result;
            }
            const count = arity.get(value);
            if (count === undefined) return result;
            const args = new Array(count);
            for (let n = count - 1; n >= 0; n--) args[n] = stack.pop();
            collect(value, args, state, hint => {
                if (hints.length < maxHints) hints.push({ ...hint, line, offset: at });
            });
            // Advance on every message, including silent lines and UI text pages.
            if (value === 130 || value === 131 || value === 133) line++;
            stack.push(undefined);
            break;
        }
        case 5: {
            const raw = data.getInt32(at + 8, true);
            if (!within(value, 1, 5) || (value === 5 && raw !== -1)) return result;
            // A binary32 or string literal cannot establish an integer identity.
            stack.push(value <= 3 ? raw : value === 5 ? defaultText : undefined);
            break;
        }
        case 6:
            if (!expression(value, stack)) return result;
            break;
        }
        if (stack.length > 255) return result;
        at = end;
    }
    return result;
}

export function predictStory(position) {
    return scanStory(position).hints;
}
