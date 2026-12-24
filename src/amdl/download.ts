/**
 * One download through the private AMDL engine: submit the link, follow the
 * job, then move every finished file into the run's work folder and forget
 * the record, so AMDL never treats a later download as already done. AMDL
 * keeps records per album or playlist, so downloads of one record wait for
 * each other.
 */
import {
  copyFile,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { PluginError } from "../protocol";
import { AmdlError, type AmdlLine, type Engine } from "./engine";

const POLL_MS = 1_000;
const FIND_JOB_TIMEOUT_MS = 60_000;
const CANCEL_WAIT_MS = 20_000;
const TERMINAL = new Set(["completed", "failed", "cancelled"]);
const FINISHED_ITEM = new Set(["completed", "skipped_existing"]);
const TERMINAL_ITEM = new Set([
  ...FINISHED_ITEM,
  "failed",
  "unavailable",
  "cancelled",
]);

/** A preset codec order, or `custom` for the Custom codec order setting. */
export type Quality = "alac" | "atmos" | "aac" | "custom";

/** The codecs AMDL 2.3 takes in `quality_priority`. */
const CODECS_2_3 = new Set([
  "alac",
  "ec3",
  "ac3",
  "aac",
  "aac-binaural",
  "aac-downmix",
  "aac-lc",
]);

/** AMDL 2.7's: `aac-lc` became `aac-classic`, and the HE-AAC kinds are new. */
const CODECS_2_7 = new Set([
  "alac",
  "ec3",
  "ac3",
  "aac",
  "aac-classic",
  "aac-binaural",
  "aac-downmix",
  "he",
  "xhe",
  "he-binaural",
  "he-downmix",
]);

/** Every codec either line takes, for the Custom codec order setting. */
export const CODECS = new Set([...CODECS_2_3, ...CODECS_2_7]);

/**
 * The AAC of releases without an Enhanced HLS one, by each line's name.
 * AMDL 2.7 never falls back to it from `aac` by itself, so the presets end
 * with it.
 */
const CLASSIC_AAC: Record<AmdlLine, string> = {
  "2.3": "aac-lc",
  "2.7": "aac-classic",
};
const CLASSIC_NAMES = new Set(Object.values(CLASSIC_AAC));

const PRESETS: Record<Exclude<Quality, "custom">, string[]> = {
  alac: ["alac", "aac", "aac-lc"],
  atmos: ["ec3", "alac", "aac", "aac-lc"],
  aac: ["aac", "aac-lc"],
};

/** The known codecs of a comma- or space-separated list, once each, in order. */
export function parseCodecs(value: unknown): string[] {
  const codecs = String(value ?? "")
    .toLowerCase()
    .split(/[\s,]+/)
    .filter((codec) => CODECS.has(codec));
  return [...new Set(codecs)];
}

export interface Overrides {
  quality_priority: string[];
  codec_alternative: boolean;
  alac_max_sample_rate: number;
  alac_max_bit_depth: number;
  /** These two are AMDL 2.7's: 2.3 refuses keys it does not know. */
  music_video_quality?: string;
  lossless_format?: "alac" | "flac";
}

export interface QualityChoice {
  quality: Quality;
  /** The AMDL line the download runs on; 2.3 when missing. */
  amdl?: AmdlLine;
  /** The order for `custom`; empty falls back to Lossless's. */
  codecs?: string[];
  /** Whether a codec Apple lacks falls back to the next one. */
  fallback?: boolean;
  maxSampleRate: number;
  maxBitDepth?: number;
  /** Saves lossless songs as FLAC, which only 2.7 can. */
  flac?: boolean;
}

/** AMDL's quality overrides for one download. */
export function qualityOverrides(choice: QualityChoice): Overrides {
  const line = choice.amdl ?? "2.3";
  const known = line === "2.7" ? CODECS_2_7 : CODECS_2_3;
  // Codecs this line lacks are left out; either name of the classic AAC works.
  const usable = (codecs: string[]) => [
    ...new Set(
      codecs
        .map((codec) => (CLASSIC_NAMES.has(codec) ? CLASSIC_AAC[line] : codec))
        .filter((codec) => known.has(codec)),
    ),
  ];
  const custom = choice.quality === "custom" ? usable(choice.codecs ?? []) : [];
  const priority = custom.length
    ? custom
    : usable(PRESETS[choice.quality === "custom" ? "alac" : choice.quality]);
  return {
    quality_priority: priority,
    codec_alternative: choice.fallback ?? true,
    alac_max_sample_rate: choice.maxSampleRate,
    alac_max_bit_depth: choice.maxBitDepth ?? 24,
    // 2.7 downloads the music videos of an album or playlist too, with no
    // setting against it. They are thrown away, so the smallest will do.
    ...(line === "2.7"
      ? {
          music_video_quality: "sd",
          lossless_format: choice.flac ? "flac" : "alac",
        }
      : {}),
  };
}

interface ResourceRef {
  kind: "album" | "playlist";
  id: string;
}

interface Job {
  id: string;
  status: string;
  progress?: number;
  title?: string;
  error?: string;
}

export interface JobItem {
  id: string;
  adam_id: string;
  index: number;
  /** AMDL 2.7's `song` or `music-video`. */
  kind?: string;
  title?: string;
  artist?: string;
  album?: string;
  status: string;
  codec?: string;
  bit_depth?: number;
  sample_rate?: number;
  output_path?: string;
  error?: string;
  status_message?: string;
}

interface Detail {
  job: Job;
  items: JobItem[];
}

interface SubmitResult {
  url: string;
  status: string;
  error?: { code?: string; message?: string };
  resource?: ResourceRef;
  job?: Job;
  existing_job_id?: string;
}

interface Batch {
  results?: SubmitResult[];
}

export interface DownloadedFile {
  path: string;
  externalId?: string;
  sourceUrl?: string;
  metadata?: Record<string, unknown>;
}

export interface Context {
  signal: AbortSignal;
  log: (stream: "stdout" | "stderr", line: string) => void;
  progress: (percent: number) => void;
}

/** A line for the run log about one track, e.g. `Song: completed (ALAC 24-bit/96 kHz)`. */
export function describeItem(item: JobItem): string {
  const name = item.title || `Track ${item.index + 1}`;
  const codec = item.codec ? item.codec.toUpperCase() : null;
  const detail =
    codec && item.bit_depth && item.sample_rate
      ? `${codec} ${item.bit_depth}-bit/${item.sample_rate / 1000} kHz`
      : codec;
  const status = item.status.replaceAll("_", " ");
  return `${name}: ${status}${detail ? ` (${detail})` : ""}${item.error ? ` — ${item.error}` : ""}`;
}

/** A music video of an album or playlist, which this plugin leaves out. */
const isVideo = (item: JobItem) => item.kind === "music-video";

/** Why a job without a finished song has none. */
function emptyReason(detail: Detail): string {
  const songs = detail.items.filter((item) => !isVideo(item));
  if (songs.length === 0 && detail.items.length > 0)
    return "it has only music videos, which are not supported";
  const failed = songs.find((item) => item.status === "failed");
  if (failed?.error) return failed.error;
  if (detail.job.error) return detail.job.error;
  // Not a failure to AMDL: Apple lacks the song in every codec asked for.
  const missing = songs.find((item) => item.status === "unavailable");
  if (missing)
    return (
      missing.status_message ||
      "Apple Music does not offer it in the chosen quality"
    );
  return `the job ended ${detail.job.status}`;
}

/** The API path of a record, such as `/library/albums/123`. */
export function recordRoute(resource: ResourceRef): string {
  return `/library/${resource.kind}s/${encodeURIComponent(resource.id)}`;
}

/** A free name for `file` in `dir`: `name.m4a`, then `name (2).m4a`, … */
async function freeName(dir: string, file: string): Promise<string> {
  const extension = path.extname(file);
  const stem = path.basename(file, extension);
  for (let n = 1; ; n++) {
    const candidate = path.join(
      dir,
      n === 1 ? file : `${stem} (${n})${extension}`,
    );
    try {
      await stat(candidate);
    } catch {
      return candidate;
    }
  }
}

async function moveFile(from: string, to: string) {
  try {
    await rename(from, to);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    await copyFile(from, to);
    await unlink(from);
  }
}

const locks = new Map<string, Promise<unknown>>();

/** Runs `task` after every earlier task with the same key has ended. */
async function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(task);
  locks.set(key, run);
  try {
    return await run;
  } finally {
    if (locks.get(key) === run) locks.delete(key);
  }
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

export interface DownloadRequest {
  /** The link AMDL downloads (album, album track, playlist or station). */
  url: string;
  /** Downloads with the same key run one after another. */
  lockKey: string;
  overrides: Overrides;
  workDir: string;
  /** The link the user gave, kept as each file's source. */
  sourceUrl: string;
  storefront: string;
}

export class AmdlDownloader {
  constructor(private readonly engine: Engine) {}

  download(
    request: DownloadRequest,
    context: Context,
  ): Promise<DownloadedFile[]> {
    return withLock(request.lockKey, () => this.#download(request, context));
  }

  async #download(
    request: DownloadRequest,
    context: Context,
  ): Promise<DownloadedFile[]> {
    const { engine } = this;
    let submitted = await this.#submit(request, context);
    if (
      submitted.result.status === "already_downloaded" &&
      submitted.result.resource
    ) {
      // A record left behind by an earlier run that ended before cleanup.
      await this.#forget(submitted.result.resource, null);
      submitted = await this.#submit(request, context);
    }
    const { result } = submitted;
    let jobId = result.job?.id ?? result.existing_job_id ?? null;
    if (!jobId && result.status === "accepted" && result.resource) {
      jobId = await this.#findJob(result.resource, context.signal);
    }
    if (!jobId) {
      throw new PluginError(
        "DOWNLOAD_FAILED",
        result.error?.message ??
          `AMDL did not queue a download (${result.status})`,
      );
    }
    context.log("stdout", `AMDL job ${jobId} for ${request.url}`);

    let detail: Detail;
    try {
      detail = await this.#follow(jobId, context);
    } catch (error) {
      if (context.signal.aborted) await this.#cancel(jobId);
      throw error;
    }
    if (context.signal.aborted) {
      await this.#cancel(jobId);
      detail = await engine.api<Detail>("GET", `/downloads/${jobId}`);
    }

    const files: DownloadedFile[] = [];
    const leftovers: string[] = [];
    try {
      if (!context.signal.aborted) {
        for (const item of detail.items.sort((a, b) => a.index - b.index)) {
          if (isVideo(item)) continue;
          if (!FINISHED_ITEM.has(item.status) || !item.output_path) continue;
          files.push(await this.#collect(item, request));
        }
      }
      for (const item of detail.items)
        if (item.output_path) leftovers.push(item.output_path);
    } finally {
      await this.#forget(result.resource ?? null, jobId);
      await this.#tidy(leftovers);
    }
    if (context.signal.aborted) throw new PluginError("CANCELLED", "Cancelled");

    if (files.length === 0) {
      throw new PluginError(
        "DOWNLOAD_FAILED",
        `Nothing was downloaded: ${emptyReason(detail)}`,
      );
    }
    const songs = detail.items.filter((item) => !isVideo(item));
    const failed = songs.filter((item) => item.status === "failed");
    if (failed.length > 0) {
      context.log(
        "stderr",
        `${failed.length} of ${songs.length} tracks failed`,
      );
    }
    context.progress(100);
    return files;
  }

  async #submit(request: DownloadRequest, context: Context) {
    let batch: Batch;
    try {
      batch = await this.engine.api<Batch>(
        "POST",
        "/downloads",
        { urls: [request.url], overrides: request.overrides },
        context.signal,
      );
    } catch (error) {
      // When nothing was accepted, the batch is the error's details.
      if (error instanceof AmdlError && error.code === "no_urls_accepted") {
        batch = (error.details ?? {}) as Batch;
      } else {
        throw explain(error);
      }
    }
    const result = batch.results?.[0];
    if (!result)
      throw new PluginError(
        "DOWNLOAD_FAILED",
        "AMDL answered without a result",
      );
    if (["invalid", "queue_full", "error"].includes(result.status)) {
      throw new PluginError(
        result.error?.code === "decryptor_unavailable"
          ? "WRAPPER_STOREFRONT"
          : "DOWNLOAD_FAILED",
        result.error?.message ?? `AMDL refused the link (${result.status})`,
      );
    }
    if (result.status === "pending") {
      throw new PluginError(
        "UNSUPPORTED_LINK",
        "AMDL has to read this link into its library first; use a song, album, playlist or station link",
      );
    }
    return { result };
  }

  /** The queued or running job of a record whose add answered without one. */
  async #findJob(
    resource: ResourceRef,
    signal: AbortSignal,
  ): Promise<string | null> {
    const deadline = Date.now() + FIND_JOB_TIMEOUT_MS;
    while (Date.now() < deadline && !signal.aborted) {
      const list = await this.engine.api<{ jobs?: Job[] }>(
        "GET",
        `/downloads?resource_id=${encodeURIComponent(resource.id)}&status=queued,running&limit=1`,
      );
      const job = list.jobs?.[0];
      if (job) return job.id;
      await sleep(POLL_MS, signal);
    }
    return null;
  }

  /**
   * Follows the job to its end, or until only music videos are left, which
   * it then cancels.
   */
  async #follow(jobId: string, context: Context): Promise<Detail> {
    const seen = new Map<string, string>();
    let videosLogged = false;
    let lastPercent = -1;
    for (;;) {
      const detail = await this.engine.api<Detail>(
        "GET",
        `/downloads/${jobId}`,
      );
      const songs = detail.items.filter((item) => !isVideo(item));
      const videos = detail.items.length - songs.length;
      if (videos > 0 && !videosLogged) {
        videosLogged = true;
        context.log(
          "stdout",
          `Leaving out ${videos} music video${videos === 1 ? "" : "s"}`,
        );
      }
      for (const item of songs) {
        const line = describeItem(item);
        if (seen.get(item.id) !== item.status) {
          seen.set(item.id, item.status);
          if (item.status !== "queued") {
            context.log(item.status === "failed" ? "stderr" : "stdout", line);
          }
        }
      }
      const percent = Math.floor((detail.job.progress ?? 0) * 100);
      if (percent !== lastPercent) {
        lastPercent = percent;
        context.progress(Math.min(99, percent));
      }
      if (TERMINAL.has(detail.job.status) || context.signal.aborted)
        return detail;
      if (videos > 0 && songs.every((item) => TERMINAL_ITEM.has(item.status))) {
        await this.#cancel(jobId);
        // Read again for the files of videos that finished meanwhile.
        return await this.engine
          .api<Detail>("GET", `/downloads/${jobId}`)
          .catch(() => detail);
      }
      await sleep(POLL_MS, context.signal);
    }
  }

  async #cancel(jobId: string) {
    await this.engine.api("POST", `/downloads/${jobId}/cancel`).catch(() => {});
    const deadline = Date.now() + CANCEL_WAIT_MS;
    while (Date.now() < deadline) {
      const detail = await this.engine
        .api<Detail>("GET", `/downloads/${jobId}`)
        .catch(() => null);
      if (!detail || TERMINAL.has(detail.job.status)) return;
      await Bun.sleep(500);
    }
  }

  async #collect(
    item: JobItem,
    request: DownloadRequest,
  ): Promise<DownloadedFile> {
    const source = item.output_path as string;
    this.#checkInside(source);
    const target = await freeName(request.workDir, path.basename(source));
    await moveFile(source, target);
    const metadata: Record<string, unknown> = {};
    if (item.title) metadata.title = item.title;
    if (item.artist) metadata.artist = item.artist;
    if (item.album) metadata.album = item.album;
    const sidecar = source.replace(/\.[^./]+$/, ".lrc");
    const lyrics = await readFile(sidecar, "utf8").catch(() => null);
    if (lyrics?.trim()) metadata.lyrics = lyrics;
    await rm(sidecar, { force: true }).catch(() => {});
    return {
      path: target,
      externalId: `${request.storefront}:song:${item.adam_id}`,
      sourceUrl: request.sourceUrl,
      metadata,
    };
  }

  /** AMDL only writes inside the engine's download folder; anything else is refused. */
  #checkInside(file: string) {
    const root = path.resolve(this.engine.downloadsDir);
    const resolved = path.resolve(file);
    if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
      throw new PluginError(
        "DOWNLOAD_FAILED",
        "AMDL wrote outside its download folder",
      );
    }
  }

  /** Drops the record (and the run) so the next download starts fresh. */
  async #forget(resource: ResourceRef | null, jobId: string | null) {
    try {
      if (resource) await this.engine.api("DELETE", recordRoute(resource));
      else if (jobId)
        await this.engine.api("DELETE", `/downloads/${jobId}?record=true`);
    } catch (error) {
      if (!(error instanceof AmdlError && error.status === 404)) {
        console.error(
          `Could not drop AMDL's record: ${(error as Error).message}`,
        );
      }
    }
  }

  /** Removes what is left of a job's files and their empty folders. */
  async #tidy(files: string[]) {
    const root = path.resolve(this.engine.downloadsDir);
    const folders = new Set<string>();
    for (const file of files) {
      const resolved = path.resolve(file);
      if (!resolved.startsWith(`${root}${path.sep}`)) continue;
      await rm(resolved, { force: true }).catch(() => {});
      await rm(resolved.replace(/\.[^./]+$/, ".lrc"), { force: true }).catch(
        () => {},
      );
      folders.add(path.dirname(resolved));
    }
    for (const folder of folders) {
      let current = folder;
      while (current.startsWith(`${root}${path.sep}`)) {
        try {
          await rmdir(current);
        } catch {
          break;
        }
        current = path.dirname(current);
      }
    }
  }
}

/** AMDL's errors as plugin errors a person can act on. */
export function explain(error: unknown): Error {
  if (!(error instanceof AmdlError)) return error as Error;
  switch (error.code) {
    case "wrapper_unavailable":
      return new PluginError(
        "WRAPPER_UNAVAILABLE",
        "The wrapper did not answer; check its address and that it runs",
      );
    case "wrapper_unauthorized":
      return new PluginError(
        "WRAPPER_UNAUTHORIZED",
        "The wrapper's gateway refused the wrapper key",
      );
    case "queue_full":
      return new PluginError("BUSY", "AMDL's queue is full; try again shortly");
    case "downloads_dir_unavailable":
      return new PluginError(
        "ENGINE_FAILED",
        "AMDL cannot write to its download folder",
      );
    default:
      return new PluginError("DOWNLOAD_FAILED", error.message);
  }
}
