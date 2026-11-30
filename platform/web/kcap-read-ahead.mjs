// The guest opens a KCAP member with several tiny reads before it consumes the
// image, script or font. Learn its stored byte extent from the normal header
// download. Unrecognized directories keep the original exact-range behavior.
export class KcapReadAhead {
  #members = [];

  constructor(path) {
    this.headerBytes = /(?:^|\/)char\.pak$/i.test(path) ? 65536 : 32768;
  }

  observe(start, bytes, fileSize) {
    if (start !== 0 || bytes.length < 16 || bytes[0] !== 75 || bytes[1] !== 67 ||
        bytes[2] !== 65 || bytes[3] !== 80) return;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const end = 16 + view.getUint32(12, true) * 44;
    if (end > bytes.length) return;
    const members = [];
    for (let row = 16; row < end; row += 44) {
      const offset = view.getUint32(row + 36, true);
      const size = view.getUint32(row + 40, true);
      if (!size) continue;
      if (offset < end || offset + size > fileSize || view.getUint32(row, true) > 1) return;
      members.push({ offset, end: offset + size });
    }
    members.sort((a, b) => a.offset - b.offset);
    if (members.some((member, i) => i && members[i - 1].end > member.offset)) return;
    this.#members = members;
  }

  window(offset, length) {
    if (!length) return 0;
    if (offset === 0 && length <= 4096) return this.headerBytes;
    let lo = 0, hi = this.#members.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#members[mid].offset <= offset) lo = mid + 1;
      else hi = mid;
    }
    const member = this.#members[lo - 1];
    if (!member || offset >= member.end || offset + length > member.end) return 0;
    // musl's buffered fread reads length-1 followed by a 1024-byte refill.
    // Include its trailing 1023 bytes so the final byte of an image does
    // not stall the guest on a second round trip. The store clamps at EOF.
    const withRefill = member.end - offset + 1023;
    if (offset + length >= member.end - 1) return withRefill;
    if (offset - member.offset < 4096 && length <= 4096) return Math.min(512 * 1024, withRefill);
    return 0;
  }
}
