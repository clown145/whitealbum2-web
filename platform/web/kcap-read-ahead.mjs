// KCAP offsets are stored ranges in the object, including compression headers.
// Only validated foreground/cache bytes enter the index. No independent fetch
// or decompression is needed to identify the member selected by the game.
const KiB = 1024;
const maxTable = 44 * 131072;
const stdioRefill = 1023;

export function createResourceReadAhead(path, size) {
  if (/\.pak$/i.test(path)) {
    if (!/^(?:IC\/)?[^/]+\.pak$/i.test(path) || /(?:^|\/)(?:bgm|se|voice|mv\d{3})\.pak$/i.test(path))
      return undefined;
    return new KcapReadAhead(path, size);
  }
  // The manifest gives the exact extent of a loose override. This buffer
  // cannot spill into another subtitle, image or script.
  return {
    observe() {},
    window(offset, length, cap) {
      return length ? Math.min(size - offset, cap) : 0;
    },
  };
}

export class KcapReadAhead {
  #fileSize;
  #initialWindow;
  #header = new Uint8Array(16);
  #headerMask = 0;
  #early = [];
  #earlyBytes = 0;
  #table;
  #seen;
  #prefix = 0;
  #directoryEnd = 0;
  #members;

  constructor(path, size) {
    this.#fileSize = size;
    // A normal probe covers the shipped directories in one GET. Unknown
    // patch banks and small replacement archives start with just the header.
    this.#initialWindow = /(?:^|\/)char\.pak$/i.test(path) ? 64 * KiB :
      /(?:^|\/)(?:ck-gal|fon|fnt|grp|bak|script)\.pak$/i.test(path) ? 32 * KiB : 16;
  }

  #finish(members) {
    this.#members = members;
    this.#header = this.#table = this.#seen = this.#early = undefined;
  }

  #copyRows(start, bytes) {
    const from = Math.max(16, start), to = Math.min(this.#directoryEnd, start + bytes.length);
    if (to <= from) return;
    const first = from - 16, end = to - 16;
    this.#table.set(bytes.subarray(from - start, to - start), first);
    if (first > this.#prefix) {
      this.#seen ??= new Uint8Array(this.#table.length);
      this.#seen.fill(1, first, end);
    } else if (end > this.#prefix) {
      this.#prefix = end;
      while (this.#seen?.[this.#prefix]) ++this.#prefix;
    }
  }

  observe(start, bytes, fileSize = this.#fileSize) {
    if (this.#members || !bytes.length) return;
    this.#fileSize = fileSize;
    if (!this.#directoryEnd) {
      for (let i = start; i < 16 && i < start + bytes.length; ++i) {
        this.#header[i] = bytes[i - start];
        this.#headerMask |= 1 << i;
      }
      if (this.#headerMask !== 65535) {
        // An overlapping or concurrent table read can finish before the four
        // count bytes. Retain only bounded potential directory data.
        const from = Math.max(16, start), end = Math.min(start + bytes.length, 16 + maxTable);
        if (end > from && this.#early.length < 64 && this.#earlyBytes + end - from <= maxTable) {
          this.#early.push([from, new Uint8Array(bytes.subarray(from - start, end - start))]);
          this.#earlyBytes += end - from;
        }
        return;
      }
      const header = new DataView(this.#header.buffer);
      const tableBytes = header.getUint32(12, true) * 44;
      if (header.getUint32(0, true) !== 0x5041434b || !tableBytes ||
          tableBytes > maxTable || 16 + tableBytes > fileSize) {
        this.#finish([]);
        return;
      }
      this.#directoryEnd = 16 + tableBytes;
      this.#table = new Uint8Array(tableBytes);
      for (const [offset, part] of this.#early) this.#copyRows(offset, part);
      this.#early = undefined;
    }
    this.#copyRows(start, bytes);
    if (this.#prefix !== this.#table.length) return;

    const view = new DataView(this.#table.buffer);
    const members = [];
    for (let row = 0; row < this.#table.length; row += 44) {
      const flags = view.getUint32(row, true);
      const offset = view.getUint32(row + 36, true);
      const size = view.getUint32(row + 40, true);
      if (offset < this.#directoryEnd || offset + size > fileSize ||
          (size && (flags > 1 || (flags === 1 && size < 8)))) {
        this.#finish([]);
        return;
      }
      // Shipped zero-sized directory markers sometimes have uninitialized flags.
      if (size) members.push({ offset, end: offset + size });
    }
    members.sort((a, b) => a.offset - b.offset);
    if (members.some((member, i) => i && members[i - 1].end > member.offset)) this.#finish([]);
    else this.#finish(members);
  }

  window(offset, length, cap = Infinity) {
    if (!length || !cap) return 0;
    if (this.#directoryEnd && (!this.#members || this.#members.length) && offset < this.#directoryEnd)
      return Math.min(cap, this.#directoryEnd - offset);
    if (!this.#members) {
      if (offset < 16) {
        const guess = this.#fileSize <= this.#initialWindow * 2 ? 16 : this.#initialWindow;
        return Math.min(cap, guess - offset);
      }
      return 0;
    }

    let lo = 0, hi = this.#members.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#members[mid].offset <= offset) lo = mid + 1;
      else hi = mid;
    }
    const member = this.#members[lo - 1];
    if (!member || offset >= member.end || offset + length > member.end) return 0;
    // musl's buffered fread consumes length-1 and a final 1024-byte refill.
    // The only bytes past the selected member are this one stdio refill.
    // Apply the window at *every* in-member offset, including after the first
    // cache block of a large raster. The next 4 KiB read must not restart a
    // sequence of exact 4 KiB requests for the remainder of the image.
    return Math.min(cap, this.#fileSize - offset, member.end - offset + stdioRefill);
  }
}
