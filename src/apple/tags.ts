/**
 * Tags for downloaded songs from the catalog of a chosen storefront, in its
 * own language. AMDL reads the catalog with the signed-in account, which
 * Apple only serves in the account's own region; these come from the
 * anonymous web token instead, so any storefront's names can be used. The
 * server keeps them as each file's metadata, and the workflow's
 * metadata-normalize step writes them into the file.
 */
import type { Resource } from "./catalog";

export interface SongTags {
  title?: string;
  artist?: string;
  album?: string;
  albumArtist?: string;
  genre?: string;
  trackNumber?: number;
  discNumber?: number;
  year?: number;
}

/** A song's tags from its catalog entry (with its album included). */
export function songTags(song: Resource, separator = ""): SongTags {
  const attributes = song.attributes ?? {};
  const album = song.relationships?.albums?.data?.[0]?.attributes;
  const tags: SongTags = {};
  if (attributes.name) tags.title = attributes.name;
  // Like AMDL: several artists joined by Separator between artists, when set.
  const names = (song.relationships?.artists?.data ?? [])
    .map((artist) => artist.attributes?.name?.trim() ?? "")
    .filter(Boolean);
  const joined =
    separator && names.length > 1 ? names.join(separator) : undefined;
  const artist = joined ?? attributes.artistName;
  if (artist) tags.artist = artist;
  if (attributes.albumName) tags.album = attributes.albumName;
  const albumArtist = album?.artistName ?? attributes.artistName;
  if (albumArtist) {
    tags.albumArtist =
      joined && albumArtist === attributes.artistName ? joined : albumArtist;
  }
  // Apple lists the specific genre first and its generic "Music" last.
  const genre = attributes.genreNames?.[0];
  if (genre) tags.genre = genre;
  if (attributes.trackNumber) tags.trackNumber = attributes.trackNumber;
  if (attributes.discNumber) tags.discNumber = attributes.discNumber;
  const year = Number(
    (album?.releaseDate ?? attributes.releaseDate)?.slice(0, 4),
  );
  if (Number.isInteger(year) && year > 0) tags.year = year;
  return tags;
}

/** The song id of a download's `storefront:song:id` external id. */
export function songIdOf(externalId: string | undefined): string | null {
  const match = /^[a-z]{2}:song:(\d+)$/.exec(externalId ?? "");
  return match ? match[1] : null;
}
