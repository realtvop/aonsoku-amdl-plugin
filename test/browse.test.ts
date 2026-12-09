import { describe, expect, test } from "bun:test";
import {
  artistPage,
  chartPage,
  chartSections,
  listPage,
  parseChartCursor,
  recommendationSections,
  recommendedStations,
} from "../src/apple/browse";
import type { Resource } from "../src/apple/catalog";

const song = (id: string, extra: Record<string, unknown> = {}): Resource => ({
  id,
  type: "songs",
  attributes: {
    name: `Song ${id}`,
    artistName: "Artist",
    previews: [{ url: "https://p" }],
    ...extra,
  },
});
const album = (id: string, artistId?: string): Resource => ({
  id,
  type: "albums",
  attributes: { name: `Album ${id}`, artistName: "Artist", trackCount: 2 },
  ...(artistId
    ? {
        relationships: {
          artists: { data: [{ id: artistId, type: "artists" }] },
        },
      }
    : {}),
});

describe("charts", () => {
  test("cursors are type and offset", () => {
    expect(parseChartCursor("songs:50")).toEqual({ type: "songs", offset: 50 });
    expect(parseChartCursor("songs:-1")).toBeNull();
    expect(parseChartCursor("videos:0")).toBeNull();
    expect(parseChartCursor(null)).toBeNull();
  });

  test("Explore shows each chart with its See all; pages go on", () => {
    const sections = chartSections(
      {
        songs: { name: "Top Songs: US", data: [song("1"), song("2")] },
        albums: { data: [album("10")] },
        playlists: { data: [] },
      },
      "us",
    );
    expect(sections.map((s) => [s.id, s.title, s.layout, s.more])).toEqual([
      ["songs", "Top Songs: US", "chart", "songs:0"],
      ["albums", "Top Albums", "shelf", "albums:0"],
    ]);
    const page = chartPage(
      "songs",
      50,
      { data: [song("3"), song("4")], next: "/v1/…" },
      "us",
    );
    expect(page.nextCursor).toBe("songs:52");
    expect(page.sections[0]?.more).toBeNull();
    expect(chartPage("songs", 52, { data: [song("5")] }, "us").nextCursor).toBe(
      null,
    );
  });
});

const station = (id: string): Resource => ({
  id,
  type: "stations",
  attributes: { name: `Station ${id}` },
});
const recommendations: Resource[] = [
  {
    id: "r1",
    type: "personal-recommendation",
    attributes: { title: { stringForDisplay: "Made for You" } },
    relationships: {
      contents: { data: [album("10"), station("ra.1")] },
    },
  },
  {
    id: "r2",
    type: "personal-recommendation",
    attributes: { title: { stringForDisplay: "Stations for You" } },
    relationships: {
      contents: { data: [station("ra.1"), station("ra.2")] },
    },
  },
  { id: "r3", type: "personal-recommendation", attributes: {} },
];

test("For You keeps titled recommendations, without stations", () => {
  const sections = recommendationSections(recommendations, "jp", 12);
  expect(sections).toHaveLength(1);
  expect(sections[0]?.items.map((i) => i.externalId)).toEqual(["jp:album:10"]);
});

test("recommended stations are listed once each", () => {
  expect(
    recommendedStations(recommendations, "jp").map((i) => i.externalId),
  ).toEqual(["jp:station:ra.1", "jp:station:ra.2"]);
});

test("an album page lists its tracks, linked to the album's artist", () => {
  const page = listPage(
    {
      ...album("10", "99"),
      relationships: {
        artists: { data: [{ id: "99", type: "artists" }] },
        tracks: {
          data: [song("1", { trackNumber: 1 }), song("2", { trackNumber: 2 })],
        },
      },
    },
    "us",
  );
  expect(page?.item).toMatchObject({
    type: "album",
    artistId: "us:artist:99",
    trackCount: 2,
  });
  expect(
    page?.sections[0]?.items.map((t) => [t.trackNumber, t.artistId]),
  ).toEqual([
    [1, "us:artist:99"],
    [2, "us:artist:99"],
  ]);
});

test("an artist page links its own releases back, not others'", () => {
  const page = artistPage(
    {
      id: "99",
      type: "artists",
      attributes: { name: "Artist" },
      views: {
        "top-songs": { attributes: { title: "Top Songs" }, data: [song("1")] },
        "appears-on-albums": {
          attributes: { title: "Appears On" },
          data: [album("20")],
        },
        "similar-artists": {
          attributes: { title: "Similar Artists" },
          data: [{ id: "77", type: "artists", attributes: { name: "Other" } }],
        },
      },
    },
    "us",
  );
  expect(page?.item).toMatchObject({ type: "artist", artist: null });
  expect(
    page?.sections.map((s) => [s.id, s.layout, s.items[0]?.artistId]),
  ).toEqual([
    ["top-songs", "list", "us:artist:99"],
    ["appears-on-albums", "shelf", null],
    ["similar-artists", "shelf", null],
  ]);
  expect(page?.sections[2]?.items[0]?.type).toBe("artist");
});
