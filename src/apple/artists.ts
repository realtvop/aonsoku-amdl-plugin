/**
 * Artist links for what the listener's own endpoints list (For You and
 * stations), which name an item's artist without its id.
 */
import type { SearchItem } from "./catalog";
import { formatExternalId, parseExternalId } from "./links";

/** Reads the first artist's id of songs or albums by their catalog ids. */
export type ReadArtistIds = (
  storefront: string,
  kind: "song" | "album",
  ids: string[],
  signal: AbortSignal,
) => Promise<Map<string, string>>;

/** Links are an extra: a slow answer must not hold up a feed. */
const TIMEOUT_MS = 5_000;

/** The items with their `artistId`; one whose lookup fails goes without. */
export async function linkArtists(
  items: SearchItem[],
  read: ReadArtistIds,
  signal: AbortSignal,
  timeoutMs = TIMEOUT_MS,
): Promise<SearchItem[]> {
  const groups = new Map<
    string,
    { storefront: string; kind: "song" | "album"; ids: Set<string> }
  >();
  for (const item of items) {
    const id = parseExternalId(item.externalId);
    if (item.artistId || (id?.kind !== "song" && id?.kind !== "album")) {
      continue;
    }
    const key = `${id.storefront}:${id.kind}`;
    const group = groups.get(key) ?? {
      storefront: id.storefront,
      kind: id.kind,
      ids: new Set<string>(),
    };
    group.ids.add(id.id);
    groups.set(key, group);
  }
  /** By the item's external id. */
  const links = new Map<string, string>();
  await Promise.all(
    [...groups.values()].map(async ({ storefront, kind, ids }) => {
      try {
        const found = await read(
          storefront,
          kind,
          [...ids],
          AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]),
        );
        for (const [id, artist] of found) {
          links.set(
            formatExternalId({ storefront, kind, id }),
            formatExternalId({ storefront, kind: "artist", id: artist }),
          );
        }
      } catch (error) {
        if (signal.aborted) return;
        console.error(`Artist links: ${(error as Error).message}`);
      }
    }),
  );
  return items.map((item) => ({
    ...item,
    artistId: item.artistId ?? links.get(item.externalId) ?? null,
  }));
}
