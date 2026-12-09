/**
 * Full songs the way music.apple.com plays them: `webPlayback` answers a
 * Widevine-protected AAC-LC (256 kbit/s) HLS playlist for a subscriber's
 * media-user-token, `acquireWebPlaybackLicense` answers a license for a
 * challenge amhelper's CDM makes, and amhelper decrypts the file into a
 * plain fragmented M4A. This mirrors amcore-go's `playback` resolver.
 */

import { USER_AGENT, WEB_PLAYER, type WebToken } from "../apple/token";
import { PluginError } from "../protocol";

export const WEB_PLAYBACK_URL =
  "https://play.music.apple.com/WebObjects/MZPlay.woa/wa/webPlayback";
export const WEB_LICENSE_URL =
  "https://play.itunes.apple.com/WebObjects/MZPlay.woa/wa/acquireWebPlaybackLicense";
const AAC_LC_FLAVOR = "28:ctrp256";
const WIDEVINE_SYSTEM_ID = "edef8ba9-79d6-4ace-a3c8-27dcd51d21ed";
const WIDEVINE_CONTENT_KEY = 2;
const TIMEOUT_MS = 20_000;
const MAX_PLAYLIST_BYTES = 1024 * 1024;

/** A playback answer that carries a `failureType` instead of an asset. */
export class PlaybackFailure extends Error {
  constructor(
    readonly endpoint: string,
    readonly failureType: string,
    message: string,
  ) {
    super(message || `Apple Music refused ${endpoint} (${failureType})`);
  }
  /** The media-user-token is missing, invalid or expired. */
  get tokenRejected() {
    return this.failureType === "2002";
  }
  /** The song is withdrawn or not sold in the account's region. */
  get unavailableInRegion() {
    return this.failureType === "3076" || this.failureType === "3077";
  }
}

function failureType(value: unknown): string {
  const text = String(value ?? "").trim();
  return text === "null" ? "" : text;
}

/** The AAC-LC playlist URL of a `webPlayback` answer. */
export function playlistUrl(answer: unknown): string {
  const body = (answer ?? {}) as {
    failureType?: unknown;
    customerMessage?: string;
    songList?: {
      "hls-playlist-url"?: string;
      assets?: { flavor?: string; URL?: string }[];
    }[];
  };
  const failure = failureType(body.failureType);
  if (failure) {
    throw new PlaybackFailure(
      "webPlayback",
      failure,
      body.customerMessage?.trim() ?? "",
    );
  }
  const song = body.songList?.[0];
  if (song?.["hls-playlist-url"]) return song["hls-playlist-url"];
  const asset = song?.assets?.find((a) => a.flavor === AAC_LC_FLAVOR && a.URL);
  if (asset?.URL) return asset.URL;
  throw new PluginError(
    "NOT_FOUND",
    "Apple Music has no web stream of this song",
  );
}

/** The license of an `acquireWebPlaybackLicense` answer, in base64. */
export function licenseOf(answer: unknown): string {
  const body = (answer ?? {}) as {
    failureType?: unknown;
    customerMessage?: string;
    status?: number;
    license?: string;
  };
  const failure = failureType(body.failureType);
  if (failure) {
    throw new PlaybackFailure(
      "acquireWebPlaybackLicense",
      failure,
      body.customerMessage?.trim() ?? "",
    );
  }
  if (!body.license) {
    throw new PluginError(
      "UPSTREAM_ERROR",
      `Apple Music sent no license (status ${body.status ?? "?"})`,
    );
  }
  return body.license;
}

/** The attributes of an HLS tag, such as `METHOD=SAMPLE-AES,URI="…"`. */
export function parseAttributes(list: string): Record<string, string> {
  const out: Record<string, string> = {};
  const pattern = /([A-Z0-9-]+)=("[^"]*"|[^,]*)/g;
  for (const match of list.matchAll(pattern)) {
    const raw = match[2];
    out[match[1]] = raw.startsWith('"') ? raw.slice(1, -1) : raw;
  }
  return out;
}

export interface AacMedia {
  /** The encrypted M4A, from `#EXT-X-MAP`. */
  mediaUri: string;
  /** The Widevine key URI, such as `data:text/plain;base64,…`. */
  keyUri: string;
  /** The key id after the comma in `keyUri`, in base64. */
  kid: string;
  /** The song's length in seconds, from the segments. */
  seconds: number;
}

/**
 * The media file, Widevine key and length of a web AAC-LC media playlist.
 * An explicit Widevine `KEYFORMAT` wins over an untagged `data:` URI;
 * FairPlay (`skd://`) and PlayReady keys are ignored.
 */
export function parseAacPlaylist(body: string, baseUrl: string): AacMedia {
  let mediaUri = "";
  let keyUri = "";
  let kid = "";
  let explicit = false;
  let seconds = 0;
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-KEY:".length));
      const uri = attrs.URI ?? "";
      const format = (attrs.KEYFORMAT ?? "").toLowerCase();
      const widevine = format.includes(WIDEVINE_SYSTEM_ID);
      const untagged =
        format === "" && !uri.startsWith("skd://") && uri.includes(",");
      if (!uri || !(widevine || (!explicit && untagged))) continue;
      const id = uri.slice(uri.indexOf(",") + 1);
      if (!uri.includes(",") || !id) continue;
      keyUri = uri;
      kid = id;
      if (widevine) explicit = true;
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const uri = parseAttributes(line.slice("#EXT-X-MAP:".length)).URI;
      if (uri) mediaUri = new URL(uri, baseUrl).toString();
    } else if (line.startsWith("#EXTINF:")) {
      const value = Number.parseFloat(
        line.slice("#EXTINF:".length).split(",")[0],
      );
      if (Number.isFinite(value) && value > 0) seconds += value;
    }
  }
  if (!mediaUri)
    throw new PluginError(
      "UPSTREAM_ERROR",
      "Apple Music's web playlist names no media file",
    );
  if (!keyUri || !kid || !decodeKid(kid)) {
    throw new PluginError(
      "UPSTREAM_ERROR",
      "Apple Music's web playlist has no Widevine key",
    );
  }
  return { mediaUri, keyUri, kid, seconds };
}

/** A key id in any base64 flavour, or null. */
export function decodeKid(value: string): Uint8Array | null {
  const text = value.trim().replaceAll("-", "+").replaceAll("_", "/");
  if (!/^[A-Za-z0-9+/]+=*$/.test(text)) return null;
  try {
    const bytes = Buffer.from(text, "base64");
    return bytes.length > 0 ? new Uint8Array(bytes) : null;
  } catch {
    return null;
  }
}

export interface LicenseKey {
  kid: string;
  key: string;
  type: number;
}

/**
 * The content key (hex) for a playlist's key id: the one whose id is the
 * last 16 bytes of it, else the first content key.
 */
export function contentKey(keys: LicenseKey[], kid: string): string | null {
  const content = keys.filter(
    (k) => k.type === WIDEVINE_CONTENT_KEY && /^[0-9a-f]{32}$/i.test(k.key),
  );
  const bytes = decodeKid(kid);
  const wanted = bytes ? Buffer.from(bytes.slice(-16)).toString("hex") : "";
  const match = content.find((k) => k.kid.toLowerCase() === wanted);
  return (match ?? content[0])?.key.toLowerCase() ?? null;
}

/** amhelper, bound to its current config. */
export interface HelperClient {
  call<T>(
    method: "GET" | "POST",
    route: string,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T>;
  open(
    method: "GET" | "POST",
    route: string,
    body?: unknown,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<Response>;
}

/** Where media-user-tokens come from. */
export interface UserTokens {
  /** A token, or null when none is configured. */
  get(signal?: AbortSignal): Promise<string | null>;
  /** A fresh token after Apple refused `token`, or null. */
  refused(token: string, signal?: AbortSignal): Promise<string | null>;
}

export interface Resolved {
  media: string;
  key: string;
  seconds: number;
}

export class WebPlayback {
  constructor(
    private readonly options: {
      token: WebToken;
      tokens: UserTokens;
      helper: HelperClient;
      fetcher: typeof fetch;
    },
  ) {}

  /** The media file, content key and length of a catalog song. */
  async resolve(id: string, signal?: AbortSignal): Promise<Resolved> {
    const playlist = playlistUrl(
      await this.#play(
        WEB_PLAYBACK_URL,
        { salableAdamId: id, language: "en-US" },
        signal,
      ),
    );
    const response = await this.options.fetcher(playlist, {
      headers: { "User-Agent": USER_AGENT },
      signal: this.#signal(signal),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new PluginError(
        "UPSTREAM_ERROR",
        `Apple Music's web playlist answered ${response.status}`,
      );
    }
    const text = await response.text();
    if (text.length > MAX_PLAYLIST_BYTES) {
      throw new PluginError(
        "UPSTREAM_ERROR",
        "Apple Music's web playlist is too large",
      );
    }
    const media = parseAacPlaylist(text, playlist);
    const { session, challenge } = await this.options.helper.call<{
      session: string;
      challenge: string;
    }>("POST", "/widevine/challenge", { kid: media.kid }, signal);
    const license = licenseOf(
      await this.#play(
        WEB_LICENSE_URL,
        {
          challenge,
          uri: media.keyUri,
          "key-system": "com.widevine.alpha",
          adamId: id,
          isLibrary: false,
          "user-initiated": true,
        },
        signal,
      ),
    );
    const { keys } = await this.options.helper.call<{ keys: LicenseKey[] }>(
      "POST",
      "/widevine/keys",
      { session, license },
      signal,
    );
    const key = contentKey(keys ?? [], media.kid);
    if (!key)
      throw new PluginError(
        "UPSTREAM_ERROR",
        "Apple Music's license has no content key",
      );
    return { media: media.mediaUri, key, seconds: media.seconds };
  }

  /** The decrypted song as a fragmented M4A stream. */
  async stream(
    id: string,
    resolved: Resolved,
    signal?: AbortSignal,
  ): Promise<Response> {
    await this.options.helper.call("POST", `/aac/${id}`, resolved, signal);
    // The body streams for as long as the song downloads.
    return this.options.helper.open(
      "GET",
      `/aac/${id}.m4a`,
      undefined,
      signal,
      10 * 60_000,
    );
  }

  /** A playback POST, retried once with a new token for each kind Apple refuses. */
  async #play(
    endpoint: string,
    body: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    let user = await this.options.tokens.get(signal);
    if (!user)
      throw new PluginError(
        "NO_USER_TOKEN",
        "No media-user-token to play full songs with",
      );
    let developer = await this.options.token.get();
    let renewedUser = false;
    let renewedDeveloper = false;
    for (;;) {
      const response = await this.options.fetcher(endpoint, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${developer}`,
          "X-Apple-Music-User-Token": user,
          "Content-Type": "application/json",
          Origin: WEB_PLAYER,
          Referer: `${WEB_PLAYER}/`,
          "User-Agent": USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: this.#signal(signal),
      });
      if (response.status === 401 && !renewedDeveloper) {
        await response.body?.cancel();
        developer = await this.options.token.renew(developer);
        renewedDeveloper = true;
        continue;
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new PluginError(
          "UPSTREAM_ERROR",
          `Apple Music playback answered ${response.status}`,
        );
      }
      const answer = (await response.json()) as { failureType?: unknown };
      if (failureType(answer.failureType) === "2002" && !renewedUser) {
        renewedUser = true;
        const fresh = await this.options.tokens.refused(user, signal);
        if (fresh && fresh !== user) {
          user = fresh;
          continue;
        }
      }
      return answer;
    }
  }

  #signal(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }
}
