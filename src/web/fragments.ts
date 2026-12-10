/**
 * Makes amhelper's fragmented M4A seekable, and its length right (see
 * `clearMovieDurations`). amhelper writes `moov` and
 * then one-second `moof`+`mdat` pairs with no index, which ExoPlayer cannot
 * seek in at all and other players only by reading the whole file. A
 * `sidx` in front of the first `moof` lists every fragment's size and
 * length, the index DASH and HLS fMP4 players already read.
 *
 * Inserting a box moves every fragment, which is safe only when fragment
 * data offsets are relative to their own `moof` (no
 * `base-data-offset-present`), as amhelper writes them.
 */

interface Box {
  type: string;
  /** Offset of the box itself. */
  start: number;
  /** Offset of its payload. */
  body: number;
  /** Offset just past its end. */
  end: number;
}

function boxes(
  bytes: Uint8Array,
  view: DataView,
  from: number,
  to: number,
): Box[] {
  const out: Box[] = [];
  let offset = from;
  while (offset + 8 <= to) {
    let size = view.getUint32(offset);
    const type = String.fromCharCode(...bytes.subarray(offset + 4, offset + 8));
    let header = 8;
    if (size === 1) {
      if (offset + 16 > to) break;
      size = Number(view.getBigUint64(offset + 8));
      header = 16;
    } else if (size === 0) {
      size = to - offset;
    }
    if (size < header || offset + size > to) break;
    out.push({
      type,
      start: offset,
      body: offset + header,
      end: offset + size,
    });
    offset += size;
  }
  return out;
}

function child(
  bytes: Uint8Array,
  view: DataView,
  box: Box | undefined,
  type: string,
): Box | undefined {
  if (!box) return undefined;
  return boxes(bytes, view, box.body, box.end).find((b) => b.type === type);
}

function children(
  bytes: Uint8Array,
  view: DataView,
  box: Box,
  type: string,
): Box[] {
  return boxes(bytes, view, box.body, box.end).filter((b) => b.type === type);
}

/** The total duration (in track timescale units) of one `traf`. */
function trafDuration(
  bytes: Uint8Array,
  view: DataView,
  traf: Box,
  trexDuration: number,
): number | null {
  const tfhd = child(bytes, view, traf, "tfhd");
  if (!tfhd) return null;
  const tfhdFlags = view.getUint32(tfhd.body) & 0xffffff;
  // Absolute data offsets would point past an inserted box.
  if (tfhdFlags & 0x1) return null;
  let defaultDuration = trexDuration;
  if (tfhdFlags & 0x8) {
    const at =
      tfhd.body + 8 + (tfhdFlags & 0x1 ? 8 : 0) + (tfhdFlags & 0x2 ? 4 : 0);
    defaultDuration = view.getUint32(at);
  }
  let total = 0;
  for (const trun of children(bytes, view, traf, "trun")) {
    const flags = view.getUint32(trun.body) & 0xffffff;
    const count = view.getUint32(trun.body + 4);
    let at = trun.body + 8 + (flags & 0x1 ? 4 : 0) + (flags & 0x4 ? 4 : 0);
    const fields = [0x100, 0x200, 0x400, 0x800].filter((f) => flags & f).length;
    if (!(flags & 0x100)) {
      total += count * defaultDuration;
      continue;
    }
    if (at + count * fields * 4 > trun.end) return null;
    for (let i = 0; i < count; i++, at += fields * 4)
      total += view.getUint32(at);
  }
  return total;
}

/**
 * Zeroes the `mvhd`, `tkhd` and `mdhd` durations of a fragmented M4A, in
 * place; true when it found a `moov` to clear. In a fragmented file those
 * count only the samples in `moov` itself, which has none, but amhelper
 * writes the whole song's length there, and AVFoundation adds the
 * fragments to it: a song shows twice its length. The `sidx` (or the
 * fragments) give the length instead. Nothing moves, so this is safe on any
 * file `indexFragments` would refuse.
 */
export function clearMovieDurations(bytes: Uint8Array): boolean {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = boxes(bytes, view, 0, bytes.length);
  const moov = top.find((b) => b.type === "moov");
  if (!moov || !top.some((b) => b.type === "moof")) return false;
  // Duration sits after the creation/modification times (and the
  // timescale, or tkhd's track id and reserved word), 64-bit in version 1.
  const clear = (box: Box | undefined, v0: number, v1: number) => {
    if (!box || box.body + 4 > box.end) return;
    const version = bytes[box.body];
    const at = box.body + (version === 1 ? v1 : v0);
    const width = version === 1 ? 8 : 4;
    if (at + width <= box.end) bytes.fill(0, at, at + width);
  };
  clear(child(bytes, view, moov, "mvhd"), 16, 24);
  for (const trak of children(bytes, view, moov, "trak")) {
    clear(child(bytes, view, trak, "tkhd"), 20, 28);
    const mdia = child(bytes, view, trak, "mdia");
    clear(child(bytes, view, mdia, "mdhd"), 16, 24);
  }
  return true;
}

/**
 * The file with a `sidx` before its first `moof`, or null when it is not a
 * fragmented M4A this can index (or already has an index).
 */
export function indexFragments(bytes: Uint8Array): Uint8Array | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const top = boxes(bytes, view, 0, bytes.length);
  if (top.some((b) => b.type === "sidx" || b.type === "mfra")) return null;
  const moov = top.find((b) => b.type === "moov");
  const moofs = top.filter((b) => b.type === "moof");
  if (!moov || moofs.length === 0 || moofs.length > 0xffff) return null;

  const trak = child(bytes, view, moov, "trak");
  const tkhd = child(bytes, view, trak, "tkhd");
  const mdhd = child(bytes, view, child(bytes, view, trak, "mdia"), "mdhd");
  if (!tkhd || !mdhd) return null;
  const trackId = view.getUint32(
    tkhd.body + (bytes[tkhd.body] === 1 ? 20 : 12),
  );
  const timescale = view.getUint32(
    mdhd.body + (bytes[mdhd.body] === 1 ? 20 : 12),
  );
  const trex = child(bytes, view, child(bytes, view, moov, "mvex"), "trex");
  const trexDuration = trex ? view.getUint32(trex.body + 12) : 0;
  if (!timescale) return null;

  const references: { size: number; duration: number }[] = [];
  let earliest: bigint | null = null;
  for (let i = 0; i < moofs.length; i++) {
    const moof = moofs[i];
    const traf = child(bytes, view, moof, "traf");
    if (!traf) return null;
    const duration = trafDuration(bytes, view, traf, trexDuration);
    if (duration === null || duration > 0xffffffff) return null;
    if (earliest === null) {
      const tfdt = child(bytes, view, traf, "tfdt");
      earliest = !tfdt
        ? 0n
        : bytes[tfdt.body] === 1
          ? view.getBigUint64(tfdt.body + 4)
          : BigInt(view.getUint32(tfdt.body + 4));
    }
    const next = i + 1 < moofs.length ? moofs[i + 1].start : bytes.length;
    const size = next - moof.start;
    if (size > 0x7fffffff) return null;
    references.push({ size, duration });
  }

  const sidxSize = 12 + 8 + 8 + 8 + 4 + references.length * 12;
  const sidx = new Uint8Array(sidxSize);
  const out = new DataView(sidx.buffer);
  out.setUint32(0, sidxSize);
  sidx.set([0x73, 0x69, 0x64, 0x78], 4); // "sidx"
  out.setUint32(8, 0x01000000); // version 1, no flags
  out.setUint32(12, trackId);
  out.setUint32(16, timescale);
  out.setBigUint64(20, earliest ?? 0n);
  out.setBigUint64(28, 0n); // first fragment right after the sidx
  out.setUint16(36, 0);
  out.setUint16(38, references.length);
  references.forEach((ref, i) => {
    const at = 40 + i * 12;
    out.setUint32(at, ref.size); // reference_type 0: media
    out.setUint32(at + 4, ref.duration);
    out.setUint32(at + 8, 0x90000000); // starts with a SAP of type 1
  });

  const first = moofs[0].start;
  const result = new Uint8Array(bytes.length + sidxSize);
  result.set(bytes.subarray(0, first), 0);
  result.set(sidx, first);
  result.set(bytes.subarray(first), first + sidxSize);
  return result;
}
