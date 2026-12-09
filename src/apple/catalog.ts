/**
 * Apple Music's catalog (amp-api.music.apple.com) with the web player's
 * token: search, single songs, albums, playlists and artists for pages,
 * previews, artwork and resolving song links, charts, and (with the
 * listener's media-user-token) their recommendations.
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
    genreNames?: string[];
    trackCount?: number;
    trackNumber?: number;
    discNumber?: number;
    recordLabel?: string;
    editorialNotes?: { short?: string; standard?: string };
    /** Recommendations: `{ stringForDisplay }`. */
    title?: { stringForDisplay?: string };
  };
  relationships?: Record<string, ResourceList | undefined>;
  /** Artist views (`?views=`), by view name. */
  views?: Record<string, View | undefined>;
}

export interface ResourceList {
  data?: Resource[];
  /** The path of the next page. */
  next?: string;
}

export interface View extends ResourceList {
  attributes?: { title?: string };
}

/** One chart of `/charts`. */
export interface Chart extends ResourceList {
  name?: string;
  chart?: string;
}

export interface Body {
  data?: Resource[];
  results?: Record<string, ResourceList | Chart[] | undefined>;
  next?: string;
  errors?: { title?: string; detail?: string }[];
}

/** The search item the server lists, as in its `providers/types.ts`. */
export interface SearchItem {
  externalId: string;
  type: "track" | "album" | "playlist" | "artist" | "station";
  title: string;
  artist: string | null;
  album: string | null;
  durationSec: number | null;
  artworkUrl: string | null;
  sourceUrl: string | null;
  qualityHint: string | null;
  supportsInstantPreview: boolean;
  artistId: string | null;
  releaseDate: string | null;
  trackCount: number | null;
  trackNumber: number | null;
  description: string | null;
}

const RESOURCE_TYPES: Record<CatalogKind, string> = {
  song: "songs",
  album: "albums",
  playlist: "playlists",
  artist: "artists",
  station: "stations",
};

const SEARCH_GROUPS: Record<"track" | "album" | "playlist", string> = {
  track: "songs",
  album: "albums",
  playlist: "playlists",
};

const ITEM_TYPES: Record<CatalogKind, SearchItem["type"]> = {
  song: "track",
  album: "album",
  playlist: "playlist",
  artist: "artist",
  station: "station",
};

/** The artists an artist view lists, and the ones it holds. */
export const ARTIST_VIEWS = [
  "top-songs",
  "latest-release",
  "full-albums",
  "singles",
  "live-albums",
  "compilation-albums",
  "appears-on-albums",
  "similar-artists",
] as const;

/** A page whose items Apple splits: at most this many in all. */
const MAX_LIST = 500;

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
  if (resource.type === "artists") return "artist";
  if (resource.type === "stations") return "station";
  return null;
}

/** Plain text from Apple's editorial notes, which may hold a little HTML. */
function plainText(value: string | undefined): string | null {
  const text = value
    ?.replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .trim();
  return text || null;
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
  const artist = resource.relationships?.artists?.data?.[0];
  return {
    externalId: formatExternalId({ storefront, kind, id: resource.id }),
    type: ITEM_TYPES[kind],
    title: attributes.name,
    artist:
      kind === "artist" || kind === "station"
        ? null
        : ((kind === "playlist"
            ? attributes.curatorName
            : attributes.artistName) ?? null),
    album: kind === "song" ? (attributes.albumName ?? null) : null,
    durationSec: attributes.durationInMillis
      ? Math.round(attributes.durationInMillis / 1000)
      : null,
    artworkUrl: artworkUrl(attributes.artwork),
    sourceUrl: attributes.url ?? null,
    qualityHint: qualityLabel(attributes.audioTraits),
    supportsInstantPreview: kind === "song" && Boolean(preview),
    artistId:
      artist && kind !== "artist" && kind !== "station"
        ? formatExternalId({ storefront, kind: "artist", id: artist.id })
        : null,
    releaseDate: attributes.releaseDate ?? null,
    trackCount: attributes.trackCount ?? null,
    trackNumber: kind === "song" ? (attributes.trackNumber ?? null) : null,
    description: plainText(
      attributes.editorialNotes?.short ?? attributes.editorialNotes?.standard,
    ),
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
    userToken?: string,
    method: "GET" | "POST" = "GET",
  ) {
    const url = new URL(path, API);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    let token = await this.options.token.get();
    for (let attempt = 0; ; attempt++) {
      const response = await this.options.fetcher(url, {
        method,
        headers: {
          Authorization: `Bearer ${token}`,
          Origin: WEB_PLAYER,
          Referer: `${WEB_PLAYER}/`,
          "User-Agent": USER_AGENT,
          Accept: "application/json",
          ...(userToken ? { "Music-User-Token": userToken } : {}),
        },
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
          : AbortSignal.timeout(TIMEOUT_MS),
      });
      if (response.status === 401 && attempt === 0 && !userToken) {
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
    type: keyof typeof SEARCH_GROUPS,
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
    const found =
      (body.results?.[group] as ResourceList | undefined)?.data ?? [];
    return found.flatMap((resource) => {
      const item = toSearchItem(resource, storefront);
      return item ? [item] : [];
    });
  }

  /** One song, album, playlist or artist; songs come with their albums. */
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

  /**
   * Songs with their albums from a storefront, in `language` (Apple's `l`)
   * when given, with the anonymous web token only: no account is asked, so
   * any storefront answers. Songs the storefront lacks are left out. A
   * language Apple refuses is dropped for that storefront's own.
   */
  async songs(
    storefront: string,
    ids: string[],
    language: string | null,
    signal?: AbortSignal,
  ): Promise<Resource[]> {
    const found: Resource[] = [];
    for (let start = 0; start < ids.length; start += 100) {
      const query: Record<string, string> = {
        ids: ids.slice(start, start + 100).join(","),
        include: "albums",
      };
      const path = `/v1/catalog/${storefront}/songs`;
      let body: Body;
      try {
        body = await this.#get(
          path,
          language ? { ...query, l: language } : query,
          signal,
        );
      } catch (error) {
        if (!language || !(error instanceof PluginError)) throw error;
        if (error.code === "NOT_FOUND") continue;
        if (!/ 400/.test(error.message)) throw error;
        body = await this.#get(path, query, signal);
      }
      found.push(...(body.data ?? []));
    }
    return found;
  }

  /**
   * An album or playlist with its tracks (all of them, up to 500), or an
   * artist with its views. Albums and playlists come with their artists.
   */
  async page(id: ExternalId, signal?: AbortSignal): Promise<Resource> {
    const query: Record<string, string> =
      id.kind === "artist"
        ? { views: ARTIST_VIEWS.join(",") }
        : { include: "tracks,artists" };
    const body = await this.#get(
      `/v1/catalog/${id.storefront}/${RESOURCE_TYPES[id.kind]}/${encodeURIComponent(id.id)}`,
      query,
      signal,
    );
    const found = body.data?.[0];
    if (!found)
      throw new PluginError("NOT_FOUND", "Apple Music doesn't have this");
    const tracks = found.relationships?.tracks;
    while (tracks?.next && (tracks.data?.length ?? 0) < MAX_LIST) {
      const next = await this.#get(tracks.next, {}, signal);
      tracks.data = [...(tracks.data ?? []), ...(next.data ?? [])];
      tracks.next = next.next;
    }
    return found;
  }

  /** The storefront's charts of the given types, from `offset`. */
  async charts(
    storefront: string,
    types: readonly string[],
    limit: number,
    offset: number,
    signal?: AbortSignal,
  ): Promise<Record<string, Chart | undefined>> {
    const body = await this.#get(
      `/v1/catalog/${storefront}/charts`,
      {
        types: types.join(","),
        limit: String(Math.max(1, Math.min(50, limit))),
        ...(offset > 0 ? { offset: String(offset) } : {}),
      },
      signal,
    );
    const charts: Record<string, Chart | undefined> = {};
    for (const type of types) {
      const found = body.results?.[type];
      charts[type] = Array.isArray(found) ? found[0] : undefined;
    }
    return charts;
  }

  /** The listener's own station ("Personal Station"), when they have one. */
  async personalStations(
    userToken: string,
    signal?: AbortSignal,
  ): Promise<Resource[]> {
    const body = await this.#get(
      "/v1/me/stations",
      { "filter[identity]": "personal" },
      signal,
      userToken,
    );
    return body.data ?? [];
  }

  /** The next songs of a station, as the web player asks for them. */
  async stationTracks(
    userToken: string,
    stationId: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<Resource[]> {
    const body = await this.#get(
      `/v1/me/stations/next-tracks/${encodeURIComponent(stationId)}`,
      { limit: String(Math.max(1, Math.min(25, limit))) },
      signal,
      userToken,
      "POST",
    );
    return (body.data ?? []).filter((resource) => resource.type === "songs");
  }

  /** The first artist a name finds, or null. */
  async findArtist(
    storefront: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<Resource | null> {
    const body = await this.#get(
      `/v1/catalog/${storefront}/search`,
      { term: name, types: "artists", limit: "1" },
      signal,
    );
    return (
      (body.results?.artists as ResourceList | undefined)?.data?.[0] ?? null
    );
  }

  /** The first song a title and artist find, with its artist. */
  async findSong(
    storefront: string,
    title: string,
    artist: string | null,
    signal?: AbortSignal,
  ): Promise<Resource | null> {
    const body = await this.#get(
      `/v1/catalog/${storefront}/search`,
      {
        term: artist ? `${title} ${artist}` : title,
        types: "songs",
        limit: "1",
        include: "artists",
      },
      signal,
    );
    return (body.results?.songs as ResourceList | undefined)?.data?.[0] ?? null;
  }

  /** An artist's top songs and similar artists. */
  async artistRadio(
    storefront: string,
    artistId: string,
    signal?: AbortSignal,
  ): Promise<{ topSongs: Resource[]; similar: Resource[] }> {
    const body = await this.#get(
      `/v1/catalog/${storefront}/artists/${encodeURIComponent(artistId)}`,
      { views: "top-songs,similar-artists" },
      signal,
    );
    const views = body.data?.[0]?.views;
    return {
      topSongs: views?.["top-songs"]?.data ?? [],
      similar: views?.["similar-artists"]?.data ?? [],
    };
  }

  /** The listener's recommendations, with their contents. */
  async recommendations(
    userToken: string,
    limit: number,
    signal?: AbortSignal,
  ): Promise<Resource[]> {
    const body = await this.#get(
      "/v1/me/recommendations",
      { limit: String(Math.max(1, Math.min(30, limit))) },
      signal,
      userToken,
    );
    return body.data ?? [];
  }
}
