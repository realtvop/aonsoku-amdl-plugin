import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PreviewCache, PreviewServer, parseRange } from "../src/web/cache";
import { clearMovieDurations, indexFragments } from "../src/web/fragments";

function u32(value: number) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}
function u64(value: bigint) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, value);
  return out;
}
function box(type: string, ...parts: Uint8Array[]) {
  const size = 8 + parts.reduce((sum, p) => sum + p.length, 0);
  const out = new Uint8Array(size);
  out.set(u32(size), 0);
  out.set(new TextEncoder().encode(type), 4);
  let at = 8;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}
const versionFlags = (version: number, flags: number) =>
  u32((version << 24) | flags);
const concat = (...parts: Uint8Array[]) =>
  new Uint8Array(Bun.concatArrayBuffers(parts));

/**
 * A two-fragment AAC-like fMP4 as amhelper writes it, with the whole
 * song's length in `moov` (mvhd 600 at 1000, tkhd 600, mdhd 26460 at
 * 44100 in a version 1 box).
 */
function fragmented(durations: number[][]) {
  const moov = box(
    "moov",
    box(
      "mvhd",
      versionFlags(0, 0),
      u32(1),
      u32(2),
      u32(1000),
      u32(600),
      new Uint8Array(80),
    ),
    box(
      "trak",
      box(
        "tkhd",
        versionFlags(0, 3),
        u32(1),
        u32(2),
        u32(7),
        u32(0),
        u32(600),
        new Uint8Array(60),
      ),
      box(
        "mdia",
        box(
          "mdhd",
          versionFlags(1, 0),
          u64(1n),
          u64(2n),
          u32(44100),
          u64(26460n),
          u32(0),
        ),
      ),
    ),
    box(
      "mvex",
      box(
        "trex",
        versionFlags(0, 0),
        u32(7),
        u32(1),
        u32(1024),
        u32(0),
        u32(0),
      ),
    ),
  );
  let time = 0n;
  const fragments = durations.map((samples, i) => {
    const trun = box(
      "trun",
      versionFlags(0, 0x000301),
      u32(samples.length),
      u32(0),
      ...samples.flatMap((d) => [u32(d), u32(10)]),
    );
    const moof = box(
      "moof",
      box("mfhd", versionFlags(0, 0), u32(i + 1)),
      box(
        "traf",
        box("tfhd", versionFlags(0, 0x020000), u32(7)),
        box("tfdt", versionFlags(1, 0), u64(time)),
        trun,
      ),
    );
    time += BigInt(samples.reduce((a, b) => a + b, 0));
    return concat(
      moof,
      box("mdat", new Uint8Array(samples.length * 10).fill(i + 1)),
    );
  });
  return {
    file: concat(
      box("ftyp", new TextEncoder().encode("iso6")),
      moov,
      ...fragments,
    ),
    moov,
    fragments,
  };
}

describe("seek index", () => {
  test("a sidx before the first moof lists every fragment", () => {
    const { file, fragments } = fragmented([
      [1024, 1024, 1024],
      [1024, 512],
    ]);
    const indexed = indexFragments(file) as Uint8Array;
    expect(indexed).not.toBeNull();
    const view = new DataView(indexed.buffer);
    const firstMoof = file.length - fragments[0].length - fragments[1].length;
    expect(
      new TextDecoder().decode(indexed.subarray(firstMoof + 4, firstMoof + 8)),
    ).toBe("sidx");
    const sidxSize = view.getUint32(firstMoof);
    expect(sidxSize).toBe(40 + 2 * 12);
    expect(view.getUint32(firstMoof + 12)).toBe(7); // track id
    expect(view.getUint32(firstMoof + 16)).toBe(44100); // timescale
    expect(view.getUint16(firstMoof + 38)).toBe(2);
    expect(view.getUint32(firstMoof + 40)).toBe(fragments[0].length);
    expect(view.getUint32(firstMoof + 44)).toBe(3072);
    expect(view.getUint32(firstMoof + 52)).toBe(fragments[1].length);
    expect(view.getUint32(firstMoof + 56)).toBe(1536);
    // Everything else is byte for byte what it was.
    expect(indexed.subarray(0, firstMoof)).toEqual(file.subarray(0, firstMoof));
    expect(indexed.subarray(firstMoof + sidxSize)).toEqual(
      file.subarray(firstMoof),
    );
  });

  test("files it cannot index safely stay as they are", () => {
    const { file } = fragmented([[1024]]);
    const indexed = indexFragments(file) as Uint8Array;
    expect(indexFragments(indexed)).toBeNull(); // already indexed
    expect(
      indexFragments(new TextEncoder().encode("not an mp4 at all")),
    ).toBeNull();
    // An absolute base-data-offset would point past the inserted box.
    const absolute = file.slice();
    const at = Buffer.from(absolute).indexOf("tfhd") + 4;
    absolute.set(versionFlags(0, 0x000001), at);
    expect(indexFragments(absolute)).toBeNull();
  });
});

describe("movie durations", () => {
  test("mvhd, tkhd and mdhd say nothing of the fragments' length", () => {
    const { file } = fragmented([[1024], [1024]]);
    const cleared = file.slice();
    expect(clearMovieDurations(cleared)).toBe(true);
    const view = new DataView(cleared.buffer);
    const at = (type: string) => Buffer.from(cleared).indexOf(type) + 4;
    expect(view.getUint32(at("mvhd") + 16)).toBe(0);
    expect(view.getUint32(at("mvhd") + 12)).toBe(1000); // timescale kept
    expect(view.getUint32(at("tkhd") + 20)).toBe(0);
    expect(view.getUint32(at("tkhd") + 12)).toBe(7); // track id kept
    expect(view.getBigUint64(at("mdhd") + 24)).toBe(0n);
    expect(view.getUint32(at("mdhd") + 20)).toBe(44100);
    // Only those bytes changed.
    const changed = [...file.keys()].filter((i) => file[i] !== cleared[i]);
    expect(changed.length).toBeGreaterThan(0);
    expect(changed.length).toBeLessThanOrEqual(4 + 4 + 8);
    // The index still reads the timescale and fragments.
    expect(indexFragments(cleared)).not.toBeNull();
  });

  test("files that are not fragmented M4A stay as they are", () => {
    const { moov } = fragmented([[1024]]);
    const plain = concat(box("ftyp", new TextEncoder().encode("iso6")), moov);
    const copy = plain.slice();
    expect(clearMovieDurations(copy)).toBe(false);
    expect(copy).toEqual(plain);
    expect(clearMovieDurations(new TextEncoder().encode("nope"))).toBe(false);
  });
});

describe("ranges", () => {
  test("single ranges, open and suffix", () => {
    expect(parseRange(null, 100)).toBeNull();
    expect(parseRange("bytes=0-", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=10-19", 100)).toEqual({ start: 10, end: 19 });
    expect(parseRange("bytes=90-200", 100)).toEqual({ start: 90, end: 99 });
    expect(parseRange("bytes=-30", 100)).toEqual({ start: 70, end: 99 });
    expect(parseRange("bytes=-300", 100)).toEqual({ start: 0, end: 99 });
    expect(parseRange("bytes=100-", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=20-10", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=-0", 100)).toBe("unsatisfiable");
    expect(parseRange("bytes=0-1,5-6", 100)).toBeNull();
    expect(parseRange("items=0-1", 100)).toBeNull();
  });
});

describe("preview cache and server", () => {
  let dir: string;
  const cleanup: (() => void)[] = [];
  afterAll(async () => {
    for (const done of cleanup) done();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  test("a song is written once, indexed, and served with Range", async () => {
    dir = await mkdtemp(path.join(tmpdir(), "preview-cache-"));
    const cache = new PreviewCache(path.join(dir, "cache"));
    const server = new PreviewServer(cache);
    cleanup.push(() => server.stop());
    const { file } = fragmented([[1024], [1024]]);
    let opened = 0;
    const open = async () => {
      opened++;
      return new Response(file);
    };
    const [a, b] = await Promise.all([
      cache.fill("123", open),
      cache.fill("123", open),
    ]);
    expect(a).toBe(b);
    expect(opened).toBe(1);
    const url = server.url("123");
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/[0-9a-f]{32}\/123\.m4a$/);

    const whole = await fetch(url);
    expect(whole.status).toBe(200);
    expect(whole.headers.get("accept-ranges")).toBe("bytes");
    const body = new Uint8Array(await whole.arrayBuffer());
    const cleared = file.slice();
    clearMovieDurations(cleared);
    expect(body).toEqual(new Uint8Array(indexFragments(cleared) ?? []));

    const part = await fetch(url, { headers: { Range: "bytes=4-11" } });
    expect(part.status).toBe(206);
    expect(part.headers.get("content-range")).toBe(`bytes 4-11/${body.length}`);
    expect(new TextDecoder().decode(await part.arrayBuffer())).toBe("ftypiso6");

    const past = await fetch(url, {
      headers: { Range: `bytes=${body.length}-` },
    });
    expect(past.status).toBe(416);
    expect(
      (await fetch(url.replace(/[0-9a-f]{32}/, "0".repeat(32)))).status,
    ).toBe(404);
    expect((await fetch(url.replace("123.m4a", "456.m4a"))).status).toBe(404);
  });

  test("the least recently played songs go past the size", async () => {
    const cacheDir = path.join(dir, "small");
    const cache = new PreviewCache(cacheDir, 25);
    await cache.fill("1", async () => new Response("x".repeat(10)));
    await cache.fill("2", async () => new Response("y".repeat(10)));
    const old = new Date(Date.now() - 60_000);
    await utimes(path.join(cacheDir, "1.v2.m4a"), old, old);
    await utimes(
      path.join(cacheDir, "2.v2.m4a"),
      new Date(Date.now() - 30_000),
      new Date(Date.now() - 30_000),
    );
    await cache.get("2"); // played just now
    await writeFile(path.join(cacheDir, ".9.1.x.part"), "partial");
    await writeFile(path.join(cacheDir, "5.m4a"), "an older format");
    await cache.fill("3", async () => new Response("z".repeat(10)));
    expect((await readdir(cacheDir)).sort()).toEqual([
      ".9.1.x.part",
      "2.v2.m4a",
      "3.v2.m4a",
    ]);
    await expect(cache.fill("4", async () => new Response(""))).rejects.toThrow(
      "no audio",
    );
    expect(() => cache.file("../x")).toThrow("not a song id");
  });
});
