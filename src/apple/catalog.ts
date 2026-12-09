/**
 * Apple Music's catalog (amp-api.music.apple.com) with the web player's
 * token: search, and single songs, albums and playlists for previews,
 * artwork and resolving song links.
 */
import { PluginError } from "../protocol";
import { type CatalogKind, type ExternalId, formatExternalId } from "./links";
import { USER_AGENT, WEB_PLAYER, type WebToken } from "./token";

const API = "https://amp-api.music.apple.com";
const TIMEOUT_MS = 15_000;
const ARTWORK_SIZE = 1200;

export interface Artwork {
  url?: string;
  width?: number;
  height?: number;
}

export interface Resource {
  id: string;
  type: string;
  attributes?: {
    name?: string;
    artistName?: string;
    albumName?: string;
    curatorName?: string;
    durationInMillis?: number;
    url?: string;
    artwork?: Artwork;
    audioTraits?: string[];
    previews?: { url?: string }[];
    isrc?: string;
    releaseDate?: string;
    trackCount?: number;
  };
  relationships?: Record<string, { data?: Resource[] } | undefined>;
}

interface Body {
  data?: Resource[];
  results?: Record<string, { data?: Resource[] } | undefined>;
  errors?: { title?: string; detail?: string }[];
}

/** The search item the server lists, as in its `providers/types.ts`. */
export interface SearchItem {
  externalId: string;
  type: "track" | "album" | "playlist";
  title: string;
  artist: string | null;
  album: string | null;
  durationSec: number | null;
  artworkUrl: string | null;
  sourceUrl: string | null;
  qualityHint: string | null;
  supportsInstantPreview: boolean;
}

const RESOURCE_TYPES: Record<CatalogKind, string> = {
  song: "songs",
  album: "albums",
  playlist: "playlists",
};

const SEARCH_GROUPS: Record<SearchItem["type"], string> = {
  track: "songs",
  album: "albums",
  playlist: "playlists",
};

/** Fills an artwork URL template (`{w}x{h}bb.{f}`) at a square size. */
export function artworkUrl(artwork: Artwork | undefined, size = ARTWORK_SIZE) {
  const template = artwork?.url;
  if (!template) return null;
  const width = Math.min(size, artwork.width || size);
  const height = Math.min(size, artwork.height || size);
  return template
    .replace("{w}", String(width))
    .replace("{h}", String(height))
    .replace("{f}", "jpg")
    .replace("{c}", "bb");
}

/** Apple's audio traits as a short label, best first, or null. */
export function qualityLabel(traits: string[] | undefined): string | null {
  if (!traits?.length) return null;
  const labels: string[] = [];
  if (traits.includes("hi-res-lossless")) labels.push("Hi-Res Lossless");
  else if (traits.includes("lossless")) labels.push("Lossless");
  if (traits.includes("atmos")) labels.push("Dolby Atmos");
  if (labels.length === 0 && traits.includes("lossy-stereo")) {
    labels.push("AAC");
  }
  return labels.length ? labels.join(" · ") : null;
}

function kindOf(resource: Resource): CatalogKind | null {
  if (resource.type === "songs") return "song";
  if (resource.type === "albums") return "album";
  if (resource.type === "playlists") return "playlist";
  return null;
}

/** A catalog resource as a search item, or null for other types. */
export function toSearchItem(
  resource: Resource,
  storefront: string,
): SearchItem | null {
  const kind = kindOf(resource);
  const attributes = resource.attributes;
  if (!kind || !attributes?.name) return null;
  const preview = attributes.previews?.[0]?.url;
  return {
    externalId: formatExternalId({ storefront, kind, id: resource.id }),
    type: kind === "song" ? "track" : kind,
    title: attributes.name,
    artist:
      (kind === "playlist" ? attributes.curatorName : attributes.artistName) ??
      null,
    album: kind === "song" ? (attributes.albumName ?? null) : null,
    durationSec: attributes.durationInMillis
      ? Math.round(attributes.durationInMillis / 1000)
      : null,
    artworkUrl: artworkUrl(attributes.artwork),
    sourceUrl: attributes.url ?? null,
    qualityHint: qualityLabel(attributes.audioTraits),
    supportsInstantPreview: kind === "song" && Boolean(preview),
  };
}

export interface CatalogOptions {
  token: WebToken;
  fetcher: typeof fetch;
}

export class Catalog {
  constructor(private readonly options: CatalogOptions) {}

  async #get(
    path: string,
    query: Record<string, string>,
    signal?: AbortSignal,
  ) {
    const url = new URL(path, API);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    let token = await this.options.token.get();
    for (let attempt = 0; ; attempt++) {
      const response = await this.options.fetcher(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: WEB_PLAYER,
          Referer: `${WEB_PLAYER}/`,
          "User-Agent": USER_AGENT,
          Accept: "application/json",
        },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
          : AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 401 && attempt === 0) {
        await response.body?.cancel();
        token = await this.options.token.renew(token);
        continue;
      }
      if (response.status === 404) {
        await response.body?.cancel();
        throw new PluginError("NOT_FOUND", "Apple Music doesn't have this");
      }
      if (response.status === 429) {
        await response.body?.cancel();
        throw new PluginError(
          "RATE_LIMITED",
          "Apple Music is throttling this server; try again later or set a catalog proxy",
        );
      }
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as Body | null;
        const detail = body?.errors?.[0]?.detail ?? body?.errors?.[0]?.title;
        throw new PluginError(
          "UPSTREAM_ERROR",
          `Apple Music answered ${response.status}${detail ? `: ${detail}` : ""}`,
        );
      }
      return (await response.json()) as Body;
    }
  }

  async search(
    storefront: string,
    term: string,
    type: SearchItem["type"],
    limit: number,
    signal?: AbortSignal,
  ): Promise<SearchItem[]> {
    const group = SEARCH_GROUPS[type];
    const body = await this.#get(
      `/v1/catalog/${storefront}/search`,
      {
        term,
        types: group,
        limit: String(Math.max(1, Math.min(25, limit))),
      },
      signal,
    );
    const found = body.results?.[group]?.data ?? [];
    return found.flatMap((resource) => {
      const item = toSearchItem(resource, storefront);
      return item ? [item] : [];
    });
  }

  /** One song, album or playlist; songs come with their albums. */
  async resource(id: ExternalId, signal?: AbortSignal): Promise<Resource> {
    const body = await this.#get(
      `/v1/catalog/${id.storefront}/${RESOURCE_TYPES[id.kind]}/${encodeURIComponent(id.id)}`,
      id.kind === "song" ? { include: "albums" } : {},
      signal,
    );
    const found = body.data?.[0];
    if (!found)
      throw new PluginError("NOT_FOUND", "Apple Music doesn't have this");
    return found;
  }
}
