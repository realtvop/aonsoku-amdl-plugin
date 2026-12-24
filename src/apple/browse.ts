/**
 * Explore's feeds and the provider pages (protocol `feed` and `lookup`)
 * from catalog answers. Pure: `main.ts` fetches, these shape.
 */
import {
  ARTIST_VIEWS,
  type Resource,
  type SearchItem,
  toSearchItem,
} from "./catalog";

export type Layout = "shelf" | "grid" | "list" | "chart";

export interface Section {
  id: string;
  title: string;
  subtitle: string | null;
  layout: Layout;
  items: SearchItem[];
  /** The cursor of its See all page. */
  more: string | null;
}

export interface FeedAnswer {
  sections: Section[];
  nextCursor: string | null;
}

export interface PageAnswer {
  item: SearchItem;
  sections: Section[];
}

/** Called for every resource a feed or page lists, to cache it. */
export type Seen = (item: SearchItem, resource: Resource) => void;

export function itemsOf(
  resources: readonly Resource[] | undefined,
  storefront: string,
  seen?: Seen,
): SearchItem[] {
  return (resources ?? []).flatMap((resource) => {
    const item = toSearchItem(resource, storefront);
    if (!item) return [];
    seen?.(item, resource);
    return [item];
  });
}

/** The sections with their items changed, all of them in one call. */
export async function mapSectionItems<T extends { items: SearchItem[] }>(
  sections: T[],
  change: (items: SearchItem[]) => Promise<SearchItem[]>,
): Promise<T[]> {
  const items = await change(sections.flatMap((section) => section.items));
  let start = 0;
  return sections.map((section) => {
    const end = start + section.items.length;
    const own = items.slice(start, end);
    start = end;
    return { ...section, items: own };
  });
}

/**
 * For You: one shelf per recommendation, stations left out: they play from
 * the Stations shelf (`recommendedStations`).
 */
export function recommendationSections(
  recommendations: readonly Resource[],
  storefront: string,
  limit: number,
  seen?: Seen,
): Section[] {
  return recommendations.flatMap((recommendation, index) => {
    const title = recommendation.attributes?.title?.stringForDisplay;
    const items = itemsOf(
      recommendation.relationships?.contents?.data,
      storefront,
      seen,
    )
      .filter((item) => item.type !== "station")
      .slice(0, limit);
    if (!title || items.length === 0) return [];
    return [
      {
        id: recommendation.id || `for-you-${index}`,
        title,
        subtitle: null,
        layout: "shelf" as const,
        items,
        more: null,
      },
    ];
  });
}

/** The stations Apple recommends, such as Discovery Station, once each. */
export function recommendedStations(
  recommendations: readonly Resource[],
  storefront: string,
): SearchItem[] {
  const stations = recommendations.flatMap((recommendation) =>
    itemsOf(recommendation.relationships?.contents?.data, storefront).filter(
      (item) => item.type === "station",
    ),
  );
  return stations.filter(
    (item, index) =>
      stations.findIndex((other) => other.externalId === item.externalId) ===
      index,
  );
}

/** An album's or playlist's page: the item, then its tracks. */
export function listPage(
  resource: Resource,
  storefront: string,
  seen?: Seen,
): PageAnswer | null {
  const item = toSearchItem(resource, storefront);
  if (!item) return null;
  seen?.(item, resource);
  const tracks = itemsOf(
    resource.relationships?.tracks?.data,
    storefront,
    seen,
  );
  const album = item.type === "album";
  return {
    item: {
      ...item,
      // The server tells by the count that no song is missing.
      trackCount:
        item.trackCount ??
        (resource.relationships?.tracks?.next ? null : tracks.length),
    },
    sections: [
      {
        id: "tracks",
        title: "Tracks",
        subtitle: null,
        layout: "list",
        // An album's tracks all link the album's artist.
        items: tracks.map((track) =>
          album
            ? { ...track, artistId: track.artistId ?? item.artistId }
            : track,
        ),
        more: null,
      },
    ],
  };
}

/** Views of the artist's own releases, which link back to it. */
const OWN_VIEWS = new Set([
  "top-songs",
  "latest-release",
  "full-albums",
  "singles",
  "live-albums",
]);

const VIEW_LAYOUTS: Record<string, Layout> = {
  "top-songs": "list",
  "full-albums": "grid",
};

/** An artist's page: its views in a fixed order. */
export function artistPage(
  resource: Resource,
  storefront: string,
  seen?: Seen,
): PageAnswer | null {
  const item = toSearchItem(resource, storefront);
  if (!item) return null;
  seen?.(item, resource);
  const sections = ARTIST_VIEWS.flatMap((name) => {
    const view = resource.views?.[name];
    const items = itemsOf(view?.data, storefront, seen).map((entry) =>
      OWN_VIEWS.has(name)
        ? { ...entry, artistId: entry.artistId ?? item.externalId }
        : entry,
    );
    if (items.length === 0) return [];
    return [
      {
        id: name,
        title: view?.attributes?.title || name,
        subtitle: null,
        layout: VIEW_LAYOUTS[name] ?? "shelf",
        items,
        more: null,
      },
    ];
  });
  return { item, sections };
}
