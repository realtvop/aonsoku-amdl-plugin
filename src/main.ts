/**
 * Apple Music for the Aonsoku Companion Server.
 *
 * Search and artwork come from Apple Music's catalog with the web
 * player's token (./apple). Previews are whole songs in the web player's
 * AAC, decrypted by amhelper (./web), or Apple's 30-second clips when that
 * cannot be done. Downloads go through a private AMDL engine (./amdl):
 * ALAC up to 24-bit/192 kHz, Dolby Atmos or AAC, decrypted with the keys of
 * a wrapper signed in to an Apple Music account.
 */
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  accountError,
  askForCode,
  describeAccounts,
  loginContext,
  logoutBody,
  twoStepCode,
  type WrapperAccount,
  type WrapperSource,
  wrapperSource,
} from "./amdl/accounts";
import { ManagedAmdl, NEXT_TAG, TESTED_TAG, versionOf } from "./amdl/binary";
import {
  AmdlDownloader,
  type DownloadedFile,
  explain,
  parseCodecs,
  type Quality,
  qualityOverrides,
} from "./amdl/download";
import {
  AmdlError,
  type AmdlLine,
  DEFAULT_DOWNLOAD_OPTIONS,
  type DownloadOptions,
  Engine,
  type EngineConfig,
} from "./amdl/engine";
import { NativeWrapper } from "./amdl/wrapper";
import { linkArtists } from "./apple/artists";
import {
  artistPage,
  listPage,
  mapSectionItems,
  recommendationSections,
  recommendedStations,
  type Seen,
} from "./apple/browse";
import {
  Catalog,
  type Resource,
  type SearchItem,
  toSearchItem,
  USER_TOKEN_REFUSED,
} from "./apple/catalog";
import {
  albumSongUrl,
  formatExternalId,
  normalizeStorefront,
  parseAppleMusicUrl,
  parseExternalId,
} from "./apple/links";
import { LocalNames } from "./apple/names";
import { songIdOf, songTags } from "./apple/tags";
import { WebToken } from "./apple/token";
import {
  alacRepairChoice,
  amdlVersionChoice,
  bitDepthChoice,
  coverFormatChoice,
  coverSizeChoice,
  flacChoice,
  lyricsChoice,
  lyricsExtrasChoice,
  previewChoice,
  qualityChoice,
  sampleRateChoice,
} from "./choices";
import {
  type CallContext,
  type InitializeParams,
  PluginError,
  reportStatus,
  runPlugin,
} from "./protocol";
import { PreviewCache, PreviewServer } from "./web/cache";
import { Helper, HelperBinary, type HelperConfig } from "./web/helper";
import { type HelperClient, WebPlayback } from "./web/playback";
import { FullPreviews } from "./web/preview";
import { AccountTokens, engineTokens, wrapperTokens } from "./web/tokens";

/** The managed service the README's config.toml example declares. */
const WRAPPER_SERVICE = "apple-music-wrapper";
const CACHE_LIMIT = 2000;
const manifest = (await Bun.file(
  new URL("../plugin.json", import.meta.url),
).json()) as { version: string; repository: string };

/**
 * A login answers within two minutes when the wrapper runs here (its
 * manager's own wait ends at 90 seconds); the server allows an action two.
 */
const LOGIN_TIMEOUT_MS = 115_000;

/** AMDL minting a token; a feed's whole call has 30 seconds. */
const TOKEN_TIMEOUT_MS = 15_000;

interface Settings {
  storefront: string;
  /** A wrapper-manager elsewhere, or AMDL's own on this machine. */
  wrapper: WrapperSource;
  wrapperUrl: string | null;
  wrapperToken: string | null;
  quality: Quality;
  /** The order for the `custom` quality. */
  codecs: string[];
  codecFallback: boolean;
  maxSampleRate: number;
  maxBitDepth: number;
  /** Lossless songs as FLAC; AMDL 2.3 cannot and saves ALAC. */
  flac: boolean;
  lyrics: "line" | "word" | "none";
  /** Where names and tags come from; null keeps each item's storefront. */
  metadataStorefront: string | null;
  download: DownloadOptions;
  catalogProxy: string | null;
  preview: "full" | "clip";
  mediaUserToken: string | null;
  /** 2.7's own engine replaces the local wrapper. */
  amdl: AmdlLine;
}

let settings: Settings = {
  storefront: "us",
  wrapper: "remote",
  wrapperUrl: null,
  wrapperToken: null,
  quality: "alac",
  codecs: [],
  codecFallback: true,
  maxSampleRate: 192000,
  maxBitDepth: 24,
  flac: false,
  lyrics: "line",
  metadataStorefront: null,
  download: DEFAULT_DOWNLOAD_OPTIONS,
  catalogProxy: null,
  preview: "full",
  mediaUserToken: null,
  amdl: "2.3",
};
let dataDir = "";
/** The loopback address of AMDL's own wrapper, once the engine runs it. */
let localWrapperUrl: string | null = null;
const nativeWrapper = new NativeWrapper();
/** The wrapper service's address, as the server last passed it. */
let serviceWrapperUrl: string | null = null;

/**
 * The AMDL binary comes only from the environment (`AMDL_BIN`, set by the
 * operator) or from AMDL's own releases, never from settings, so the app
 * cannot make the server run a program of its choosing.
 */
const pinnedBinary = process.env.AMDL_BIN?.trim() || null;
let pinnedVersion: string | null = null;
const managed = new ManagedAmdl();
const engine = new Engine();
const downloader = new AmdlDownloader(engine);

/**
 * amhelper, like AMDL, comes only from the environment (`AMHELPER_BIN`) or
 * from this plugin's own release of the same version.
 */
const helperBinary = new HelperBinary();
const helper = new Helper(helperBinary);
const tokens = new AccountTokens();
let tokensKey = "";
let fullPreviews: FullPreviews | null = null;
let previewServer: PreviewServer | null = null;

function helperConfig(): HelperConfig {
  return {
    wrapper: wrapperUrl(),
    wrapperToken: settings.wrapper === "local" ? null : settings.wrapperToken,
  };
}

const helperClient: HelperClient = {
  call: (method, route, body, signal) =>
    helper.call(helperConfig(), method, route, body, signal),
  open: (method, route, body, signal, timeoutMs) =>
    helper.open(helperConfig(), method, route, body, signal, timeoutMs),
};

/** Points the token source at the current setting and wrapper. */
function syncTokens() {
  const builtIn = builtInEngine() && dataDir !== "";
  const key = JSON.stringify([settings.mediaUserToken, wrapperUrl(), builtIn]);
  if (key === tokensKey) return;
  tokensKey = key;
  if (builtIn) {
    tokens.configure(
      settings.mediaUserToken,
      engineTokens(engine.root, {
        list: async (signal) =>
          engine.running
            ? (await listAccounts(signal)).filter(
                (account) => account.state === "active",
              )
            : [],
        refresh: (id, signal) =>
          engine.api(
            "GET",
            `/accounts/${encodeURIComponent(id)}/media-user-token`,
            undefined,
            signal,
            TOKEN_TIMEOUT_MS,
          ),
      }),
      "engine",
    );
    return;
  }
  tokens.configure(
    settings.mediaUserToken,
    wrapperUrl() ? wrapperTokens(helperClient) : null,
  );
}

function catalogFetch(): typeof fetch {
  const proxy = settings.catalogProxy;
  if (!proxy || !/^https?:/i.test(proxy)) return fetch;
  return ((input: string | URL | Request, init?: RequestInit) =>
    fetch(input, { ...init, proxy } as RequestInit)) as typeof fetch;
}

let token = new WebToken(fetch);
let catalog = new Catalog({ token, fetcher: fetch });

/** Names from Song names from region, for what is browsed and played. */
const localNames = new LocalNames((storefront, kind, ids, signal) =>
  catalog.names(storefront, kind, ids, signal),
);

/** The items with the names of Song names from region, when it is set. */
function localize(items: SearchItem[], signal: AbortSignal) {
  return localNames.apply(settings.metadataStorefront, items, signal);
}

/** The items with links to their artists, for the listener's own lists. */
function withArtists(items: SearchItem[], signal: AbortSignal) {
  return linkArtists(
    items,
    (storefront, kind, ids, timeout) =>
      catalog.artistIds(storefront, kind, ids, timeout),
    signal,
  );
}

/** Resources seen in search results, for previews and artwork. */
const seen = new Map<string, Resource>();

function remember(externalId: string, resource: Resource) {
  seen.delete(externalId);
  seen.set(externalId, resource);
  if (seen.size > CACHE_LIMIT) seen.delete(seen.keys().next().value as string);
}

function httpUrl(
  value: unknown,
  protocols = ["http:", "https:"],
): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return protocols.includes(url.protocol)
      ? url.toString().replace(/\/$/, "")
      : null;
  } catch {
    return null;
  }
}

/** A whole number setting within `min`–`max`, or `fallback`. */
function count(value: unknown, min: number, max: number, fallback: number) {
  const number = Number(value);
  if (value === "" || value == null || !Number.isFinite(number))
    return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

/** A text setting, trimmed and on one line. */
function text(value: unknown): string {
  return typeof value === "string" ? value.replace(/[\r\n]+/g, " ").trim() : "";
}

function flag(value: unknown, fallback: boolean): boolean {
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return fallback;
}

function downloadOptions(values: Record<string, unknown>): DownloadOptions {
  const defaults = DEFAULT_DOWNLOAD_OPTIONS;
  const cdn = text(values.media_cdn_ip);
  return {
    artistSeparator:
      typeof values.artist_separator === "string"
        ? values.artist_separator.replace(/[\r\n]+/g, "")
        : "",
    coverSize: coverSizeChoice(values.cover_size) ?? defaults.coverSize,
    coverFormat: coverFormatChoice(values.cover_format),
    embedCover: flag(values.embed_cover, true),
    lyricsExtras: lyricsExtrasChoice(values.lyrics_extras),
    checkIntegrity: flag(values.check_integrity, true),
    alacRepair: alacRepairChoice(values.alac_repair),
    parallelDownloads: count(
      values.parallel_downloads,
      1,
      64,
      defaults.parallelDownloads,
    ),
    runningJobs: count(values.running_jobs, 1, 32, defaults.runningJobs),
    maxAttempts: count(values.max_attempts, 1, 10, defaults.maxAttempts),
    mediaCdnIp: /^[0-9A-Fa-f.:]+$/.test(cdn) ? cdn : "",
  };
}

function parseSettings(values: Record<string, unknown>): Settings {
  return {
    storefront: normalizeStorefront(values.storefront),
    wrapper: wrapperSource(values.wrapper),
    wrapperUrl: httpUrl(values.wrapper_url),
    wrapperToken:
      typeof values.wrapper_token === "string" && values.wrapper_token.trim()
        ? values.wrapper_token.trim()
        : null,
    quality: qualityChoice(values.quality) ?? "alac",
    codecs: parseCodecs(values.codec_order),
    codecFallback: flag(values.codec_fallback, true),
    maxSampleRate: sampleRateChoice(values.max_sample_rate) ?? 192000,
    maxBitDepth: bitDepthChoice(values.max_bit_depth),
    flac: flacChoice(values.lossless_format),
    lyrics: lyricsChoice(values.lyrics),
    metadataStorefront: text(values.metadata_storefront)
      ? normalizeStorefront(values.metadata_storefront, "") || null
      : null,
    download: downloadOptions(values),
    catalogProxy: httpUrl(values.catalog_proxy, [
      "http:",
      "https:",
      "socks5:",
      "socks5h:",
    ]),
    preview: previewChoice(values.preview),
    amdl: amdlVersionChoice(values.amdl_version),
    mediaUserToken:
      typeof values.media_user_token === "string" &&
      values.media_user_token.trim()
        ? values.media_user_token.trim()
        : null,
  };
}

function noteServices(services: unknown) {
  const url = (
    services as Record<string, { url?: string } | undefined> | undefined
  )?.[WRAPPER_SERVICE]?.url;
  if (url) serviceWrapperUrl = httpUrl(url);
  syncTokens();
}

/**
 * The release the plugin runs, and its data folder. 2.7 takes over the one
 * 2.4 had, with its accounts: AMDL migrates the database and keeps a copy.
 */
const amdlLine = () =>
  settings.amdl === "2.7"
    ? { tag: NEXT_TAG, folder: "amdl-next" }
    : { tag: TESTED_TAG, folder: "amdl" };

/** AMDL 2.7's own engine signs in and decrypts on this server. */
const builtInEngine = () =>
  settings.wrapper === "local" && settings.amdl === "2.7";

/**
 * The wrapper in use: AMDL's own once the engine runs it (none with 2.7's
 * own engine), else the setting, else the server's service.
 */
function wrapperUrl(): string | null {
  if (builtInEngine()) return null;
  if (settings.wrapper === "local") return localWrapperUrl;
  return settings.wrapperUrl ?? serviceWrapperUrl;
}

/** Whether downloads have a wrapper to use (or will once it starts). */
function hasWrapper(): boolean {
  return settings.wrapper === "local" || wrapperUrl() !== null;
}

function engineConfig(wrapper: string): EngineConfig {
  return {
    line: settings.amdl,
    wrapperUrl: wrapper,
    wrapperToken: settings.wrapperToken,
    storefront: settings.storefront,
    lyrics: settings.lyrics,
    catalogProxy: settings.catalogProxy,
    download: settings.download,
  };
}

async function binary(signal?: AbortSignal): Promise<string> {
  if (pinnedBinary) return pinnedBinary;
  await managed.ready(signal);
  const executable = managed.executable();
  if (!executable)
    throw new PluginError("ENGINE_MISSING", "AMDL is not installed");
  return executable.path;
}

/** Starts (or reuses) the engine for the wrapper the downloads should use. */
async function startEngine(signal?: AbortSignal): Promise<void> {
  if (builtInEngine()) {
    await engine.ensure(await binary(signal), engineConfig(""));
    return;
  }
  if (settings.wrapper === "local") {
    const bundle = await nativeWrapper.bundle();
    await engine.ensure(await binary(signal), {
      ...engineConfig(""),
      local: { dir: nativeWrapper.dir, bundle },
    });
    // AMDL picks its wrapper's loopback port; amhelper reads tokens there.
    const info = await engine
      .api<{ startup?: { wrapper_address?: string } }>("GET", "/system")
      .catch(() => null);
    const address = httpUrl(info?.startup?.wrapper_address);
    if (address && address !== localWrapperUrl) {
      localWrapperUrl = address;
      syncTokens();
    }
    return;
  }
  const wrapper = wrapperUrl();
  if (!wrapper) {
    throw new PluginError(
      "NO_WRAPPER",
      `Set the wrapper address in the plugin's settings, set Wrapper to On this server, or configure the ${WRAPPER_SERVICE} service`,
    );
  }
  await engine.ensure(await binary(signal), engineConfig(wrapper));
}

/** A helper for the operator: AMDL's command line against this engine. */
async function writeCliHelper() {
  const dir = path.join(dataDir, "bin");
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "amdl-cli");
  await writeFile(
    file,
    [
      "#!/bin/sh",
      "# AMDL's command line against the Apple Music plugin's engine, e.g.",
      "#   amdl-cli wrapper status",
      "#   amdl-cli wrapper login --username you@example.com",
      "# The engine must be running: run the plugin's Check wrapper action first.",
      'root="$(cd "$(dirname "$0")/.." && pwd)"',
      `runtime="$root/${amdlLine().folder}/runtime.json"`,
      'url=$(sed -n \'s/.*"url":"\\([^"]*\\)".*/\\1/p\' "$runtime")',
      'bin=$(sed -n \'s/.*"binary":"\\([^"]*\\)".*/\\1/p\' "$runtime")',
      'AMDL_URL="$url" exec "$bin" "$@"',
      "",
    ].join("\n"),
  );
  await chmod(file, 0o755);
}

async function initialize(params: InitializeParams) {
  settings = parseSettings(params.settings ?? {});
  dataDir = params.dataDir;
  const fetcher = catalogFetch();
  token = new WebToken(fetcher);
  catalog = new Catalog({ token, fetcher });
  await token.load(dataDir).catch(() => {});
  engine.configure(dataDir, amdlLine().folder);
  await nativeWrapper
    .configure(dataDir, settings.catalogProxy)
    .catch((error) => console.error(`Local wrapper folder: ${error}`));
  syncTokens();
  helperBinary.configure({
    dataDir,
    version: manifest.version,
    repository: manifest.repository,
    proxy: settings.catalogProxy,
  });
  helper.configure(dataDir);
  const cache = new PreviewCache(path.join(dataDir, "previews"));
  previewServer?.stop();
  previewServer = new PreviewServer(cache);
  fullPreviews = new FullPreviews(
    cache,
    previewServer,
    new WebPlayback({ token, tokens, helper: helperClient, fetcher }),
  );
  cache.prune().catch(() => {});
  await writeCliHelper().catch((error) => console.error(`amdl-cli: ${error}`));
  if (pinnedBinary) {
    pinnedVersion = await versionOf(pinnedBinary).catch((error) => {
      console.error(`AMDL_BIN: ${error.message}`);
      return null;
    });
  } else {
    managed.onChange = () => {
      health()
        .then((result) => reportStatus(result.status, result.message))
        .catch(() => {});
    };
    managed.beforeReplace = async () => {
      if (engine.active > 0)
        throw new Error("downloads are running; it installs once they end");
      await engine.stop();
    };
    await managed
      .configure(dataDir, settings.catalogProxy, amdlLine().tag)
      .catch((error) => console.error(`AMDL folder: ${error}`));
    managed.maintain();
  }
  if (hasWrapper()) startInBackground();
}

let startingInBackground = false;
/** Why the last start in the background failed, until one succeeds. */
let engineFailure: string | null = null;

/**
 * Starts the engine without holding up the caller (the local wrapper's
 * first download takes a while), then tells the server how things stand.
 */
function startInBackground() {
  if (startingInBackground) return;
  startingInBackground = true;
  startEngine()
    .then(() => {
      engineFailure = null;
      return health();
    })
    .then((result) => reportStatus(result.status, result.message))
    .catch((error) => {
      engineFailure = explain(error).message;
      console.error(`AMDL engine: ${engineFailure}`);
      reportStatus("degraded", engineFailure);
    })
    .finally(() => {
      startingInBackground = false;
    });
}

/**
 * How long health waits on anything slow (Apple's web token, the engine's
 * wrapper). The server allows it 30 s and counts a late answer as a
 * failure, so health says what is still going on instead of waiting.
 */
const HEALTH_WAIT_MS = 8_000;

/** `promise`'s value, or `late` if it takes longer than `ms`. */
async function within<T, L>(promise: Promise<T>, ms: number, late: L) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<L>((resolve) => {
        timer = setTimeout(() => resolve(late), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface Health {
  status: "healthy" | "degraded" | "unavailable";
  message: string | null;
}

async function wrapperState(): Promise<Health> {
  const status = await engine
    .api<{
      ready: boolean;
      logged_in: boolean;
      regions: string[];
      login_supported: boolean;
      managed?: { mode?: string; last_error?: string; guest?: string };
    }>("GET", "/wrapper/status", undefined, undefined, HEALTH_WAIT_MS)
    .catch((error) => {
      if ((error as Error).name !== "TimeoutError") throw error;
      throw new Error(
        `AMDL did not report its wrapper within ${HEALTH_WAIT_MS / 1000} s; it may be busy`,
      );
    });
  const name = builtInEngine()
    ? "AMDL"
    : status.managed
      ? "The local wrapper"
      : "The wrapper";
  const lower = name === "AMDL" ? name : name.toLowerCase();
  if (status.managed?.mode === "failed") {
    return {
      status: "degraded",
      message: `The local wrapper failed${status.managed.last_error ? `: ${status.managed.last_error}` : ""}; the server log has its output`,
    };
  }
  if (!status.ready)
    return { status: "degraded", message: `${name} is starting` };
  if (!status.logged_in) {
    return {
      status: "degraded",
      message: status.login_supported
        ? `No Apple Music account is signed in to ${lower}; use Sign in on this page`
        : `${name} has no Apple Music account signed in`,
    };
  }
  const regions = status.regions.length
    ? ` for ${status.regions.join(", ")}`
    : "";
  return { status: "healthy", message: `Ready to download${regions}` };
}

/** Why previews are 30-second clips, or null when they are whole songs. */
function clipReason(): string | null {
  if (settings.preview === "clip") return "set to 30-second clips";
  const helperProblem = helperBinary.unavailable();
  if (helperProblem) return helperProblem;
  if (!tokens.source) {
    return settings.wrapper === "local"
      ? "waiting for the local wrapper, or add a media-user-token"
      : "add a media-user-token, or a wrapper-manager v2 address, for whole songs";
  }
  return null;
}

function previewNote(): string {
  const reason = clipReason();
  return reason
    ? `Previews: 30-second clips (${reason})`
    : "Previews: whole songs";
}

async function health(): Promise<Health> {
  const result = await baseHealth();
  if (result.status === "unavailable") return result;
  return {
    status: result.status,
    message: [result.message, previewNote()].filter(Boolean).join(" · "),
  };
}

async function baseHealth(): Promise<Health> {
  if (!token.cached) {
    try {
      const fetched = await within(
        token.get().then(() => true),
        HEALTH_WAIT_MS,
        false,
      );
      if (!fetched) {
        return { status: "degraded", message: "Reaching Apple Music" };
      }
    } catch (error) {
      return {
        status: "unavailable",
        message: `Cannot reach Apple Music: ${(error as Error).message}`,
      };
    }
  }
  const version = pinnedBinary
    ? pinnedVersion
    : (managed.executable()?.version ?? null);
  const suffix = version
    ? ` · AMDL ${version}${settings.amdl === "2.7" ? " (experimental)" : ""}`
    : "";
  if (!pinnedBinary) {
    if (!managed.supported && !managed.executable()) {
      return { status: "degraded", message: managed.unsupportedMessage() };
    }
    const notice = managed.notice();
    if (notice && !managed.executable())
      return { status: "degraded", message: notice };
  } else if (!pinnedVersion) {
    return {
      status: "degraded",
      message: `AMDL_BIN (${pinnedBinary}) does not run`,
    };
  }
  if (!hasWrapper()) {
    return {
      status: "healthy",
      message: `Search and previews only: set the remote wrapper address, or set Wrapper to On this server, to download${suffix}`,
    };
  }
  if (settings.wrapper === "local" && settings.amdl === "2.3") {
    const problem = nativeWrapper.unavailable();
    if (problem) return { status: "degraded", message: problem + suffix };
    if (!nativeWrapper.tag) {
      startInBackground();
      return {
        status: "degraded",
        message: `Downloading AMDL's local wrapper (about 30 MB)${suffix}`,
      };
    }
  }
  if (!engine.running || engine.starting) {
    // Starting takes up to a minute (the local wrapper loads its runtime):
    // never inside health, which the server times.
    startInBackground();
    return {
      status: "degraded",
      message: (engineFailure ?? "The AMDL engine is starting") + suffix,
    };
  }
  try {
    const state = await wrapperState();
    const notice = pinnedBinary ? null : managed.notice();
    return {
      status: state.status,
      message: [state.message, notice].filter(Boolean).join(" · ") + suffix,
    };
  } catch (error) {
    return { status: "degraded", message: explain(error).message };
  }
}

async function searchLink(query: string): Promise<SearchItem[] | null> {
  const link = parseAppleMusicUrl(query);
  if (!link) return null;
  const kind =
    link.kind === "album" && link.songId
      ? "song"
      : link.kind === "song" ||
          link.kind === "album" ||
          link.kind === "playlist"
        ? link.kind
        : null;
  if (!kind) return [];
  const id = {
    storefront: link.storefront,
    kind,
    id: kind === "song" ? (link.songId as string) : link.id,
  } as const;
  const resource = await catalog.resource(id);
  const item = toSearchItem(resource, link.storefront);
  if (!item) return [];
  remember(item.externalId, resource);
  return [{ ...item, sourceUrl: item.sourceUrl ?? link.url }];
}

async function search(params: Record<string, unknown>, context: CallContext) {
  noteServices(params.services);
  const query = String(params.query ?? "").trim();
  if (!query) return { items: [] };
  const fromLink = await searchLink(query);
  if (fromLink) return { items: await localize(fromLink, context.signal) };
  const type =
    params.type === "album" || params.type === "playlist"
      ? params.type
      : "track";
  const limit = Number(params.limit) || 20;
  const items = await catalog.search(
    settings.storefront,
    query,
    type,
    limit,
    context.signal,
  );
  return { items: await localize(items, context.signal) };
}

async function resourceFor(
  externalId: unknown,
  signal: AbortSignal,
): Promise<Resource> {
  const id = parseExternalId(externalId);
  if (!id) throw new PluginError("INVALID_INPUT", "Not an Apple Music item");
  const key = formatExternalId(id);
  const cached = seen.get(key);
  if (cached) return cached;
  const resource = await catalog.resource(id, signal);
  remember(key, resource);
  return resource;
}

async function preview(params: Record<string, unknown>, context: CallContext) {
  noteServices(params.services);
  const id = parseExternalId(params.externalId);
  if (id?.kind !== "song") {
    throw new PluginError("NOT_SUPPORTED", "Only songs have previews");
  }
  if (fullPreviews && !clipReason()) {
    try {
      const url = await fullPreviews.url(id.id, context.signal);
      return { url, mimeType: "audio/mp4" };
    } catch (error) {
      console.error(
        `Whole song ${id.id}: ${(error as Error).message}; playing the clip`,
      );
    }
  }
  const resource = await resourceFor(params.externalId, context.signal);
  const url = resource.attributes?.previews?.[0]?.url;
  if (!url)
    throw new PluginError(
      "NOT_FOUND",
      "Apple Music has no preview of this song",
    );
  return { url, mimeType: "audio/mp4" };
}

async function artwork(params: Record<string, unknown>, context: CallContext) {
  const resource = await resourceFor(params.externalId, context.signal);
  const item = toSearchItem(
    resource,
    parseExternalId(params.externalId)?.storefront ?? "us",
  );
  return item?.artworkUrl ? { url: item.artworkUrl } : null;
}

/** Feed and page items, kept for their artwork and previews. */
const seenItem: Seen = (item, resource) => remember(item.externalId, resource);

async function feed(params: Record<string, unknown>, context: CallContext) {
  noteServices(params.services);
  const limit = Math.max(1, Math.min(50, Number(params.limit) || 12));
  const cursor =
    typeof params.cursor === "string" && params.cursor ? params.cursor : null;
  const storefront = settings.storefront;
  switch (params.feed) {
    case "for-you": {
      // Without a token For You is not there; a failure is an error, so the
      // server shows it and keeps no empty For You.
      if (cursor) return { sections: [], nextCursor: null };
      const recommendations = await withUserToken(
        "For You",
        context.signal,
        (userToken) => catalog.recommendations(userToken, 10, context.signal),
      );
      const sections = recommendations
        ? recommendationSections(
            recommendations,
            tokens.region ?? storefront,
            limit,
            seenItem,
          )
        : [];
      return {
        sections: await mapSectionItems(sections, async (items) =>
          localize(await withArtists(items, context.signal), context.signal),
        ),
        nextCursor: null,
      };
    }
    default:
      throw new PluginError("NOT_SUPPORTED", `No feed ${String(params.feed)}`);
  }
}

async function lookup(params: Record<string, unknown>, context: CallContext) {
  noteServices(params.services);
  const id = parseExternalId(params.externalId);
  if (!id || id.kind !== params.kind) {
    throw new PluginError(
      "INVALID_INPUT",
      `Not an Apple Music ${String(params.kind)}`,
    );
  }
  const resource = await catalog.page(id, context.signal);
  const page =
    id.kind === "artist"
      ? artistPage(resource, id.storefront, seenItem)
      : listPage(resource, id.storefront, seenItem);
  if (!page)
    throw new PluginError("NOT_FOUND", "Apple Music doesn't have this");
  const [[item], sections] = await Promise.all([
    localize([page.item], context.signal),
    localNames.applySections(
      settings.metadataStorefront,
      page.sections,
      context.signal,
    ),
  ]);
  return { item, sections };
}

/**
 * The listener's Personal Station, then the stations Apple recommends to
 * them (Discovery Station and the like); both need their media-user-token.
 */
async function stations(params: Record<string, unknown>, context: CallContext) {
  noteServices(params.services);
  const found = await withUserToken(
    "Stations",
    context.signal,
    async (userToken) => {
      const storefront = tokens.region ?? settings.storefront;
      const [personal, recommended] = await Promise.allSettled([
        catalog.personalStations(userToken, context.signal).then((resources) =>
          resources.flatMap((resource) => {
            const item = toSearchItem(resource, storefront);
            return item ? [item] : [];
          }),
        ),
        catalog
          .recommendations(userToken, 10, context.signal)
          .then((resources) => recommendedStations(resources, storefront)),
      ]);
      const failures = [personal, recommended].flatMap((result) =>
        result.status === "rejected" ? [result.reason as Error] : [],
      );
      // A refused token is tried again with a fresh one; with both lists
      // failing there is nothing to show; one alone still lists the other.
      const refused = failures.find(
        (error) => (error as PluginError).code === USER_TOKEN_REFUSED,
      );
      if (refused || failures.length === 2) throw refused ?? failures[0];
      for (const error of failures) console.error(`Stations: ${error.message}`);
      return [
        ...(personal.status === "fulfilled" ? personal.value : []),
        ...(recommended.status === "fulfilled" ? recommended.value : []),
      ];
    },
  );
  const ids = new Set<string>();
  return {
    stations: (found ?? []).filter(
      (item) => !ids.has(item.externalId) && ids.add(item.externalId),
    ),
  };
}

async function stationNext(
  params: Record<string, unknown>,
  context: CallContext,
) {
  noteServices(params.services);
  const id = parseExternalId(params.stationId);
  if (id?.kind !== "station") {
    throw new PluginError("INVALID_INPUT", "Not an Apple Music station");
  }
  const limit = Math.max(1, Math.min(25, Number(params.limit) || 8));
  const songs = await withUserToken("Station", context.signal, (userToken) =>
    catalog.stationTracks(userToken, id.id, limit, context.signal),
  );
  if (!songs) {
    throw new PluginError(
      "NOT_SIGNED_IN",
      "Apple Music stations need the account's media-user-token",
    );
  }
  const tracks = await withArtists(
    songItems(songs, id.storefront),
    context.signal,
  );
  return {
    tracks: await localize(tracks, context.signal),
    session: null,
  };
}

/**
 * Runs an Apple call with the listener's media-user-token, once more with a
 * fresh one when Apple refuses it. Null when no token is configured. Not
 * getting one, or any other failure, is logged and thrown, so the server
 * reports it instead of keeping an empty answer.
 */
async function withUserToken<T>(
  what: string,
  signal: AbortSignal,
  call: (userToken: string) => Promise<T>,
): Promise<T | null> {
  try {
    if (!tokens.source) return null;
    const userToken = await tokens.get(signal);
    if (!userToken) return null;
    try {
      return await call(userToken);
    } catch (error) {
      if ((error as PluginError).code !== USER_TOKEN_REFUSED) throw error;
      const fresh = await tokens.refused(userToken, signal);
      if (!fresh || fresh === userToken) throw error;
      return await call(fresh);
    }
  } catch (error) {
    if (!signal.aborted) console.error(`${what}: ${(error as Error).message}`);
    throw error;
  }
}

/** Songs as items, kept for their previews and artwork. */
function songItems(songs: Resource[], storefront: string): SearchItem[] {
  return songs.flatMap((resource) => {
    const item = toSearchItem(resource, storefront);
    if (!item || item.type !== "track") return [];
    remember(item.externalId, resource);
    return [item];
  });
}

/** The link AMDL downloads for what the user gave, and its lock key. */
async function downloadTarget(input: string, signal: AbortSignal) {
  const link = parseAppleMusicUrl(input);
  if (!link) {
    throw new PluginError(
      "INVALID_INPUT",
      "Not an Apple Music link (https://music.apple.com/…)",
    );
  }
  const { storefront } = link;
  switch (link.kind) {
    case "album":
      return {
        url: link.songId
          ? albumSongUrl(storefront, link.id, link.songId)
          : `https://music.apple.com/${storefront}/album/${link.id}`,
        lockKey: `album:${link.id}`,
        storefront,
      };
    case "song": {
      const song = await catalog.resource(
        { storefront, kind: "song", id: link.id },
        signal,
      );
      const albumId = song.relationships?.albums?.data?.[0]?.id;
      if (!albumId) {
        throw new PluginError(
          "NOT_FOUND",
          "Apple Music lists no album for this song",
        );
      }
      return {
        url: albumSongUrl(storefront, albumId, link.id),
        lockKey: `album:${albumId}`,
        storefront,
      };
    }
    case "playlist":
      return {
        url: `https://music.apple.com/${storefront}/playlist/${link.id}`,
        lockKey: `playlist:${link.id}`,
        storefront,
      };
    case "station":
      return { url: link.url, lockKey: `station:${link.id}`, storefront };
    case "artist":
      throw new PluginError(
        "UNSUPPORTED_LINK",
        "An artist link would download every release; download the albums you want instead",
      );
    case "music-video":
      throw new PluginError(
        "UNSUPPORTED_LINK",
        "Music videos are not supported",
      );
    case "library-playlist":
      throw new PluginError(
        "UNSUPPORTED_LINK",
        "Library playlists are private; share the playlist and use its public link",
      );
  }
}

async function download(params: Record<string, unknown>, context: CallContext) {
  noteServices(params.services);
  const input = (params.params ?? {}) as Record<string, unknown>;
  const workDir = String(params.workDir ?? "");
  if (!workDir) throw new PluginError("INVALID_INPUT", "No work folder");
  const url = String(input.url ?? "").trim();
  // A workflow's "Default" (or nothing) leaves these to the settings.
  const quality = qualityChoice(input.quality) ?? settings.quality;
  const maxSampleRate =
    sampleRateChoice(input.max_sample_rate) ?? settings.maxSampleRate;

  const target = await downloadTarget(url, context.signal);
  if (!pinnedBinary && !managed.executable()) {
    context.log("stdout", "Installing AMDL, the download engine…");
  }
  if (settings.flac && settings.amdl === "2.3") {
    context.log(
      "stderr",
      "FLAC needs AMDL version 2.7; lossless songs are saved as ALAC",
    );
  }
  engine.active++;
  try {
    await startEngine(context.signal);
    const files = await downloader.download(
      {
        url: target.url,
        lockKey: target.lockKey,
        overrides: qualityOverrides({
          quality,
          codecs: settings.codecs,
          fallback: settings.codecFallback,
          maxSampleRate,
          maxBitDepth: settings.maxBitDepth,
          flac: settings.flac,
          amdl: settings.amdl,
        }),
        workDir,
        sourceUrl: url,
        storefront: target.storefront,
      },
      {
        signal: context.signal,
        log: context.log,
        progress: context.progress,
      },
    );
    await localizeTags(files, context);
    return { files };
  } catch (error) {
    throw error instanceof AmdlError ? explain(error) : error;
  } finally {
    engine.active--;
  }
}

/**
 * With Song names from region set, replaces the downloaded songs' names with
 * that storefront's, in its own language, read without an account (Apple
 * serves an account only its own region). A song the storefront lacks
 * keeps AMDL's tags; a failed lookup keeps them all.
 */
async function localizeTags(files: DownloadedFile[], context: CallContext) {
  const storefront = settings.metadataStorefront;
  if (!storefront) return;
  const ids = [
    ...new Set(files.flatMap((file) => songIdOf(file.externalId) ?? [])),
  ];
  if (ids.length === 0) return;
  const where = `the ${storefront} storefront`;
  try {
    const songs = await catalog.songs(storefront, ids, context.signal);
    const byId = new Map(
      songs.map((song) => [
        song.id,
        songTags(song, settings.download.artistSeparator),
      ]),
    );
    let tagged = 0;
    for (const file of files) {
      const tags = byId.get(songIdOf(file.externalId) ?? "");
      if (!tags) continue;
      file.metadata = { ...file.metadata, ...tags };
      tagged++;
    }
    context.log(
      "stdout",
      `Tags from ${where}: ${tagged} of ${files.length} songs`,
    );
  } catch (error) {
    if (context.signal.aborted) throw error;
    context.log(
      "stderr",
      `Could not read tags from ${where}; keeping AMDL's: ${(error as Error).message}`,
    );
  }
}

/**
 * Starts the engine for an account action, or says why it cannot yet: no
 * wrapper is set, or the local one is still downloading.
 */
async function readyWrapper(
  signal: AbortSignal,
): Promise<{ ok: false; message: string } | null> {
  if (!hasWrapper()) {
    return {
      ok: false,
      message:
        "Set the remote wrapper address, or set Wrapper to On this server",
    };
  }
  if (
    settings.wrapper === "local" &&
    settings.amdl === "2.3" &&
    !nativeWrapper.tag
  ) {
    const problem = nativeWrapper.unavailable();
    if (problem) return { ok: false, message: problem };
    startInBackground();
    return {
      ok: false,
      message:
        "Downloading AMDL's local wrapper (about 30 MB); try again in a minute",
    };
  }
  await startEngine(signal);
  return null;
}

async function listAccounts(signal?: AbortSignal) {
  const list = await engine.api<{ accounts: WrapperAccount[] }>(
    "GET",
    "/accounts",
    undefined,
    signal,
  );
  return list.accounts;
}

/**
 * `sign_in`: the Apple ID and password, then, when Apple asks for one, the
 * two-step code in a follow-up. The password goes to the wrapper once and
 * is never kept: the follow-up's context holds only the login's id.
 */
async function signIn(params: Record<string, unknown>, signal: AbortSignal) {
  const inputs = (params.inputs ?? {}) as Record<string, unknown>;
  const pending = loginContext(params.context);
  const waiting = await readyWrapper(signal);
  if (waiting) return waiting;
  try {
    if (pending) {
      const code = twoStepCode(inputs.code);
      if (!code) return askForCode(pending, "The code is six digits");
      await engine.api(
        "POST",
        `/wrapper/login/${encodeURIComponent(pending.loginId)}/2fa`,
        { two_step_code: code },
        signal,
        LOGIN_TIMEOUT_MS,
      );
      return { ok: true, message: `Signed in as ${pending.username}` };
    }
    const username = String(inputs.apple_id ?? "").trim();
    const password = String(inputs.password ?? "");
    if (!username || !password.trim()) {
      return { ok: false, message: "Enter the Apple ID and password" };
    }
    const answer = await engine.api<{ status: string; login_id?: string }>(
      "POST",
      "/wrapper/login",
      { username, password },
      signal,
      LOGIN_TIMEOUT_MS,
    );
    if (answer?.status === "needs_2fa" && answer.login_id) {
      return askForCode(
        { loginId: answer.login_id, username },
        "Apple sent a verification code to your other devices. Enter it within a minute.",
      );
    }
    return { ok: true, message: `Signed in as ${username}` };
  } catch (error) {
    if (!(error instanceof AmdlError)) throw error;
    // A managed wrapper keeps the login waiting after a malformed code.
    if (pending && error.code === "invalid_request") {
      return askForCode(pending, accountError(error));
    }
    return { ok: false, message: accountError(error) };
  }
}

async function action(params: Record<string, unknown>, context: CallContext) {
  noteServices(params.services);
  switch (params.action) {
    case "check_wrapper": {
      const waiting = await readyWrapper(context.signal);
      if (waiting) return waiting;
      const state = await wrapperState();
      const accounts = await listAccounts(context.signal).catch(() => null);
      return {
        ok: state.status === "healthy",
        message: [state.message, accounts && describeAccounts(accounts)]
          .filter(Boolean)
          .join(" · "),
      };
    }
    case "sign_in":
      return signIn(params, context.signal);
    case "sign_out": {
      const waiting = await readyWrapper(context.signal);
      if (waiting) return waiting;
      const inputs = (params.inputs ?? {}) as Record<string, unknown>;
      const typed = String(inputs.account ?? "").trim();
      if (!typed) return { ok: false, message: "Name the account" };
      const accounts = await listAccounts(context.signal).catch(() => []);
      try {
        await engine.api(
          "POST",
          "/wrapper/logout",
          logoutBody(accounts, typed),
          context.signal,
        );
      } catch (error) {
        if (error instanceof AmdlError)
          return { ok: false, message: accountError(error) };
        throw error;
      }
      return { ok: true, message: `Signed out ${typed}` };
    }
    case "update_amdl": {
      if (pinnedBinary) {
        return {
          ok: false,
          message: `AMDL is set by AMDL_BIN (${pinnedBinary})`,
        };
      }
      const result = await managed.update(false);
      return {
        ok: true,
        message: result.changed
          ? `Updated AMDL ${result.from ?? ""} → ${result.version}`.replace(
              "  ",
              " ",
            )
          : `AMDL ${result.version} is the newest`,
      };
    }
    default:
      throw new PluginError(
        "NOT_SUPPORTED",
        `Unknown action ${String(params.action)}`,
      );
  }
}

function stopPreviews() {
  previewServer?.stop();
}

process.on("SIGTERM", async () => {
  // The server signals the whole process group, AMDL and its wrapper
  // included, and kills it five seconds later: give AMDL most of that to
  // close its database and stop the wrapper.
  helper.killNow();
  stopPreviews();
  await Promise.race([engine.stop(), Bun.sleep(4_000)]);
  engine.killNow();
  process.exit(0);
});

await runPlugin({
  initialize,
  health: async () => {
    if (!pinnedBinary) managed.maintain();
    return health();
  },
  search,
  preview,
  artwork,
  download,
  feed,
  lookup,
  stations,
  stationNext,
  action,
});
helper.stop();
stopPreviews();
await Promise.race([engine.stop(), Bun.sleep(4_000)]);
engine.killNow();
process.exit(0);
