/**
 * Names for what is browsed and played from the catalog of a chosen
 * storefront, in its own language, as `tags.ts` does for downloads. Only
 * the names change: an item keeps its external id and link, so it still
 * plays and downloads from the storefront that listed it.
 */
import type { SearchItem } from "./catalog";
import { type CatalogKind, parseAppleMusicUrl, parseExternalId } from "./links";

/** The kinds whose names are read; playlists and stations keep theirs. */
export type NamedKind = Extract<CatalogKind, "song" | "album" | "artist">;

export interface Names {
  title: string;
  artist: string | null;
  album: string | null;
}

/** Reads names by catalog id; ids the storefront lacks are left out. */
export type ReadNames = (
  storefront: string,
  kind: NamedKind,
  ids: string[],
  signal: AbortSignal,
) => Promise<Map<string, Names>>;

const NAMED_KINDS: readonly NamedKind[] = ["song", "album", "artist"];
const CACHE_LIMIT = 10_000;
/** Names are an extra: a slow answer must not hold up a search. */
const TIMEOUT_MS = 5_000;

export class LocalNames {
  /** By `storefront:kind:id`; null for what the storefront lacks. */
  readonly #cache = new Map<string, Names | null>();

  constructor(
    private readonly read: ReadNames,
    private readonly timeoutMs = TIMEOUT_MS,
  ) {}

  /**
   * The items with the storefront's names. One it lacks keeps its own, and
   * so do all of a kind whose lookup fails.
   */
  async apply(
    storefront: string | null,
    items: SearchItem[],
    signal: AbortSignal,
  ): Promise<SearchItem[]> {
    if (!storefront) return items;
    const targets = items.map((item) => {
      const id = parseExternalId(item.externalId);
      const kind = NAMED_KINDS.find((named) => named === id?.kind);
      // The link names the storefront that answered; the id of a personal
      // item only guesses it when the account's region is unknown.
      const from =
        parseAppleMusicUrl(item.sourceUrl ?? "")?.storefront ?? id?.storefront;
      return id && kind && from !== storefront
        ? { kind, id: id.id, key: `${storefront}:${kind}:${id.id}` }
        : null;
    });
    // Kept apart from the cache, which may drop an entry meanwhile.
    const names = new Map<string, Names | null>();
    await Promise.all(
      NAMED_KINDS.map(async (kind) => {
        const missing = new Set<string>();
        for (const target of targets) {
          if (target?.kind !== kind) continue;
          const cached = this.#cache.get(target.key);
          if (cached === undefined) missing.add(target.id);
          else names.set(target.key, cached);
        }
        if (missing.size === 0) return;
        try {
          const found = await this.read(
            storefront,
            kind,
            [...missing],
            AbortSignal.any([signal, AbortSignal.timeout(this.timeoutMs)]),
          );
          for (const id of missing) {
            const key = `${storefront}:${kind}:${id}`;
            const value = found.get(id) ?? null;
            names.set(key, value);
            this.#remember(key, value);
          }
        } catch (error) {
          if (signal.aborted) return;
          console.error(
            `Names from the ${storefront} storefront: ${(error as Error).message}`,
          );
        }
      }),
    );
    return items.map((item, index) => {
      const target = targets[index];
      const found = target && names.get(target.key);
      if (!found) return item;
      return {
        ...item,
        title: found.title,
        artist: found.artist ?? item.artist,
        album: found.album ?? item.album,
      };
    });
  }

  /** `apply` for sections, all of their items in one lookup. */
  async applySections<T extends { items: SearchItem[] }>(
    storefront: string | null,
    sections: T[],
    signal: AbortSignal,
  ): Promise<T[]> {
    const items = await this.apply(
      storefront,
      sections.flatMap((section) => section.items),
      signal,
    );
    let start = 0;
    return sections.map((section) => {
      const end = start + section.items.length;
      const own = items.slice(start, end);
      start = end;
      return { ...section, items: own };
    });
  }

  #remember(key: string, value: Names | null) {
    this.#cache.set(key, value);
    if (this.#cache.size > CACHE_LIMIT) {
      this.#cache.delete(this.#cache.keys().next().value as string);
    }
  }
}
