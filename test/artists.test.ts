import { expect, test } from "bun:test";
import { linkArtists } from "../src/apple/artists";
import { type SearchItem, toSearchItem } from "../src/apple/catalog";

const item = (id: string, type = "songs") =>
  toSearchItem({ id, type, attributes: { name: id } }, "jp") as SearchItem;
const signal = new AbortController().signal;

test("items without an artist link get one, others stay", async () => {
  const asked: string[] = [];
  const items = await linkArtists(
    [
      item("1"),
      { ...item("2"), artistId: "jp:artist:8" },
      item("3"),
      item("4", "albums"),
      item("pl.a", "playlists"),
    ],
    async (storefront, kind, ids) => {
      asked.push(`${storefront} ${kind} ${ids}`);
      return new Map(kind === "song" ? [["1", "9"]] : [["4", "7"]]);
    },
    signal,
  );
  expect(asked).toEqual(["jp song 1,3", "jp album 4"]);
  expect(items.map((entry) => entry.artistId)).toEqual([
    "jp:artist:9",
    "jp:artist:8",
    null,
    "jp:artist:7",
    null,
  ]);
});

test("a failed lookup leaves the items as they are", async () => {
  const items = [item("1")];
  const read = () => Promise.reject(new Error("throttled"));
  expect(await linkArtists(items, read, signal)).toEqual(items);
});
