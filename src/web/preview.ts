/**
 * Which preview a song gets: the full song from the cache when it is
 * there; else it is fetched, and played in full if that finishes within a
 * short wait. A slower fetch carries on in the background (the next play is
 * full), and this call answers with an error so the caller plays Apple's
 * 30-second clip instead. A song that fails is not tried again for a while.
 */
import { PluginError } from "../protocol";
import type { PreviewCache, PreviewServer } from "./cache";
import type { WebPlayback } from "./playback";

const WAIT_MS = 15_000;
const RETRY_MS = 10 * 60_000;
const REMEMBERED = 500;
/** Failures that are about the setup, not the song, are not remembered per song. */
const SETUP_ERRORS = new Set([
  "NO_USER_TOKEN",
  "HELPER_MISSING",
  "HELPER_FAILED",
]);

function wait(
  job: Promise<unknown>,
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(false), ms);
    const abort = () => resolve(false);
    signal?.addEventListener("abort", abort, { once: true });
    job
      .then(
        () => resolve(true),
        (error) => reject(error),
      )
      .finally(() => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
      });
  });
}

export class FullPreviews {
  #failed = new Map<string, { message: string; until: number }>();

  constructor(
    private readonly cache: PreviewCache,
    private readonly server: PreviewServer,
    private readonly playback: WebPlayback,
    private readonly waitMs = WAIT_MS,
  ) {}

  /** The loopback URL of the full song, or an error saying why not (yet). */
  async url(id: string, signal?: AbortSignal): Promise<string> {
    if (await this.cache.get(id)) return this.server.url(id);
    const failed = this.#failed.get(id);
    if (failed && failed.until > Date.now()) {
      throw new PluginError("FULL_PREVIEW_UNAVAILABLE", failed.message);
    }
    const job =
      this.cache.filling(id) ??
      this.cache.fill(id, async () =>
        this.playback.stream(id, await this.playback.resolve(id)),
      );
    job.catch((error) => {
      if (error instanceof PluginError && SETUP_ERRORS.has(error.code)) return;
      this.#failed.set(id, {
        message: error instanceof Error ? error.message : String(error),
        until: Date.now() + RETRY_MS,
      });
      if (this.#failed.size > REMEMBERED) {
        this.#failed.delete(this.#failed.keys().next().value as string);
      }
    });
    if (!(await wait(job, this.waitMs, signal))) {
      throw new PluginError(
        "FULL_PREVIEW_PENDING",
        "The full song is still downloading; it plays in full next time",
      );
    }
    return this.server.url(id);
  }
}
