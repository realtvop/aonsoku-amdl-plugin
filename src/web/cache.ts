/**
 * Full-song previews, kept as files the Companion can seek in. amhelper's
 * stream has no length and no Range support, and AVPlayer will not play
 * progressive audio without both, so each song is first written whole (and
 * indexed, ./fragments.ts) into the plugin's data folder, then served from
 * a loopback server under a random secret path. The least recently played
 * songs go once the cache passes its size. File names carry the format
 * the plugin writes, and files of an older one are dropped.
 */
import {
  mkdir,
  readdir,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { clearMovieDurations, indexFragments } from "./fragments";

const DEFAULT_MAX_BYTES = 500 * 1024 * 1024;
const MAX_SONG_BYTES = 200 * 1024 * 1024;
const ID = /^\d{1,20}$/;
/** Bumped when cached files must be written again: 2 has clear moov durations. */
const FORMAT = "v2";
const CACHED = new RegExp(`^(\\d{1,20})\\.${FORMAT}\\.m4a$`);

export type ByteRange = { start: number; end: number };

/**
 * The byte range a `Range` header asks of a `size`-byte file: null for the
 * whole file (no header, or one this does not serve, such as several
 * ranges), "unsatisfiable" for a range past the end.
 */
export function parseRange(
  header: string | null,
  size: number,
): ByteRange | "unsatisfiable" | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header?.trim() ?? "");
  if (!match || (match[1] === "" && match[2] === "")) return null;
  if (match[1] === "") {
    const suffix = Number(match[2]);
    if (suffix === 0) return "unsatisfiable";
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === "" ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (start >= size || end < start) return "unsatisfiable";
  return { start, end };
}

export class PreviewCache {
  #filling = new Map<string, Promise<string>>();

  constructor(
    readonly dir: string,
    readonly maxBytes = DEFAULT_MAX_BYTES,
  ) {}

  file(id: string): string {
    if (!ID.test(id)) throw new Error(`not a song id: ${id}`);
    return path.join(this.dir, `${id}.${FORMAT}.m4a`);
  }

  /** The cached file of a song, marked as just played, or null. */
  async get(id: string): Promise<string | null> {
    const file = this.file(id);
    const found = await stat(file).then(
      (s) => s.isFile(),
      () => false,
    );
    if (!found) return null;
    const now = new Date();
    await utimes(file, now, now).catch(() => {});
    return file;
  }

  /** Whether a song is being written now. */
  filling(id: string): Promise<string> | null {
    return this.#filling.get(id) ?? null;
  }

  /**
   * Writes a song from `open()`'s stream, once even when asked twice. The
   * file appears only when it is complete.
   */
  fill(id: string, open: () => Promise<Response>): Promise<string> {
    const running = this.#filling.get(id);
    if (running) return running;
    const job = this.#fill(id, open).finally(() => this.#filling.delete(id));
    this.#filling.set(id, job);
    return job;
  }

  async #fill(id: string, open: () => Promise<Response>): Promise<string> {
    const file = this.file(id);
    await mkdir(this.dir, { recursive: true });
    const response = await open();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_SONG_BYTES)
          throw new Error("the song is too large to keep");
        chunks.push(chunk);
      }
    }
    if (size === 0) throw new Error("amhelper sent no audio");
    const whole = new Uint8Array(Bun.concatArrayBuffers(chunks));
    clearMovieDurations(whole);
    const indexed = indexFragments(whole) ?? whole;
    const partial = path.join(
      this.dir,
      `.${id}.${process.pid}.${Date.now().toString(36)}.part`,
    );
    try {
      await writeFile(partial, indexed);
      await rename(partial, file);
    } finally {
      await rm(partial, { force: true }).catch(() => {});
    }
    await this.prune(id).catch(() => {});
    return file;
  }

  /**
   * Drops the least recently played songs (never `keep`) past the size, and
   * any file that is not a song in the current format.
   */
  async prune(keep?: string) {
    const entries: { file: string; size: number; at: number; id: string }[] =
      [];
    for (const name of await readdir(this.dir).catch(() => [] as string[])) {
      const file = path.join(this.dir, name);
      const info = await stat(file).catch(() => null);
      if (!info?.isFile()) continue;
      if (name.endsWith(".part")) {
        // Left behind by a crash; one being written now is younger than this.
        if (Date.now() - info.mtimeMs > 10 * 60_000)
          await rm(file, { force: true });
        continue;
      }
      const id = CACHED.exec(name)?.[1];
      if (!id) {
        // An older format's song (or a stray file).
        await rm(file, { force: true });
        continue;
      }
      entries.push({ file, size: info.size, at: info.mtimeMs, id });
    }
    let total = entries.reduce((sum, entry) => sum + entry.size, 0);
    for (const entry of entries.sort((a, b) => a.at - b.at)) {
      if (total <= this.maxBytes) break;
      if (entry.id === keep) continue;
      await rm(entry.file, { force: true });
      total -= entry.size;
    }
  }
}

/** Serves cached songs to the Companion on 127.0.0.1, with Range. */
export class PreviewServer {
  #server: ReturnType<typeof Bun.serve> | null = null;
  readonly #secret = Buffer.from(
    crypto.getRandomValues(new Uint8Array(16)),
  ).toString("hex");

  constructor(private readonly cache: PreviewCache) {}

  /** The URL of a cached song, starting the server on first use. */
  url(id: string): string {
    this.#server ??= Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => this.#serve(request),
    });
    return `http://127.0.0.1:${this.#server.port}/${this.#secret}/${id}.m4a`;
  }

  async #serve(request: Request): Promise<Response> {
    const match = /^\/([0-9a-f]{32})\/(\d{1,20})\.m4a$/.exec(
      new URL(request.url).pathname,
    );
    if (!match || match[1] !== this.#secret)
      return new Response("Not found", { status: 404 });
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405 });
    }
    const file = await this.cache.get(match[2]);
    if (!file) return new Response("Not found", { status: 404 });
    const whole = Bun.file(file);
    const size = whole.size;
    const range = parseRange(request.headers.get("range"), size);
    const headers: Record<string, string> = {
      "Content-Type": "audio/mp4",
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
    };
    if (range === "unsatisfiable") {
      return new Response(null, {
        status: 416,
        headers: { ...headers, "Content-Range": `bytes */${size}` },
      });
    }
    const status = range ? 206 : 200;
    const start = range?.start ?? 0;
    const end = range?.end ?? size - 1;
    headers["Content-Length"] = String(end - start + 1);
    if (range) headers["Content-Range"] = `bytes ${start}-${end}/${size}`;
    const body = request.method === "HEAD" ? null : whole.slice(start, end + 1);
    return new Response(body, { status, headers });
  }

  stop() {
    this.#server?.stop(true);
    this.#server = null;
  }
}
