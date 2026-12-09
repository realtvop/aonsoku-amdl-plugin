/**
 * A wrapper on this machine: AMDL's native-lite, which runs the Apple Music
 * Android libraries natively (no QEMU, no Docker, no privileges) on macOS
 * arm64 and Linux x86_64. AMDL publishes one pinned runtime archive per
 * platform; the plugin downloads the one for this machine, checks it
 * against the pin, and hands it to the engine (`amdl serve --wrapper-dir
 * --wrapper-bundle`), which imports it, keeps signed-in accounts across
 * updates, supervises the wrapper and points downloads at it.
 *
 * The pin is the same file `amdl wrapper install` reads, so the runtime is
 * the one AMDL itself would install. Nothing of Apple's ships with this
 * plugin: the archive comes from AMDL's releases when the operator turns
 * the local wrapper on.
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
import { PluginError } from "../protocol";
import { DOWNLOAD_HOST } from "./binary";

export const NATIVE_PIN_URL =
  "https://raw.githubusercontent.com/AMDL-Web/apple-music-downloader/wrapper-pins/native-lite-runtime-v2.json";
const RELEASES = "/AMDL-Web/native-lite/releases/download/";
const MAX_BUNDLE_BYTES = 200 * 1024 * 1024;
const CHECK_EVERY_MS = 6 * 60 * 60_000;
const RETRY_MS = 10 * 60_000;
const DOWNLOAD_TIMEOUT_MS = 10 * 60_000;
const CURRENT_FILE = "current.json";

/** The pin's key for a platform, or null where native-lite does not run. */
export function nativePlatform(platform: string, arch: string): string | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "linux" && arch === "x64") return "linux-amd64";
  if (platform === "win32" && arch === "x64") return "windows-amd64";
  return null;
}

export interface NativeBundle {
  /** The runtime's release tag, such as `runtime-f77ce37d9777`. */
  tag: string;
  url: string;
  sha256: string;
  size: number;
}

/**
 * One platform's archive from the pin, or null when the pin is not one
 * this plugin trusts: protocol 2, from native-lite's GitHub releases, with
 * a sha256 and a plausible size.
 */
export function parseNativePin(
  body: unknown,
  platform: string,
): NativeBundle | null {
  const pin = (body ?? {}) as {
    protocol_version?: unknown;
    tag?: unknown;
    platforms?: Record<
      string,
      { url?: unknown; sha256?: unknown; size?: unknown }
    >;
  };
  if (pin.protocol_version !== 2 || typeof pin.tag !== "string") return null;
  const entry = pin.platforms?.[platform];
  if (
    !entry ||
    typeof entry.url !== "string" ||
    typeof entry.sha256 !== "string"
  ) {
    return null;
  }
  let url: URL;
  try {
    url = new URL(entry.url);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com") return null;
  if (!url.pathname.startsWith(RELEASES) || !url.pathname.endsWith(".zip"))
    return null;
  if (!/^[0-9a-f]{64}$/i.test(entry.sha256)) return null;
  const size = Number(entry.size);
  if (!Number.isInteger(size) || size <= 0 || size > MAX_BUNDLE_BYTES)
    return null;
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(pin.tag)) return null;
  return {
    tag: pin.tag,
    url: url.toString(),
    sha256: entry.sha256.toLowerCase(),
    size,
  };
}

interface Current {
  tag: string;
  sha256: string;
  file: string;
}

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

export class NativeWrapper {
  readonly platform = nativePlatform(process.platform, process.arch);
  #root: string | null = null;
  #proxy: string | null = null;
  #current: Current | null = null;
  #checkedAt = 0;
  #loading: Promise<string> | null = null;
  #failure: { message: string; at: number } | null = null;

  async configure(dataDir: string, proxy: string | null) {
    this.#root = path.join(dataDir, "amdl");
    this.#proxy = proxy;
    this.#current = await readFile(
      path.join(this.#bundles, CURRENT_FILE),
      "utf8",
    )
      .then((text) => JSON.parse(text) as Current)
      .catch(() => null);
  }

  get #bundles() {
    if (!this.#root) throw new Error("The wrapper has no data folder yet");
    return path.join(this.#root, "wrapper-bundles");
  }

  /** Where AMDL keeps the wrapper's runtime and signed-in accounts. */
  get dir(): string {
    if (!this.#root) throw new Error("The wrapper has no data folder yet");
    return path.join(this.#root, "wrapper");
  }

  /** The installed runtime's tag, if any. */
  get tag(): string | null {
    return this.#current?.tag ?? null;
  }

  get downloading() {
    return this.#loading !== null && !this.#current;
  }

  /** Why the local wrapper cannot run here, or null. */
  unavailable(): string | null {
    if (!this.platform) {
      return `AMDL's local wrapper does not run on ${process.platform}/${process.arch} (only macOS on Apple silicon and Linux x86_64); use a wrapper-manager instead`;
    }
    if (
      !this.#current &&
      this.#failure &&
      Date.now() - this.#failure.at < RETRY_MS
    ) {
      return `The local wrapper could not be downloaded: ${this.#failure.message}`;
    }
    return null;
  }

  /**
   * The verified runtime archive, downloaded first when there is none or
   * the pin moved on (checked every six hours). A pin that cannot be read
   * keeps the archive already here.
   */
  async bundle(): Promise<string> {
    const problem = this.platform ? null : this.unavailable();
    if (problem) throw new PluginError("WRAPPER_UNSUPPORTED", problem);
    const current = this.#current;
    if (current && Date.now() - this.#checkedAt < CHECK_EVERY_MS) {
      return path.join(this.#bundles, current.file);
    }
    this.#loading ??= this.#refresh().finally(() => {
      this.#loading = null;
    });
    return this.#loading;
  }

  async #refresh(): Promise<string> {
    const current = this.#current;
    try {
      const pin = parseNativePin(
        await (await this.#get(NATIVE_PIN_URL)).json(),
        this.platform as string,
      );
      if (!pin)
        throw new Error(
          "AMDL's wrapper pin has no usable runtime for this platform",
        );
      this.#checkedAt = Date.now();
      if (current?.sha256 === pin.sha256)
        return path.join(this.#bundles, current.file);
      const file = await this.#download(pin);
      this.#failure = null;
      return file;
    } catch (error) {
      if (current) {
        // Keep what works; try the pin again later.
        this.#checkedAt = Date.now();
        console.error(
          `Local wrapper update check failed: ${errorMessage(error)}`,
        );
        return path.join(this.#bundles, current.file);
      }
      this.#failure = { message: errorMessage(error), at: Date.now() };
      throw new PluginError(
        "WRAPPER_DOWNLOAD_FAILED",
        `The local wrapper could not be downloaded: ${errorMessage(error)}`,
      );
    }
  }

  async #download(pin: NativeBundle): Promise<string> {
    const dir = this.#bundles;
    await mkdir(dir, { recursive: true });
    console.error(
      `Downloading AMDL's local wrapper ${pin.tag} (${Math.round(pin.size / 1048576)} MB)`,
    );
    const bytes = new Uint8Array(
      await (await this.#get(pin.url)).arrayBuffer(),
    );
    if (bytes.length !== pin.size) {
      throw new Error(
        `the runtime is ${bytes.length} bytes, the pin says ${pin.size}`,
      );
    }
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    if (sha256 !== pin.sha256)
      throw new Error("the runtime does not match AMDL's pin");
    const file = `native-runtime-${this.platform}-${pin.sha256.slice(0, 12)}.zip`;
    const partial = path.join(dir, `.${file}.${process.pid}.part`);
    try {
      await writeFile(partial, bytes);
      await rename(partial, path.join(dir, file));
    } finally {
      await rm(partial, { force: true }).catch(() => {});
    }
    const current: Current = { tag: pin.tag, sha256: pin.sha256, file };
    const state = path.join(dir, `${CURRENT_FILE}.${process.pid}.tmp`);
    await writeFile(state, `${JSON.stringify(current)}\n`);
    await rename(state, path.join(dir, CURRENT_FILE));
    this.#current = current;
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      if (name !== file && name !== CURRENT_FILE) {
        await rm(path.join(dir, name), { recursive: true, force: true }).catch(
          () => {},
        );
      }
    }
    console.error(`AMDL's local wrapper ${pin.tag} is ready`);
    return path.join(dir, file);
  }

  async #get(url: string): Promise<Response> {
    const proxy = this.#proxy;
    const response = await fetch(url, {
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      headers: { "User-Agent": "aonsoku-companion-apple-music" },
      ...(proxy && /^https?:/i.test(proxy) ? { proxy } : {}),
    });
    if (!DOWNLOAD_HOST.test(new URL(response.url).hostname)) {
      await response.body?.cancel();
      throw new Error(`GitHub redirected to ${new URL(response.url).host}`);
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`GitHub answered ${response.status}`);
    }
    return response;
  }
}
