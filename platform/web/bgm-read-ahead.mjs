// Observe the same authenticated bytes the game already read. A BGM bank's LAC
// directory is small (108 and 57 records in Main). Never warm across a member
// boundary, including when a replacement archive contains non-music members.
export class BgmDirectory {
  #fileSize;
  #data;
  #seen;
  #prefix = 0;
  #members;

  constructor(size) { this.#fileSize = size; }

  observe(offset, bytes) {
    if (this.#members || !bytes.length) return;
    const limit = Math.min(this.#fileSize, 8 + 1024 * 40);
    if (offset >= limit) return;
    this.#data ??= new Uint8Array(limit);
    this.#seen ??= new Uint8Array(limit);
    const size = Math.min(limit - offset, bytes.length);
    this.#data.set(bytes.subarray(0, size), offset);
    this.#seen.fill(1, offset, offset + size);
    while (this.#prefix < limit && this.#seen[this.#prefix]) this.#prefix++;
    if (this.#prefix < 8) return;
    const fields = new DataView(this.#data.buffer);
    const count = fields.getUint32(4, true);
    const tableEnd = 8 + count * 40;
    if (fields.getUint32(0, true) !== 0x0043414c || !count || tableEnd > limit) {
      this.#finish([]);
      return;
    }
    if (this.#prefix < tableEnd) return;
    const ranges = [];
    for (let row = 8; row < tableEnd; row += 40) {
      const size = fields.getUint32(row + 32, true), start = fields.getUint32(row + 36, true);
      if (start < tableEnd || start + size > this.#fileSize) { this.#finish([]); return; }
      if (!size) continue;
      let name = '';
      for (let i = 0; i < 31 && this.#data[row + i]; i++) name += String.fromCharCode(this.#data[row + i] ^ 255);
      ranges.push({ start, end: start + size, music: !this.#data[row + 31] && /^BGM_[0-9]{3}(?:_[AB])?\.OGG$/i.test(name) });
    }
    ranges.sort((a, b) => a.start - b.start);
    if (ranges.some((range, i) => i && ranges[i - 1].end > range.start)) this.#finish([]);
    else this.#finish(ranges.filter(range => range.music));
  }

  #finish(members) { this.#members = members; this.#data = this.#seen = undefined; }

  plan(start, length, cap) {
    const track = this.member(start, length);
    if (!track) return;
    const sequential = start === track.start || start === track.next;
    if (!sequential || start === track.start) track.offered = undefined;
    track.next = start + length;
    if (!sequential || cap <= length) return { track };
    const block = track.end - track.start <= cap ? cap : Math.min(cap, 512 * 1024);
    const index = Math.floor((start - track.start) / block);
    const end = Math.min(track.end, track.start + (index + 1) * block);
    // Begin filling the following block after a quarter of this block has been
    // consumed, while the remainder is available to the decoder from RAM.
    if (end < track.end && track.offered !== end && start + length >= end - 3 * block / 4) {
      track.offered = end;
      return { track, end, next: Math.min(track.end, end + block), block };
    }
    return { track, end };
  }

  member(start, length) {
    if (!this.#members || !Number.isSafeInteger(start) || !Number.isSafeInteger(length) || length < 1) return;
    let lo = 0, hi = this.#members.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.#members[mid].end <= start) lo = mid + 1;
      else hi = mid;
    }
    const track = this.#members[lo];
    if (track && track.start <= start && start + length <= track.end && !track.disabled) return track;
  }
}
