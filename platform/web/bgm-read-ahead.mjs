// Whole-file limits on packed LAC tables. Main's largest directory has 38,736
// rows. Keep only sorted offsets and lengths once the table has been observed.
const maxRows = 131072;
const headerBytes = 8;
const stride = 40;
const KiB = 1024, MiB = 1024 * KiB;
const startOfName = (data, at, prefix) => {
  for (let i = 0; i < prefix.length; i++) {
    const c = data[at + i] ^ 255;
    if ((c >= 65 && c <= 90 ? c + 32 : c) !== prefix.charCodeAt(i)) return false;
  }
  return true;
};

function audioRow(data, at, group) {
  let end = at;
  while (end < at + 31 && data[end]) end++;
  if (end - at < 5) return false;
  const ogg = startOfName(data, end - 4, '.ogg');
  if (group === 'voice') return ogg;
  if (group === 'se') return startOfName(data, at, 'se_') && (ogg || startOfName(data, end - 4, '.wav'));
  return ogg && startOfName(data, at, 'bgm_');
}

function bgmSegment(data, at) {
  let name = '';
  for (let i = 0; i < 31 && data[at + i]; i++) name += String.fromCharCode(data[at + i] ^ 255);
  const part = /^bgm_([0-9]{3})_([ab])\.ogg$/i.exec(name);
  if (!part) return 0;
  const n = Number(part[1]) + 1;
  return part[2].toLowerCase() === 'a' ? n : -n;
}

export function createAudioReadAhead(path, fileSize, allAudio = true) {
  const archive = /^(?:IC\/)?(BGM|VOICE|SE)\.PAK$/i.exec(path);
  if (archive) return new AudioReadAhead(fileSize, archive[1].toLowerCase(), false, allAudio);
  if (/\.(?:ogg|wav)$/i.test(path)) {
    const effect = /(?:^|\/)se(?:_|\/)/i.test(path);
    return new AudioReadAhead(fileSize, effect ? 'se' : 'loose', true);
  }
}

class AudioReadAhead {
  #size;
  #group;
  #header = new Uint8Array(headerBytes);
  #headerMask = 0;
  #early = [];
  #earlyBytes = 0;
  #table;
  #coverage = [];
  #spans;
  #pairs = new Map();
  #recent = new Map();
  #loose;
  #allAudio;
  #directoryEnd = 0;

  constructor(size, group, loose = false, allAudio = true) {
    this.#size = size;
    this.#group = group;
    this.#allAudio = allAudio;
    if (loose) this.#loose = { start: 0, end: size };
  }

  directoryWindow(offset, length, cap) {
    if (!length || !cap || !this.#allAudio || this.#loose) return 0;
    if (this.#spans) return offset < this.#directoryEnd ? Math.min(cap, this.#directoryEnd - offset) : 0;
    if (offset < headerBytes) return Math.min(cap, headerBytes - offset, this.#size - offset);
    if (!this.#table) return 0;
    const rowOffset = offset - headerBytes;
    const directoryEnd = this.#table.length;
    if (rowOffset >= directoryEnd) return 0;
    // A concurrently completed tail may already exist in memory or OPFS.
    // Extend only to the next observed row fragment.
    for (const [lo, hi] of this.#coverage) {
      if (hi <= rowOffset) continue;
      if (lo <= rowOffset) {
        if (rowOffset + length <= hi) return 0;
        continue;
      }
      return Math.min(cap, lo - rowOffset);
    }
    return Math.min(cap, directoryEnd - rowOffset);
  }

  observe(offset, bytes) {
    if (this.#loose || this.#spans || !bytes.length) return;
    if (!this.#table) {
      for (let i = offset; i < headerBytes && i < offset + bytes.length; i++) {
        this.#header[i] = bytes[i - offset];
        this.#headerMask |= 1 << i;
      }
      if (this.#headerMask !== 255) {
        // The directory and header reads can finish out of order. Retain
        // bounded pending fragments and copy only the possible table region.
        const lo = Math.max(offset, headerBytes);
        const hi = Math.min(offset + bytes.length, headerBytes + maxRows * stride, this.#size);
        if (lo < hi && this.#early.length < 128 && this.#earlyBytes + hi - lo <= maxRows * stride) {
          this.#early.push([lo, new Uint8Array(bytes.subarray(lo - offset, hi - offset))]);
          this.#earlyBytes += hi - lo;
        }
        return;
      }
      const fields = new DataView(this.#header.buffer);
      const count = fields.getUint32(4, true);
      if (fields.getUint32(0, true) !== 0x0043414c || !count || count > maxRows || headerBytes + count * stride > this.#size) {
        this.#finish();
        return;
      }
      this.#table = new Uint8Array(count * stride);
      for (const [at, data] of this.#early) this.#collect(at, data);
      this.#early = [];
    }
    this.#collect(offset, bytes);
    if (this.#coverage.length === 1 && this.#coverage[0][0] === 0 && this.#coverage[0][1] === this.#table.length) {
      this.#index();
    } else if (this.#coverage.length > 1024) {
      // A pathologically fragmented or malformed pack keeps exact reads.
      this.#finish();
    }
  }

  #collect(offset, bytes) {
    const lo = Math.max(0, offset - headerBytes);
    const hi = Math.min(this.#table.length, offset - headerBytes + bytes.length);
    if (lo >= hi) return;
    this.#table.set(bytes.subarray(lo + headerBytes - offset, hi + headerBytes - offset), lo);
    let left = lo, right = hi, i = 0;
    while (i < this.#coverage.length && this.#coverage[i][1] < left) i++;
    let j = i;
    while (j < this.#coverage.length && this.#coverage[j][0] <= right) {
      left = Math.min(left, this.#coverage[j][0]); right = Math.max(right, this.#coverage[j][1]); j++;
    }
    this.#coverage.splice(i, j-i, [left,right]);
  }

  #index() {
    const data = this.#table, fields = new DataView(data.buffer), count = data.length / stride;
    const dataStart = headerBytes + data.length;
    const offset = i => fields.getUint32(i * stride + 36, true);
    const size = i => fields.getUint32(i * stride + 32, true);
    // Unsorted replacement archives are legal. Sort only the integer indices,
    // and validate even ineligible rows before accepting a single media span.
    const order = new Uint32Array(count);
    let sorted = true;
    for (let i = 0; i < count; i++) {
      order[i] = i;
      if (i && offset(i) < offset(i - 1)) sorted = false;
    }
    if (!sorted) order.sort((a, b) => offset(a) - offset(b));
    const spans = new Uint32Array(2 * count);
    const bgmParts = new Map();
    let used = 0, previousEnd = dataStart;
    for (const i of order) {
      const start = offset(i), length = size(i), end = start + length;
      const at = i * stride, flags = data[at + 31];
      if (start < dataStart || end > this.#size || (length && start < previousEnd) ||
          flags > 1 || (flags === 1 && length < 4)) { this.#finish(); return; }
      if (!length) continue;
      // A packed member still has a precise stored extent. The game reads
      // the LZSS size prefix followed by this same span, then decodes it.
      const audio = (flags === 0 || this.#allAudio) && audioRow(data, at, this.#group);
      const segment = audio && flags === 0 && this.#group === 'bgm' ? bgmSegment(data, at) : 0;
      if (audio) {
        // Ambiguous duplicate names disable the pairing for this ID.
        if (segment) bgmParts.set(segment, bgmParts.has(segment) ? null : { start, end });
        spans[used++] = start; spans[used++] = length;
      }
      previousEnd = end;
    }
    for (const [number, intro] of bgmParts) {
      const loop = bgmParts.get(-number);
      if (number > 0 && intro && loop) this.#pairs.set(intro.end, loop);
    }
    this.#finish(spans.subarray(0, used));
  }

  #finish(spans) {
    if (!spans) this.#pairs.clear();
    if (spans) this.#directoryEnd = headerBytes + this.#table.length;
    this.#spans = spans ?? new Uint32Array();
    this.#table = undefined; this.#early = []; this.#coverage = [];
  }

  member(start, length) {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length < 1 || start < 0 || start + length > this.#size) return;
    if (this.#loose) return this.#loose;
    if (!this.#spans) return;
    const spans = this.#spans;
    let lo = 0, hi = spans.length / 2;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1, pos = mid * 2;
      if (spans[pos] + spans[pos + 1] <= start) lo = mid + 1;
      else hi = mid;
    }
    const at = lo * 2;
    if (at >= spans.length || spans[at] > start || start + length > spans[at] + spans[at + 1]) return;
    let track = this.#recent.get(at);
    if (!track) {
      track = { start: spans[at], end: spans[at] + spans[at + 1] };
      // Only active voices, SE channels and crossfading tracks need cursors.
      if (this.#recent.size >= 64) this.#recent.delete(this.#recent.keys().next().value);
    } else this.#recent.delete(at);
    this.#recent.set(at, track);
    return track;
  }

  plan(start, length, cap) {
    const track = this.member(start, length);
    if (!track) return;
    cap = Math.min(cap, this.#group === 'se' ? 4 * MiB : MiB);
    // musl's small stdio refill can repeat up to 1023 bytes at the front
    // of the next decoder read. Count only reads advancing past that tail.
    const consecutive = start <= track.next && track.next - start <= 1023 && start + length > track.next;
    const head = start === track.start;
    if (!consecutive || head) {
      track.offered = undefined; track.follow = undefined;
      track.runStart = start;
    }
    track.next = start + length;
    const runBytes = track.next - track.runStart;
    if ((!head && !consecutive) || cap <= length) return { track, followStart: track.follow?.start, followEnd: track.follow?.end };
    const size = track.end - track.start;
    const block = size <= cap ? size : Math.min(cap, this.#group === 'se' ? 2 * MiB : 512 * KiB);
    const index = Math.floor((start - track.start) / block);
    const end = Math.min(track.end, track.start + (index + 1) * block);
    const result = { track, end, block };
    if (end < track.end && track.offered !== end && start + length >= end - 3 * block / 4) {
      track.offered = end;
      result.next = Math.min(track.end, end + block);
    } else if (end === track.end && consecutive) {
      // Decoder metadata often probes the tail without playing. Require both
      // playback reaching the last quarter and a sustained contiguous run
      // before warming the first block of the matching _B stream.
      const fromEnd = track.end - (start + length);
      const pair = this.#pairs.get(track.end);
      if (pair && track.runStart <= track.start + size / 2 && fromEnd <= Math.min(size / 4, 128 * KiB) &&
          runBytes >= Math.min(size / 2, 64 * KiB)) {
        track.follow = pair;
        if (track.offered !== end) {
          track.offered = end;
          result.nextStart = pair.start;
          const pairSize = pair.end - pair.start;
          result.next = pairSize <= cap ? pair.end : pair.start + Math.min(cap, 512 * KiB);
        }
      }
    }
    result.followStart = track.follow?.start;
    result.followEnd = track.follow?.end;
    return result;
  }
}

// Existing BGM-only callers can opt in independently of voice and effects.
export class BgmDirectory extends AudioReadAhead {
  constructor(size) { super(size, 'bgm', false, false); }
}
