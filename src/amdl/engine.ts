/**
 * A private AMDL backend (`amdl serve`) the plugin starts on a loopback port
 * with its own config, database and download folder under the plugin's
 * data folder, and drives through AMDL's `/api/v1`. It runs as a child of
 * the plugin and stops with it. Its API has no authentication, so it only
 * ever listens on 127.0.0.1.
 */
import { mkdir, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { PluginError } from "../protocol";

const START_TIMEOUT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 10_000;

/**
 * The AMDL minor versions this plugin runs: 2.3 with a wrapper, or 2.7,
 * whose own engine signs in and decrypts.
 */
export type AmdlLine = "2.3" | "2.7";

/** How AMDL writes files: everything in its config a download cannot override. */
export interface DownloadOptions {
  /** Joins several credited artists in the artist tags; empty keeps Apple's own text. */
  artistSeparator: string;
  coverSize: string;
  coverFormat: "jpg" | "png";
  embedCover: boolean;
  lyricsExtras: ("translation" | "pronunciation")[];
  checkIntegrity: boolean;
  alacRepair: "end_only" | "conceal";
  /** Tracks transferred at once across all downloads (1–64). */
  parallelDownloads: number;
  /** Albums or playlists downloading at once (1–32). */
  runningJobs: number;
  /** Tries of each step within one download (1–10). */
  maxAttempts: number;
  /** An Apple media CDN address to use instead of DNS; empty uses DNS. */
  mediaCdnIp: string;
}

export const DEFAULT_DOWNLOAD_OPTIONS: DownloadOptions = {
  artistSeparator: "",
  coverSize: "5000x5000",
  coverFormat: "jpg",
  embedCover: true,
  lyricsExtras: [],
  checkIntegrity: true,
  alacRepair: "end_only",
  parallelDownloads: 16,
  runningJobs: 2,
  maxAttempts: 3,
  mediaCdnIp: "",
};

export interface EngineConfig {
  /** The AMDL the config is for; 2.3 when missing. */
  line?: AmdlLine;
  /**
   * The wrapper to use; ignored when `local` is set. Empty with AMDL 2.7's
   * own engine, which signs in and decrypts itself.
   */
  wrapperUrl: string;
  wrapperToken: string | null;
  storefront: string;
  lyrics: "line" | "word" | "none";
  catalogProxy: string | null;
  /** Missing keys keep `DEFAULT_DOWNLOAD_OPTIONS`. */
  download?: Partial<DownloadOptions>;
  /**
   * AMDL 2.3's own wrapper on this machine: the folder its runtime and
   * accounts live in, and the runtime archive to import when it changes.
   */
  local?: { dir: string; bundle: string } | null;
}

/** Where `config.yaml` points while AMDL pins the address to its own wrapper. */
const LOCAL_PLACEHOLDER = "http://127.0.0.1:12340";

/** The processing rule that is the Separator between artists setting. */
const SEPARATOR_RULE = "/rules/aonsoku-artist-separator";

/** AMDL's error object, `{ error: { code, message, details?, hint? } }`. */
export class AmdlError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

/** YAML scalars as JSON strings, which YAML reads as they are. */
const q = (value: string) => JSON.stringify(value);

/** The config.yaml the engine starts with; every other key keeps its default. */
export function renderConfig(
  config: EngineConfig,
  dirs: { root: string; port: number },
): string {
  const lyricsOn = config.lyrics !== "none";
  const options = { ...DEFAULT_DOWNLOAD_OPTIONS, ...config.download };
  const list = (values: string[]) => `[${values.map(q).join(", ")}]`;
  return [
    "server:",
    `  listen: ${q(`127.0.0.1:${dirs.port}`)}`,
    "database:",
    `  path: ${q(path.join(dirs.root, "amdl.db"))}`,
    "logging:",
    '  level: "warn"',
    "wrapper:",
    `  address: ${q(config.local ? LOCAL_PLACEHOLDER : config.wrapperUrl)}`,
    `  token: ${q(config.local || !config.wrapperUrl ? "" : (config.wrapperToken ?? ""))}`,
    "catalog:",
    `  default_storefront: ${q(config.storefront)}`,
    '  album_track_url_mode: "song"',
    "  motion_artwork_enabled: false",
    `  proxy: ${q(config.catalogProxy ?? "")}`,
    "download:",
    // Each download overrides these; codecs every AMDL 2 release knows.
    '  quality_priority: ["alac", "aac"]',
    "  codec_alternative: true",
    `  max_running_jobs: ${options.runningJobs}`,
    `  max_parallel_downloads: ${options.parallelDownloads}`,
    `  max_attempts: ${options.maxAttempts}`,
    `  downloads_dir: ${q(path.join(dirs.root, "downloads"))}`,
    `  temp_dir: ${q(path.join(dirs.root, "tmp"))}`,
    "  overwrite_existing: true",
    // Folders by id, so names never collide; the server renames on import.
    '  library_path_format: "library/{AlbumId}/{SongNumber:02d}. {SongName}"',
    '  playlist_path_format: "playlists/{PlaylistId}/{SongNumber:02d}. {SongName}"',
    '  station_path_format: "stations/{StationId}/{SongNumber:02d}. {SongName}"',
    // 2.7 imports this once and ignores it after; `#syncSeparator` sets it.
    `  artist_separator: ${q(config.line === "2.7" ? "" : options.artistSeparator)}`,
    `  cover_size: ${q(options.coverSize)}`,
    `  cover_format: ${q(options.coverFormat)}`,
    `  embed_cover: ${options.embedCover}`,
    "  save_album_cover: false",
    "  save_artist_cover: false",
    "  save_playlist_cover: false",
    `  embed_lyrics: ${lyricsOn}`,
    `  lyrics_files: ${lyricsOn ? '["lrc"]' : "[]"}`,
    `  lyrics_timing: ${q(config.lyrics === "word" ? "word" : "line")}`,
    `  lyrics_extras: ${list(lyricsOn ? options.lyricsExtras : [])}`,
    `  check_integrity: ${options.checkIntegrity}`,
    `  alac_escape_repair: ${q(options.alacRepair)}`,
    `  media_cdn_ip: ${q(options.mediaCdnIp)}`,
    "library_sync:",
    "  enabled: false",
    "",
  ].join("\n");
}

async function freePort(): Promise<number> {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data() {} },
  });
  const port = server.port;
  server.stop(true);
  return port;
}

async function writeAtomic(file: string, text: string) {
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(temporary, text, { mode: 0o600 });
  await rename(temporary, file);
}

/** Forwards a child's output to stderr, the server's log, line by line. */
export async function forward(
  stream: ReadableStream<Uint8Array>,
  prefix: string,
) {
  const decoder = new TextDecoder();
  let pending = "";
  for await (const chunk of stream) {
    pending += decoder.decode(chunk, { stream: true });
    const lines = pending.split("\n");
    pending = lines.pop() ?? "";
    for (const line of lines)
      if (line.trim()) console.error(`${prefix} ${line}`);
  }
  if (pending.trim()) console.error(`${prefix} ${pending}`);
}

interface Running {
  child: ReturnType<typeof Bun.spawn>;
  base: string;
  key: string;
  ready: Promise<void>;
  exited: boolean;
}

export class Engine {
  #root: string | null = null;
  #running: Running | null = null;
  #starting: Promise<Running> | null = null;
  /** Downloads in progress, so an update does not pull the engine away. */
  active = 0;

  /**
   * `folder` keeps each AMDL line's database and accounts apart: a newer
   * AMDL migrates the database, and 2.3 cannot open it again.
   */
  configure(dataDir: string, folder = "amdl") {
    this.#root = path.join(dataDir, folder);
  }

  get root(): string {
    if (!this.#root) throw new Error("The engine has no data folder yet");
    return this.#root;
  }

  get downloadsDir() {
    return path.join(this.root, "downloads");
  }

  get running() {
    return this.#running !== null && !this.#running.exited;
  }

  /** Started but not answering yet. */
  get starting() {
    return this.#starting !== null;
  }

  /** The engine for `config`, started (or restarted with it) if needed. */
  async ensure(binary: string, config: EngineConfig): Promise<string> {
    const key = JSON.stringify([binary, config]);
    if (this.#starting) await this.#starting.catch(() => {});
    const current = this.#running;
    if (current && !current.exited && current.key === key) {
      await current.ready;
      return current.base;
    }
    if (current && !current.exited) await this.stop();
    const starting = this.#start(binary, config, key);
    this.#starting = starting;
    try {
      const running = await starting;
      return running.base;
    } finally {
      if (this.#starting === starting) this.#starting = null;
    }
  }

  async #start(
    binary: string,
    config: EngineConfig,
    key: string,
  ): Promise<Running> {
    const root = this.root;
    await mkdir(path.join(root, "downloads"), { recursive: true });
    await mkdir(path.join(root, "tmp"), { recursive: true });
    const port = await freePort();
    const configFile = path.join(root, "config.yaml");
    const hooksFile = path.join(root, "hooks.yaml");
    await writeAtomic(configFile, renderConfig(config, { root, port }));
    await writeAtomic(hooksFile, "enabled: false\nentries: []\n");
    // Runtime file for the operator's `bin/amdl-cli`: where the engine listens.
    await writeAtomic(
      path.join(root, "runtime.json"),
      `${JSON.stringify({ url: `http://127.0.0.1:${port}`, binary })}\n`,
    );
    const child = Bun.spawn(
      [
        binary,
        "serve",
        "--config",
        configFile,
        "--hooks",
        hooksFile,
        "--no-console",
        ...(config.local
          ? [
              "--wrapper-dir",
              config.local.dir,
              "--wrapper-bundle",
              config.local.bundle,
            ]
          : []),
      ],
      {
        cwd: root,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: {
          PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: root,
          TZ: process.env.TZ ?? "UTC",
          NO_COLOR: "1",
          // `engineTokens` reads the account files, so AMDL keeps them plain
          // (0600), as it does by default outside its desktop app.
          ...(config.line === "2.7" ? { AMDL_CREDENTIAL_STORAGE: "file" } : {}),
        },
      },
    );
    forward(child.stdout, "[amdl]").catch(() => {});
    forward(child.stderr, "[amdl]").catch(() => {});
    const base = `http://127.0.0.1:${port}`;
    const running: Running = {
      child,
      base,
      key,
      exited: false,
      ready: Promise.resolve(),
    };
    child.exited.then((code) => {
      running.exited = true;
      if (this.#running === running) {
        this.#running = null;
        console.error(`AMDL engine exited (${code})`);
      }
    });
    running.ready = this.#waitHealthy(running);
    this.#running = running;
    try {
      await running.ready;
    } catch (error) {
      await this.stop();
      throw error;
    }
    if (config.line === "2.7") {
      // Worth a line in the log, not the downloads.
      await this.#syncSeparator(config.download?.artistSeparator ?? "").catch(
        (error) =>
          console.error(
            `Could not set the separator between artists: ${(error as Error).message}`,
          ),
      );
    }
    return running;
  }

  /**
   * AMDL 2.7 joins artists with a processing rule kept in its database: the
   * setting's is written on every start, or dropped when it is empty.
   */
  async #syncSeparator(separator: string) {
    if (separator) {
      await this.api("PUT", SEPARATOR_RULE, {
        name: "Separator between artists",
        enabled: true,
        actions: [
          {
            processor: "join",
            params: {
              field: "source",
              targets: "artist,album_artist",
              separator,
              apply_to: "tags",
            },
          },
        ],
      });
      return;
    }
    await this.api("DELETE", SEPARATOR_RULE).catch((error) => {
      if (!(error instanceof AmdlError && error.status === 404)) throw error;
    });
  }

  async #waitHealthy(running: Running) {
    const deadline = Date.now() + START_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (running.exited) {
        throw new PluginError(
          "ENGINE_FAILED",
          "The AMDL engine stopped while starting; the server log has its output",
        );
      }
      try {
        const response = await fetch(`${running.base}/api/v1/health`, {
          signal: AbortSignal.timeout(2_000),
        });
        await response.body?.cancel();
        if (response.ok) return;
      } catch {}
      await Bun.sleep(250);
    }
    throw new PluginError(
      "ENGINE_FAILED",
      "The AMDL engine did not start within a minute",
    );
  }

  async stop() {
    const running = this.#running;
    this.#running = null;
    if (!running || running.exited) return;
    running.child.kill("SIGTERM");
    const timer = setTimeout(
      () => running.child.kill("SIGKILL"),
      STOP_GRACE_MS,
    );
    await running.child.exited.catch(() => {});
    clearTimeout(timer);
  }

  /** Kills the engine at once, for when the plugin itself is exiting. */
  killNow() {
    const running = this.#running;
    if (running && !running.exited) running.child.kill("SIGKILL");
  }

  /** One call to the running engine's API; errors become `AmdlError`s. */
  async api<T>(
    method: "GET" | "POST" | "PUT" | "DELETE",
    route: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs = REQUEST_TIMEOUT_MS,
  ): Promise<T> {
    const running = this.#running;
    if (!running || running.exited) {
      throw new PluginError("ENGINE_STOPPED", "The AMDL engine is not running");
    }
    const response = await fetch(`${running.base}/api/v1${route}`, {
      method,
      headers:
        body === undefined ? undefined : { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: signal
        ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        : AbortSignal.timeout(timeoutMs),
    });
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {}
    if (!response.ok) {
      const error = (
        parsed as {
          error?: { code?: string; message?: string; details?: unknown };
        }
      )?.error;
      throw new AmdlError(
        response.status,
        error?.code ?? "upstream_error",
        error?.message ?? `AMDL answered ${response.status}`,
        error?.details,
      );
    }
    return parsed as T;
  }
}
