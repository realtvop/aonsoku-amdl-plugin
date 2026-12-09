/**
 * amhelper, the local playback proxy from AMDL-Web/amcore-go
 * (`cmd/amhelper`): a Widevine L3 CDM and a streaming CENC decrypter for
 * Apple Music's web AAC, on 127.0.0.1 under a random secret path.
 *
 * amcore-go publishes no builds, so this plugin's own release CI builds
 * amhelper for each platform from a pinned amcore-go tag and attaches it to
 * the release. The plugin downloads the build of its own version, checked
 * against that release's `SHA256SUMS`: amhelper changes only when the plugin
 * does. A package can also carry the builds in its own `amhelper/` folder
 * with a `SHA256SUMS`, for installs without the release (a hand-made
 * package, or a server that cannot reach GitHub); those are used first.
 * `AMHELPER_BIN` (set by the operator) runs another build instead.
 */
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { checksumFor, DOWNLOAD_HOST } from "../amdl/binary";
import { forward } from "../amdl/engine";
import { PluginError } from "../protocol";

const DOWNLOAD_TIMEOUT_MS = 5 * 60_000;
const MAX_BINARY_BYTES = 128 * 1024 * 1024;
const RETRY_MS = 10 * 60_000;
const START_TIMEOUT_MS = 20_000;
const REQUEST_TIMEOUT_MS = 20_000;
/** Builds a package carries, beside `plugin.json`. */
const BUNDLED_DIR = path.resolve(import.meta.dir, "../../amhelper");

/** The release asset of amhelper for a platform, or null if none is built. */
export function helperAsset(platform: string, arch: string): string | null {
  const os =
    platform === "darwin" ? "darwin" : platform === "linux" ? "linux" : null;
  const cpu = arch === "x64" ? "amd64" : arch === "arm64" ? "arm64" : null;
  return os && cpu ? `amhelper_${os}_${cpu}` : null;
}

/** The `{port, secret}` line amhelper prints once it listens, as its base URL. */
export function helperBase(line: string): string | null {
  try {
    const hello = JSON.parse(line) as { port?: unknown; secret?: unknown };
    if (
      typeof hello.port === "number" &&
      Number.isInteger(hello.port) &&
      hello.port > 0 &&
      hello.port < 65536 &&
      typeof hello.secret === "string" &&
      /^[0-9a-f]{32}$/.test(hello.secret)
    ) {
      return `http://127.0.0.1:${hello.port}/${hello.secret}`;
    }
  } catch {}
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Where amhelper comes from and whether it is there yet. */
export class HelperBinary {
  readonly pinned = process.env.AMHELPER_BIN?.trim() || null;
  readonly asset = helperAsset(process.platform, process.arch);
  #root: string | null = null;
  #version = "";
  #repository = "";
  #proxy: string | null = null;
  #installing: Promise<string> | null = null;
  #failure: { message: string; at: number } | null = null;

  configure(options: {
    dataDir: string;
    version: string;
    repository: string;
    proxy: string | null;
  }) {
    this.#root = path.join(options.dataDir, "amhelper");
    this.#version = options.version;
    this.#repository = options.repository;
    this.#proxy = options.proxy;
  }

  get #path() {
    return this.#root
      ? path.join(this.#root, `v${this.#version}`, "amhelper")
      : null;
  }

  /** Why amhelper cannot run here, or null when it can (or may once installed). */
  unavailable(): string | null {
    if (this.pinned) return null;
    if (!this.asset) {
      return `amhelper has no build for ${process.platform}/${process.arch}; set AMHELPER_BIN`;
    }
    if (this.#failure && Date.now() - this.#failure.at < RETRY_MS) {
      return `amhelper could not be installed: ${this.#failure.message}`;
    }
    return null;
  }

  get installing() {
    return this.#installing !== null;
  }

  /** The executable, installing it first if needed. */
  async ready(): Promise<string> {
    if (this.pinned) return this.pinned;
    const target = this.#path;
    if (!target || !this.asset) {
      throw new PluginError(
        "HELPER_MISSING",
        this.unavailable() ?? "amhelper is not set up",
      );
    }
    if (
      await stat(target).then(
        (s) => s.isFile(),
        () => false,
      )
    )
      return target;
    const problem = this.unavailable();
    if (problem) throw new PluginError("HELPER_MISSING", problem);
    this.#installing ??= this.#install(target, this.asset).finally(() => {
      this.#installing = null;
    });
    return this.#installing;
  }

  async #install(target: string, asset: string): Promise<string> {
    const root = this.#root as string;
    const tag = `v${this.#version}`;
    const base = `https://github.com/${this.#repository}/releases/download/${tag}`;
    const staging = path.join(root, `.staging-${Date.now().toString(36)}`);
    try {
      const bundled = await this.#bundled(asset);
      const sums =
        bundled?.sums ?? (await (await this.#get(`${base}/SHA256SUMS`)).text());
      const expected = checksumFor(sums, asset);
      if (!expected) {
        throw new Error(
          bundled
            ? `the package's SHA256SUMS has no ${asset}`
            : `release ${tag} has no ${asset}`,
        );
      }
      const bytes =
        bundled?.bytes ??
        new Uint8Array(
          await (await this.#get(`${base}/${asset}`)).arrayBuffer(),
        );
      if (bytes.length > MAX_BINARY_BYTES)
        throw new Error(`${asset} is too large`);
      const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      if (sha256 !== expected)
        throw new Error(`${asset} does not match SHA256SUMS`);
      await mkdir(staging, { recursive: true });
      await writeFile(path.join(staging, "amhelper"), bytes);
      await chmod(path.join(staging, "amhelper"), 0o755);
      await rm(path.dirname(target), { recursive: true, force: true });
      await rename(staging, path.dirname(target));
      this.#failure = null;
      await this.#prune(path.basename(path.dirname(target)));
      console.error(`amhelper ${tag} installed`);
      return target;
    } catch (error) {
      this.#failure = { message: errorMessage(error), at: Date.now() };
      console.error(
        `amhelper ${tag} could not be installed: ${errorMessage(error)}`,
      );
      throw new PluginError(
        "HELPER_MISSING",
        `amhelper could not be installed: ${errorMessage(error)}`,
      );
    } finally {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
    }
  }

  /** The package's own build of `asset` and its checksums, if it has one. */
  async #bundled(asset: string) {
    const sums = await readFile(
      path.join(BUNDLED_DIR, "SHA256SUMS"),
      "utf8",
    ).catch(() => null);
    if (sums === null) return null;
    const bytes = await readFile(path.join(BUNDLED_DIR, asset)).catch(
      () => null,
    );
    return bytes ? { sums, bytes: new Uint8Array(bytes) } : null;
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
      throw new Error(`GitHub answered ${response.status} for ${url}`);
    }
    return response;
  }

  /** Removes builds of other plugin versions and unfinished installs. */
  async #prune(keep: string) {
    const root = this.#root;
    if (!root) return;
    for (const name of await readdir(root).catch(() => [] as string[])) {
      if (name === keep || name === "cache") continue;
      await rm(path.join(root, name), { recursive: true, force: true }).catch(
        () => {},
      );
    }
  }
}

export interface HelperConfig {
  /** The wrapper whose account tokens amhelper reads, if any. */
  wrapper: string | null;
  wrapperToken: string | null;
}

interface Running {
  child: ReturnType<typeof Bun.spawn<"pipe", "pipe", "pipe">>;
  base: string;
  key: string;
  exited: boolean;
}

/** amhelper's error object, `{ code, message }`. */
export class HelperError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

/** The running amhelper process, started on first use. */
export class Helper {
  #running: Running | null = null;
  #starting: Promise<Running> | null = null;
  #cacheDir = "";

  constructor(readonly binary: HelperBinary) {}

  configure(dataDir: string) {
    this.#cacheDir = path.join(dataDir, "amhelper", "cache");
  }

  /** amhelper's base URL for `config`, (re)starting it if needed. */
  async base(config: HelperConfig): Promise<string> {
    const key = JSON.stringify(config);
    if (this.#starting) await this.#starting.catch(() => {});
    const current = this.#running;
    if (current && !current.exited && current.key === key) return current.base;
    if (current && !current.exited) this.stop();
    const starting = this.#start(config, key);
    this.#starting = starting;
    try {
      return (await starting).base;
    } finally {
      if (this.#starting === starting) this.#starting = null;
    }
  }

  async #start(config: HelperConfig, key: string): Promise<Running> {
    const executable = await this.binary.ready();
    await mkdir(this.#cacheDir, { recursive: true });
    const child = Bun.spawn([executable], {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: this.#cacheDir,
        TZ: process.env.TZ ?? "UTC",
      },
    });
    forward(child.stderr, "[amhelper]").catch(() => {});
    // amhelper reads one config line and serves until its stdin closes.
    child.stdin.write(
      `${JSON.stringify({
        wrapper: config.wrapper ?? "",
        token: config.wrapperToken ?? "",
        cache: this.#cacheDir,
      })}\n`,
    );
    child.stdin.flush();
    const running: Running = { child, base: "", key, exited: false };
    child.exited.then((code) => {
      running.exited = true;
      if (this.#running === running) {
        this.#running = null;
        console.error(`amhelper exited (${code})`);
      }
    });
    try {
      running.base = await this.#hello(child.stdout);
    } catch (error) {
      child.kill("SIGKILL");
      throw new PluginError(
        "HELPER_FAILED",
        `amhelper did not start: ${errorMessage(error)}`,
      );
    }
    this.#running = running;
    return running;
  }

  /** Reads amhelper's first stdout line; the rest of its stdout is discarded. */
  async #hello(stdout: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stdout.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    const timer = setTimeout(
      () => reader.cancel().catch(() => {}),
      START_TIMEOUT_MS,
    );
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) throw new Error("it exited");
        buffer += decoder.decode(value, { stream: true });
        const newline = buffer.indexOf("\n");
        if (newline < 0) continue;
        const base = helperBase(buffer.slice(0, newline).trim());
        if (!base) throw new Error("it printed no address");
        // Keep draining so a chatty stdout never blocks the helper.
        (async () => {
          while (!(await reader.read()).done) {}
        })().catch(() => {});
        return base;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** One JSON call to amhelper; errors become `HelperError`s. */
  async call<T>(
    config: HelperConfig,
    method: "GET" | "POST",
    route: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const response = await this.open(config, method, route, body, signal);
    return (await response.json()) as T;
  }

  /** One call to amhelper, answered with its raw response when it succeeds. */
  async open(
    config: HelperConfig,
    method: "GET" | "POST",
    route: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<Response> {
    const base = await this.base(config);
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await fetch(`${base}${route}`, {
      method,
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (!response.ok) {
      const error = (await response.json().catch(() => null)) as {
        code?: string;
        message?: string;
      } | null;
      throw new HelperError(
        response.status,
        error?.code ?? "helper",
        error?.message ?? `amhelper answered ${response.status}`,
      );
    }
    return response;
  }

  stop() {
    const running = this.#running;
    this.#running = null;
    if (!running || running.exited) return;
    // Closing stdin asks amhelper to shut down; the kill makes sure.
    running.child.stdin.end();
    running.child.kill("SIGTERM");
  }

  killNow() {
    const running = this.#running;
    if (running && !running.exited) running.child.kill("SIGKILL");
  }
}
