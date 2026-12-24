import { expect, test } from "bun:test";
import { type SearchItem, toSearchItem } from "../src/apple/catalog";
import { LocalNames, type NamedKind, type Names } from "../src/apple/names";

const item = (type: string, id: string, storefront = "tw") =>
  toSearchItem(
    {
      id,
      type,
      attributes: {
        name: "Uchiagehanabi",
        artistName: "Hikaru Utada",
        albumName: "Album",
        url: `https://music.apple.com/${storefront}/x/${id}`,
      },
    },
    storefront,
  ) as SearchItem;

const names: Names = { title: "打上花火", artist: "宇多田ヒカル", album: "盤" };
const { signal } = new AbortController();

test("names change, the id and link stay; what is missing keeps its own", async () => {
  const asked: [string, NamedKind, string[]][] = [];
  const local = new LocalNames(async (storefront, kind, ids) => {
    asked.push([storefront, kind, ids]);
    return new Map(kind === "song" ? [["1", names]] : []);
  });
  const items = [
    item("songs", "1"),
    item("songs", "2"),
    item("songs", "1"),
    item("albums", "3"),
    item("playlists", "pl.4"),
    item("songs", "5", "jp"),
  ];
  const expected = [
    { ...items[0], ...names },
    items[1],
    { ...items[2], ...names },
    ...items.slice(3),
  ];
  expect(await local.apply("jp", items, signal)).toEqual(expected);
  // Known and missing ids are both kept: nothing is asked twice.
  expect(await local.apply("jp", items, signal)).toEqual(expected);
  expect(asked).toEqual([
    ["jp", "song", ["1", "2"]],
    ["jp", "album", ["3"]],
  ]);
});

test("a personal item is judged by its link, not its guessed id", async () => {
  const local = new LocalNames(async () => new Map([["1", names]]));
  const guessed = {
    ...item("songs", "1", "jp"),
    sourceUrl: "https://music.apple.com/tw/album/x/9?i=1",
  };
  expect(await local.apply("jp", [guessed], signal)).toEqual([
    { ...guessed, ...names },
  ]);
});

test("without a region nothing is asked", async () => {
  const local = new LocalNames(async () => {
    throw new Error("asked");
  });
  const items = [item("songs", "1")];
  expect(await local.apply(null, items, signal)).toBe(items);
});

test("a slow or failed lookup keeps the names and is tried again", async () => {
  let calls = 0;
  const local = new LocalNames((_storefront, _kind, _ids, stop) => {
    if (++calls > 1) return Promise.resolve(new Map([["1", names]]));
    return new Promise((_resolve, reject) => {
      stop.addEventListener("abort", () => reject(stop.reason));
    });
  }, 10);
  const items = [item("songs", "1")];
  expect(await local.apply("jp", items, signal)).toEqual(items);
  expect((await local.apply("jp", items, signal))[0]?.title).toBe("打上花火");
});

test("sections get their own items back", async () => {
  const local = new LocalNames(async () => new Map([["2", names]]));
  const sections = [
    { id: "a", items: [item("songs", "1")] },
    { id: "b", items: [] },
    { id: "c", items: [item("songs", "2"), item("songs", "3")] },
  ];
  const localized = await local.applySections("jp", sections, signal);
  expect(localized.map(({ id, items }) => [id, items.length])).toEqual([
    ["a", 1],
    ["b", 0],
    ["c", 2],
  ]);
  expect(localized[2]?.items[0]?.title).toBe("打上花火");
});
