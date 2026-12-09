/**
 * Apple Music links: what a music.apple.com URL names, and the external IDs
 * this plugin hands the server (`<storefront>:<kind>:<id>`), which carry the
 * storefront so previews and artwork resolve in the same catalog as the
 * search that found them.
 */

export type LinkKind =
  | "song"
  | "album"
  | "playlist"
  | "artist"
  | "station"
  | "music-video"
  | "library-playlist";

export interface AppleMusicLink {
  storefront: string;
  kind: LinkKind;
  id: string;
  /** An album link's `?i=` song. */
  songId: string | null;
  /** The link as given, without a fragment. */
  url: string;
}

const STOREFRONT = /^[a-z]{2}$/;
const NUMERIC = /^\d+$/;
const PLAYLIST_ID = /^pl\.[\w-]+$/;
const LIBRARY_PLAYLIST_ID = /^p\.[\w-]+$/;
const STATION_ID = /^ra\.[\w-]+$/;

/** The last path segment that looks like `pattern`, or null. */
function lastMatching(parts: string[], pattern: RegExp): string | null {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (pattern.test(parts[i])) return parts[i];
  }
  return null;
}

/** Parses a music.apple.com link, or returns null for anything else. */
export function parseAppleMusicUrl(input: string): AppleMusicLink | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.hostname.toLowerCase();
  if (host !== "music.apple.com" && !host.endsWith(".music.apple.com")) {
    return null;
  }
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const storefront = parts[0]?.toLowerCase();
  if (!storefront || !STOREFRONT.test(storefront)) return null;
  url.hash = "";
  const base = { storefront, url: url.toString() };
  const type = parts[1];
  const rest = parts.slice(2);
  switch (type) {
    case "album": {
      const id = lastMatching(rest, NUMERIC);
      if (!id) return null;
      const song = url.searchParams.get("i");
      return {
        ...base,
        kind: "album",
        id,
        songId: song && NUMERIC.test(song) ? song : null,
      };
    }
    case "song": {
      const id = lastMatching(rest, NUMERIC);
      return id ? { ...base, kind: "song", id, songId: id } : null;
    }
    case "playlist": {
      const id = lastMatching(rest, PLAYLIST_ID);
      return id ? { ...base, kind: "playlist", id, songId: null } : null;
    }
    case "artist": {
      const id = lastMatching(rest, NUMERIC);
      return id ? { ...base, kind: "artist", id, songId: null } : null;
    }
    case "station": {
      const id = lastMatching(rest, STATION_ID);
      return id ? { ...base, kind: "station", id, songId: null } : null;
    }
    case "music-video": {
      const id = lastMatching(rest, NUMERIC);
      return id ? { ...base, kind: "music-video", id, songId: null } : null;
    }
    case "library": {
      if (rest[0] !== "playlist") return null;
      const id = lastMatching(rest, LIBRARY_PLAYLIST_ID);
      return id
        ? { ...base, kind: "library-playlist", id, songId: null }
        : null;
    }
    default:
      return null;
  }
}

export type CatalogKind = "song" | "album" | "playlist" | "artist" | "station";

export interface ExternalId {
  storefront: string;
  kind: CatalogKind;
  id: string;
}

const KINDS = new Set<CatalogKind>([
  "song",
  "album",
  "playlist",
  "artist",
  "station",
]);

export function formatExternalId(value: ExternalId): string {
  return `${value.storefront}:${value.kind}:${value.id}`;
}

export function parseExternalId(value: unknown): ExternalId | null {
  if (typeof value !== "string") return null;
  const [storefront, kind, id, ...extra] = value.split(":");
  if (extra.length > 0 || !storefront || !kind || !id) return null;
  if (!STOREFRONT.test(storefront) || !KINDS.has(kind as CatalogKind)) {
    return null;
  }
  const pattern =
    kind === "playlist"
      ? PLAYLIST_ID
      : kind === "station"
        ? STATION_ID
        : NUMERIC;
  if (!pattern.test(id)) return null;
  return { storefront, kind: kind as CatalogKind, id };
}

/** A storefront setting, lower-cased, or the fallback when it is not one. */
export function normalizeStorefront(value: unknown, fallback = "us"): string {
  const storefront =
    typeof value === "string" ? value.trim().toLowerCase() : "";
  return STOREFRONT.test(storefront) ? storefront : fallback;
}

/** The album link AMDL downloads one song of an album from. */
export function albumSongUrl(
  storefront: string,
  albumId: string,
  songId: string,
): string {
  return `https://music.apple.com/${storefront}/album/${albumId}?i=${songId}`;
}
