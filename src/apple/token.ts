/**
 * The bearer token Apple's web player uses for amp-api.music.apple.com,
 * read from the player's script bundle the way AMDL (amcore-go) does, and
 * kept in the plugin's data folder until halfway to its expiry.
 */
import { readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

export const WEB_PLAYER = "https://music.apple.com";
export const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

const INDEX_SCRIPT = /\/assets\/index[~-][^"'\s]+\.js/g;
const JWT = /eyJ[A-Za-z0-9_\-=]{10,}\.[A-Za-z0-9_\-=]+\.[A-Za-z0-9_\-=]+/g;
const FALLBACK_TTL_MS = 6 * 60 * 60_000;
const LEEWAY_MS = 60 * 60_000;
const MAX_PAGE_BYTES = 4 * 1024 * 1024;
const MAX_SCRIPT_BYTES = 32 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 20_000;

/** The web player's index bundles named in its HTML, each once. */
export function indexScripts(html: string): string[] {
  return [...new Set(html.match(INDEX_SCRIPT) ?? [])];
}

function decodePart(part: string): Record<string, unknown> | null {
  try {
    const json = Buffer.from(part.replace(/=+$/, ""), "base64url").toString(
      "utf8",
    );
    const value = JSON.parse(json);
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

/** A JWT's `exp` in milliseconds, or null. */
export function jwtExpiry(token: string): number | null {
  const claims = decodePart(token.split(".")[1] ?? "");
  const exp = claims?.exp;
  return typeof exp === "number" && exp > 0 ? exp * 1000 : null;
}

/**
 * The web player's token in a bundle: one whose header names the
 * `WebPlayKid` key first, else the first well-formed JWT, else null.
 */
export function extractToken(script: string): string | null {
  const all = script.match(JWT) ?? [];
  const valid = all.filter((token) => decodePart(token.split(".")[0]) !== null);
  return (
    valid.find(
      (token) => decodePart(token.split(".")[0])?.kid === "WebPlayKid",
    ) ??
    valid[0] ??
    null
  );
}

/** How long to keep a token: half its life, ending an hour before `exp`. */
export function usableUntil(token: string, now = Date.now()): number {
  const exp = jwtExpiry(token);
  if (exp === null || exp <= now) return now + FALLBACK_TTL_MS / 2;
  const half = now + (exp - now) / 2;
  return Math.max(now + 60_000, Math.min(half, exp - LEEWAY_MS));
}

async function readLimited(response: Response, limit: number): Promise<string> {
  const length = Number(response.headers.get("content-length")) || 0;
  if (length > limit) throw new Error("Apple's web player answered too much");
  const text = await response.text();
  if (text.length > limit)
    throw new Error("Apple's web player answered too much");
  return text;
}

interface Saved {
  token: string;
  until: number;
}

export class WebToken {
  #file: string | null = null;
  #value: Saved | null = null;
  #refresh: Promise<string> | null = null;
  constructor(private readonly fetcher: typeof fetch) {}

  async load(dataDir: string) {
    this.#file = path.join(dataDir, "web-token.json");
    try {
      const saved = JSON.parse(await readFile(this.#file, "utf8")) as Saved;
      if (typeof saved.token === "string" && saved.until > Date.now()) {
        this.#value = saved;
      }
    } catch {}
  }

  /** Whether a token is in hand, so a call needs no request to Apple first. */
  get cached() {
    return this.#value !== null && this.#value.until > Date.now();
  }

  async get(): Promise<string> {
    if (this.#value && this.#value.until > Date.now()) return this.#value.token;
    return this.#fetchOnce();
  }

  /** Drops `rejected` (Apple answered 401 to it) and reads a new one. */
  async renew(rejected: string): Promise<string> {
    if (this.#value?.token === rejected) this.#value = null;
    return this.get();
  }

  #fetchOnce(): Promise<string> {
    this.#refresh ??= this.#scrape().finally(() => {
      this.#refresh = null;
    });
    return this.#refresh;
  }

  async #scrape(): Promise<string> {
    const headers = { "User-Agent": USER_AGENT };
    const page = await this.fetcher(`${WEB_PLAYER}/us/browse`, {
      headers,
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!page.ok) {
      await page.body?.cancel();
      throw new Error(`Apple's web player answered ${page.status}`);
    }
    const scripts = indexScripts(await readLimited(page, MAX_PAGE_BYTES));
    if (scripts.length === 0) {
      throw new Error("Apple's web player has no script bundle to read");
    }
    for (const script of scripts) {
      const response = await this.fetcher(`${WEB_PLAYER}${script}`, {
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      });
      if (!response.ok) {
        await response.body?.cancel();
        continue;
      }
      const token = extractToken(await readLimited(response, MAX_SCRIPT_BYTES));
      if (!token) continue;
      this.#value = { token, until: usableUntil(token) };
      await this.#save().catch((error) =>
        console.error(`Could not save the catalog token: ${error}`),
      );
      return token;
    }
    throw new Error("Apple's web player bundle has no catalog token");
  }

  async #save() {
    if (!this.#file || !this.#value) return;
    const temporary = `${this.#file}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(this.#value), { mode: 0o600 });
    await rename(temporary, this.#file);
  }
}
