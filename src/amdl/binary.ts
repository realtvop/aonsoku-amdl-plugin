/**
 * The AMDL the plugin runs when the operator has not set `AMDL_BIN`: the
 * release build for this system from AMDL-Web/apple-music-downloader, kept
 * in the plugin's data folder. The newest tag comes from github.com's
 * `releases/latest` redirect (no API rate limit); each archive must match
 * the release's `SHA256SUMS` before it is unpacked, and must answer
 * `version` before `state.json` points at it. Only patch releases of a
 * minor version this plugin was tested with are taken: AMDL changes its
 * command line and wrapper within a major (2.4 dropped the local wrapper
 * the plugin starts), so a newer minor waits for a plugin update, and an
 * installed one outside the chosen line is replaced by its tested release.
 * The line is 2.3 unless the operator turns on the experimental 2.4.
 */
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { gunzipSync } from "node:zlib";

export const REPOSITORY = "AMDL-Web/apple-music-downloader";
/** The release this plugin was tested with; later patches of it are taken. */
export const TESTED_TAG = "v2.3.0";
/** The experimental line: AMDL's own engine, no local wrapper to start. */
export const NEXT_TAG = "v2.4.0";
const TAG = /^v(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;
const CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const RETRY_MS = 4 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024;
const MAX_BINARY_BYTES = 256 * 1024 * 1024;
export const DOWNLOAD_HOST =
  /^(?:github\.com|[a-z0-9-]+\.githubusercontent\.com)$/;
const STATE_FILE = "state.json";

/** The release asset for a platform and architecture, or null if none. */
export function assetFor(tag: string, platform: string, arch: string) {
  const os =
    platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  return os && cpu ? `amdl_${tag}_${os}_${cpu}.tar.gz` : null;
}

/** `[major, minor, patch]` of a release tag, or null. */
export function parseTag(tag: string): [number, number, number] | null {
  const match = TAG.exec(tag);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function compareTags(a: string, b: string): number {
  const left = parseTag(a) ?? [0, 0, 0];
  const right = parseTag(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) return Math.sign(left[i] - right[i]);
  }
  // A prerelease sorts before its release.
  return Number(!a.includes("-")) - Number(!b.includes("-"));
}

const sameLine = (a: string, b: string) => {
  const left = parseTag(a);
  const right = parseTag(b);
  return !!left && !!right && left[0] === right[0] && left[1] === right[1];
};

/**
 * The release to run when GitHub's newest is `latest`: it, when it is a
 * patch of the tested release, else the tested release.
 */
export function targetTag(latest: string, tested = TESTED_TAG): string {
  return sameLine(latest, tested) && compareTags(latest, tested) >= 0
    ? latest
    : tested;
}

/** Whether an installed release can stay for `target`. */
export function keepsInstalled(installed: string, target: string): boolean {
  return sameLine(installed, target) && compareTags(installed, target) >= 0;
}

/** The tag a `releases/latest` redirect points at, or null. */
export function tagFromLocation(location: string | null): string | null {
  const match = /\/releases\/tag\/([^/?#]+)\/?$/.exec(location ?? "");
  if (!match) return null;
  const tag = decodeURIComponent(match[1]);
  return TAG.test(tag) ? tag : null;
}

/** An asset's sha256 from a `SHA256SUMS` file, or null. */
export function checksumFor(sums: string, asset: string): string | null {
  for (const line of sums.split("\n")) {
    const match = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (match && match[2] === asset) return match[1].toLowerCase();
  }
  return null;
}

function field(block: Uint8Array, start: number, length: number): string {
  const bytes = block.subarray(start, start + length);
  const end = bytes.indexOf(0);
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end));
}

/**
 * The one regular file named `name` at the top level or one folder down in
 * a gzipped tar archive (AMDL packs `amdl_<tag>_<os>_<arch>/amdl`), or
 * null. Nothing else is unpacked, so names in the archive never reach the
 * file system.
 */
export function fileFromTarGz(
  archive: Uint8Array,
  name: string,
): Uint8Array | null {
  const tar = gunzipSync(archive);
  let offset = 0;
  let longName: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(field(header, 124, 12).trim() || "0", 8);
    if (!Number.isFinite(size) || size < 0)
      throw new Error("Broken tar archive");
    const type = String.fromCharCode(header[156] || 48);
    const start = offset + 512;
    const data = tar.subarray(start, start + size);
    offset = start + Math.ceil(size / 512) * 512;
    if (type === "L") {
      longName = field(data, 0, data.length);
      continue;
    }
    let entry = longName ?? field(header, 0, 100);
    longName = null;
    const prefix = field(header, 345, 155);
    if (prefix && entry === field(header, 0, 100)) entry = `${prefix}/${entry}`;
    if (type !== "0" && type !== "\0") continue;
    const parts = entry.split("/").filter((part) => part && part !== ".");
    if (parts.length <= 2 && parts.at(-1) === name) {
      if (size > MAX_BINARY_BYTES)
        throw new Error("The AMDL binary is too large");
      return data;
    }
  }
  return null;
}

interface Installed {
  version: string;
  tag: string;
  dir: string;
  sha256: string;
  installedAt: string;
}

interface State {
  installed: Installed | null;
  latest: string | null;
  checkedAt: string | null;
  checkError: string | null;
}

const EMPTY: State = {
  installed: null,
  latest: null,
  checkedAt: null,
  checkError: null,
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export interface UpdateResult {
  from: string | null;
  version: string;
  changed: boolean;
}

export class ManagedAmdl {
  #root: string | null = null;
  #proxy: string | null = null;
  #state: State = EMPTY;
  #job: Promise<UpdateResult> | null = null;
  #progress: { tag: string; received: number; total: number } | null = null;
  #failure: { message: string; at: number } | null = null;
  /** The tested release whose line is run: `TESTED_TAG` or `NEXT_TAG`. */
  #tested = TESTED_TAG;
  /** Called when an install starts and ends, so health can be reported. */
  onChange: (() => void) | null = null;
  /**
   * Asked before an update replaces the running build; resolves once the
   * engine is stopped, or rejects to leave the update for later.
   */
  beforeReplace: (() => Promise<void>) | null = null;

  readonly supported =
    assetFor("v0.0.0", process.platform, process.arch) !== null;

  async configure(
    dataDir: string,
    proxy: string | null,
    tested: string = TESTED_TAG,
  ) {
    this.#root = path.join(dataDir, "amdl-bin");
    this.#proxy = proxy;
    this.#tested = tested;
    await mkdir(this.#root, { recursive: true });
    try {
      const saved = JSON.parse(
        await readFile(path.join(this.#root, STATE_FILE), "utf8"),
      ) as Partial<State>;
      this.#state = { ...EMPTY, ...saved };
    } catch {
      this.#state = EMPTY;
    }
    await this.#prune();
  }

  executable(): { path: string; version: string } | null {
    const installed = this.#state.installed;
    if (!this.#root || !installed) return null;
    // A release outside the tested line (one installed before the plugin
    // pinned it) is not run: the tested one is installed in its place.
    if (!keepsInstalled(installed.tag, this.#tested)) return null;
    return {
      path: path.join(this.#root, installed.dir, "amdl"),
      version: installed.version,
    };
  }

  get installing() {
    return this.#job !== null;
  }

  /** Installs AMDL if none is installed, else checks for an update when due. */
  maintain() {
    if (!this.#root || !this.supported || this.#job) return;
    const now = Date.now();
    if (!this.executable()) {
      if (this.#failure && now - this.#failure.at < RETRY_MS) return;
      this.#start(false).catch(() => {});
      return;
    }
    const checkedAt = Date.parse(this.#state.checkedAt ?? "") || 0;
    const wait = this.#state.checkError ? RETRY_MS : CHECK_INTERVAL_MS;
    if (now - checkedAt >= wait) this.#start(false).catch(() => {});
  }

  /** Installs the newest patch of the chosen line (always with `force`). */
  async update(force: boolean): Promise<UpdateResult> {
    if (!this.#root) throw new Error("AMDL is set by AMDL_BIN");
    if (!this.supported) throw new Error(this.unsupportedMessage());
    await this.#job?.catch(() => {});
    return this.#start(force);
  }

  /** Waits until AMDL is installed, installing it if needed. */
  async ready(signal?: AbortSignal) {
    if (!this.supported) throw new Error(this.unsupportedMessage());
    if (this.executable()) return;
    const job = this.#job ?? this.#start(false);
    await new Promise<void>((resolve, reject) => {
      const abort = () => reject(new Error("Cancelled"));
      if (signal?.aborted) return abort();
      signal?.addEventListener("abort", abort, { once: true });
      job
        .catch(() => {})
        .finally(() => {
          signal?.removeEventListener("abort", abort);
          resolve();
        });
    });
    if (!this.executable()) {
      throw new Error(this.#failure?.message ?? "AMDL could not be installed");
    }
  }

  unsupportedMessage() {
    return `AMDL has no build for ${process.platform}/${process.arch}; install it and set AMDL_BIN`;
  }

  /** What is going on, for health: an install in progress or a problem. */
  notice(): string | null {
    if (this.#progress) {
      const { tag, received, total } = this.#progress;
      const percent =
        total > 0 ? ` (${Math.floor((received / total) * 100)}%)` : "";
      return `Downloading AMDL ${tag}${percent}`;
    }
    if (this.#job) return "Checking for AMDL updates";
    if (this.#failure) {
      return this.executable()
        ? `AMDL update failed: ${this.#failure.message}`
        : `Could not install AMDL: ${this.#failure.message}`;
    }
    const installed = this.#state.installed;
    const latest = this.#state.latest;
    if (installed && latest) {
      const target = targetTag(latest, this.#tested);
      if (!keepsInstalled(installed.tag, target)) {
        return `AMDL ${target} available`;
      }
    }
    return null;
  }

  #start(force: boolean): Promise<UpdateResult> {
    if (this.#job) return this.#job;
    const job = this.#run(force).finally(() => {
      if (this.#job === job) this.#job = null;
      this.onChange?.();
    });
    this.#job = job;
    this.onChange?.();
    return job;
  }

  async #run(force: boolean): Promise<UpdateResult> {
    const installed = this.executable() ? this.#state.installed : null;
    const from = installed?.version ?? null;
    let latest: string;
    try {
      latest = await this.#latestTag();
      this.#state = {
        ...this.#state,
        latest,
        checkedAt: new Date().toISOString(),
        checkError: null,
      };
    } catch (error) {
      this.#state = {
        ...this.#state,
        checkedAt: new Date().toISOString(),
        checkError: errorMessage(error),
      };
      await this.#save().catch(() => {});
      if (!installed)
        this.#failure = { message: errorMessage(error), at: Date.now() };
      throw error;
    }
    const tag = targetTag(latest, this.#tested);
    if (tag !== latest) {
      console.error(
        `AMDL ${latest} is out; this plugin runs ${tag} until it is updated for it`,
      );
    }
    const current = installed !== null && keepsInstalled(installed.tag, tag);
    if (current && !force) {
      this.#failure = null;
      await this.#save().catch(() => {});
      return { from, version: installed.version, changed: false };
    }
    try {
      if (installed) await this.beforeReplace?.();
      const version = await this.#install(tag);
      this.#failure = null;
      console.error(`AMDL ${version} installed`);
      return { from, version, changed: true };
    } catch (error) {
      this.#failure = { message: errorMessage(error), at: Date.now() };
      console.error(
        `AMDL ${tag} could not be installed: ${errorMessage(error)}`,
      );
      throw error;
    }
  }

  async #latestTag(): Promise<string> {
    const response = await this.#fetch(
      `https://github.com/${REPOSITORY}/releases/latest`,
      "manual",
    );
    await response.body?.cancel();
    const tag = tagFromLocation(response.headers.get("location"));
    if (!tag)
      throw new Error(`GitHub answered ${response.status} without a release`);
    return tag;
  }

  async #install(tag: string): Promise<string> {
    const root = this.#root;
    const asset = assetFor(tag, process.platform, process.arch);
    if (!root || !asset) throw new Error(this.unsupportedMessage());
    const base = `https://github.com/${REPOSITORY}/releases/download/${encodeURIComponent(tag)}`;
    this.#progress = { tag, received: 0, total: 0 };
    this.onChange?.();
    const dir = `${tag}-${Date.now().toString(36)}`;
    const staging = path.join(root, `.staging-${dir}`);
    try {
      const sums = await (await this.#get(`${base}/SHA256SUMS`)).text();
      const expected = checksumFor(sums, asset);
      if (!expected) throw new Error(`AMDL ${tag} has no ${asset}`);
      const archive = await this.#bytes(`${base}/${asset}`);
      const sha256 = new Bun.CryptoHasher("sha256")
        .update(archive)
        .digest("hex");
      if (sha256 !== expected)
        throw new Error(`${asset} does not match SHA256SUMS`);
      const binary = fileFromTarGz(archive, "amdl");
      if (!binary) throw new Error(`${asset} has no amdl in it`);
      await mkdir(staging, { recursive: true });
      await writeFile(path.join(staging, "amdl"), binary, { mode: 0o755 });
      const version = await versionOf(path.join(staging, "amdl"));
      await rename(staging, path.join(root, dir));
      this.#state = {
        installed: {
          version,
          tag,
          dir,
          sha256,
          installedAt: new Date().toISOString(),
        },
        latest: this.#state.latest ?? tag,
        checkedAt: new Date().toISOString(),
        checkError: null,
      };
      await this.#save();
      await this.#prune();
      return version;
    } finally {
      this.#progress = null;
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  #fetch(url: string, redirect: "follow" | "manual" = "follow") {
    const proxy = this.#proxy;
    return fetch(url, {
      redirect,
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { "User-Agent": "aonsoku-companion-apple-music" },
      ...(proxy && /^https?:/i.test(proxy) ? { proxy } : {}),
    });
  }

  async #get(url: string) {
    const response = await this.#fetch(url);
    if (!DOWNLOAD_HOST.test(new URL(response.url).hostname)) {
      await response.body?.cancel();
      throw new Error(`GitHub redirected to ${new URL(response.url).host}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GitHub answered ${response.status} for ${url}`);
    }
    return response;
  }

  async #bytes(url: string): Promise<Uint8Array> {
    const response = await this.#get(url);
    const total = Number(response.headers.get("content-length")) || 0;
    if (total > MAX_ARCHIVE_BYTES) {
      await response.body?.cancel();
      throw new Error("The AMDL archive is too large");
    }
    if (this.#progress) this.#progress.total = total;
    const chunks: Uint8Array[] = [];
    let received = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        received += chunk.length;
        if (received > MAX_ARCHIVE_BYTES)
          throw new Error("The AMDL archive is too large");
        chunks.push(chunk);
        if (this.#progress) this.#progress.received = received;
      }
    }
    return new Uint8Array(Bun.concatArrayBuffers(chunks));
  }

  async #save() {
    if (!this.#root) return;
    const file = path.join(this.#root, STATE_FILE);
    const temporary = `${file}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify(this.#state, null, 2)}\n`);
    await rename(temporary, file);
  }

  /** Removes every build but the installed one, and unfinished installs. */
  async #prune() {
    const root = this.#root;
    if (!root) return;
    const keep = this.#state.installed?.dir;
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (name.startsWith(STATE_FILE) || name === keep) continue;
      await rm(path.join(root, name), { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }
}

/** The version `amdl version` prints, e.g. `v2.3.0`. */
export async function versionOf(executable: string): Promise<string> {
  let child: ReturnType<typeof Bun.spawn<"ignore", "pipe", "pipe">>;
  try {
    child = Bun.spawn([executable, "version"], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    // EACCES here usually means a data folder mounted noexec.
    throw new Error(`Cannot run ${executable}: ${errorMessage(error)}`);
  }
  const timer = setTimeout(() => child.kill(), 60_000);
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  clearTimeout(timer);
  const version = /v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?/.exec(stdout)?.[0];
  if (code !== 0 || !version) {
    throw new Error(
      `AMDL does not run: ${stderr.trim().split("\n").pop() || `exit code ${code}`}`,
    );
  }
  return version.startsWith("v") ? version : `v${version}`;
}
