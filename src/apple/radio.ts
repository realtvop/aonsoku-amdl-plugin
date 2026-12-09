/**
 * Discovery Station's Apple Music side: tracks from the listener's seed
 * artists and songs, their top songs and those of similar artists. It needs
 * no media-user-token. Artist lookups and artist radio are cached for six
 * hours, so a station's later calls mostly cost no requests.
 */
import type { Resource } from "./catalog";

/** What the recommender asks Apple for; the catalog in production. */
export interface RadioSource {
  findArtist(name: string, signal?: AbortSignal): Promise<Resource | null>;
  findSong(
    title: string,
    artist: string | null,
    signal?: AbortSignal,
  ): Promise<Resource | null>;
  artistRadio(
    artistId: string,
    signal?: AbortSignal,
  ): Promise<{ topSongs: Resource[]; similar: Resource[] }>;
}

export interface Seeds {
  artists: { name: string }[];
  tracks: { title: string; artist: string | null }[];
}

const CACHE_TTL_MS = 6 * 60 * 60_000;
const CACHE_LIMIT = 500;
/** Seeds looked at per call, so one call stays a handful of requests. */
const ARTIST_SEEDS = 4;
const TRACK_SEEDS = 2;
const SIMILAR_PER_SEED = 2;

/** Caches a source's answers by call; failures are not kept. */
export function cachedRadioSource(
  source: RadioSource,
  now: () => number = Date.now,
): RadioSource {
  const entries = new Map<string, { expires: number; value: unknown }>();
  const cached = async <T>(key: string, load: () => Promise<T>) => {
    const hit = entries.get(key);
    if (hit && hit.expires > now()) return hit.value as T;
    const value = await load();
    entries.delete(key);
    entries.set(key, { expires: now() + CACHE_TTL_MS, value });
    if (entries.size > CACHE_LIMIT) {
      entries.delete(entries.keys().next().value as string);
    }
    return value;
  };
  return {
    findArtist: (name, signal) =>
      cached(`artist\0${name.toLowerCase()}`, () =>
        source.findArtist(name, signal),
      ),
    findSong: (title, artist, signal) =>
      cached(`song\0${title.toLowerCase()}\0${artist?.toLowerCase()}`, () =>
        source.findSong(title, artist, signal),
      ),
    artistRadio: (artistId, signal) =>
      cached(`radio\0${artistId}`, () => source.artistRadio(artistId, signal)),
  };
}

function shuffled<T>(items: readonly T[], random: () => number): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

/**
 * Songs for Discovery Station: a few seeds at random, each giving its own
 * top songs and those of two similar artists, taken in turn, without the
 * catalog ids in `exclude`. A seed Apple cannot find is skipped.
 */
export async function recommendSongs(
  source: RadioSource,
  seeds: Seeds,
  options: {
    exclude: ReadonlySet<string>;
    limit: number;
    signal?: AbortSignal;
    random?: () => number;
  },
): Promise<Resource[]> {
  const random = options.random ?? Math.random;
  const artistIds = new Set<string>();
  const found = await Promise.all([
    ...shuffled(seeds.artists, random)
      .slice(0, ARTIST_SEEDS)
      .map((seed) =>
        source
          .findArtist(seed.name, options.signal)
          .then((artist) => artist?.id ?? null)
          .catch(() => null),
      ),
    ...shuffled(seeds.tracks, random)
      .slice(0, TRACK_SEEDS)
      .map((seed) =>
        source
          .findSong(seed.title, seed.artist, options.signal)
          .then((song) => song?.relationships?.artists?.data?.[0]?.id ?? null)
          .catch(() => null),
      ),
  ]);
  for (const id of found) if (id) artistIds.add(id);

  const radios = await Promise.all(
    [...artistIds].map((id) =>
      source.artistRadio(id, options.signal).catch(() => null),
    ),
  );
  // The seeds' own songs, then those of some of their similar artists.
  const similarIds = radios.flatMap((radio) =>
    shuffled(radio?.similar ?? [], random)
      .slice(0, SIMILAR_PER_SEED)
      .map((artist) => artist.id)
      .filter((id) => !artistIds.has(id)),
  );
  const similarRadios = await Promise.all(
    [...new Set(similarIds)].map((id) =>
      source.artistRadio(id, options.signal).catch(() => null),
    ),
  );
  const pools = [...radios, ...similarRadios]
    .map((radio) =>
      shuffled(
        (radio?.topSongs ?? []).filter(
          (song) => song.type === "songs" && !options.exclude.has(song.id),
        ),
        random,
      ),
    )
    .filter((pool) => pool.length > 0);

  const picked: Resource[] = [];
  const ids = new Set<string>();
  for (let round = 0; picked.length < options.limit; round++) {
    let took = false;
    for (const pool of pools) {
      const song = pool[round];
      if (!song) continue;
      took = true;
      if (ids.has(song.id)) continue;
      ids.add(song.id);
      picked.push(song);
      if (picked.length >= options.limit) break;
    }
    if (!took) break;
  }
  return picked;
}
