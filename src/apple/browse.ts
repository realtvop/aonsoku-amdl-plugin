/**
 * Explore's feeds and the provider pages (protocol `feed` and `lookup`)
 * from catalog answers. Pure: `main.ts` fetches, these shape.
 */
import {
  ARTIST_VIEWS,
  type Chart,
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

export const CHART_TYPES = ["songs", "albums", "playlists"] as const;
export type ChartType = (typeof CHART_TYPES)[number];

const CHART_LAYOUTS: Record<ChartType, Layout> = {
  songs: "chart",
  albums: "shelf",
  playlists: "shelf",
};

const CHART_TITLES: Record<ChartType, string> = {
  songs: "Top Songs",
  albums: "Top Albums",
  playlists: "Top Playlists",
};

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

/** `<type>:<offset>`, the cursor of a chart's See all pages. */
export function parseChartCursor(
  cursor: string | null,
): { type: ChartType; offset: number } | null {
  const [type, offset, ...extra] = (cursor ?? "").split(":");
  const at = Number(offset);
  if (
    extra.length > 0 ||
    !CHART_TYPES.includes(type as ChartType) ||
    !Number.isInteger(at) ||
    at < 0
  ) {
    return null;
  }
  return { type: type as ChartType, offset: at };
}

/** Explore's chart sections, each with its See all. */
export function chartSections(
  charts: Record<string, Chart | undefined>,
  storefront: string,
  seen?: Seen,
): Section[] {
  return CHART_TYPES.flatMap((type) => {
    const chart = charts[type];
    const items = itemsOf(chart?.data, storefront, seen);
    if (items.length === 0) return [];
    return [
      {
        id: type,
        title: chart?.name || CHART_TITLES[type],
        subtitle: null,
        layout: CHART_LAYOUTS[type],
        items,
        more: `${type}:0`,
      },
    ];
  });
}

/** One page of a chart's See all. */
export function chartPage(
  type: ChartType,
  offset: number,
  chart: Chart | undefined,
  storefront: string,
  seen?: Seen,
): FeedAnswer {
  const items = itemsOf(chart?.data, storefront, seen);
  return {
    sections: [
      {
        id: type,
        title: chart?.name || CHART_TITLES[type],
        subtitle: null,
        // A See all page is a long list; numbers keep the chart's order.
        layout: type === "songs" ? "chart" : "grid",
        items,
        more: null,
      },
    ],
    nextCursor:
      chart?.next && items.length > 0
        ? `${type}:${offset + (chart.data?.length ?? 0)}`
        : null,
  };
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
