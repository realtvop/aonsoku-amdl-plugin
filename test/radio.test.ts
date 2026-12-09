import { describe, expect, test } from "bun:test";
import type { Resource } from "../src/apple/catalog";
import {
  cachedRadioSource,
  type RadioSource,
  recommendSongs,
} from "../src/apple/radio";

const song = (id: string): Resource => ({
  id,
  type: "songs",
  attributes: { name: `Song ${id}` },
});
const artist = (id: string): Resource => ({ id, type: "artists" });

/** Ann (1) is similar to Bob (2); Cat (3) is found through her song. */
function fakeSource(calls: string[] = []): RadioSource {
  const radios: Record<string, { topSongs: Resource[]; similar: Resource[] }> =
    {
      "1": { topSongs: [song("a1"), song("a2")], similar: [artist("2")] },
      "2": { topSongs: [song("b1"), song("a1")], similar: [] },
      "3": { topSongs: [song("c1")], similar: [] },
    };
  return {
    findArtist: async (name) => {
      calls.push(`artist:${name}`);
      return name === "Ann" ? artist("1") : null;
    },
    findSong: async (title) => {
      calls.push(`song:${title}`);
      return title === "Cat's song"
        ? {
            ...song("c0"),
            relationships: { artists: { data: [artist("3")] } },
          }
        : null;
    },
    artistRadio: async (id) => {
      calls.push(`radio:${id}`);
      const radio = radios[id];
      if (!radio) throw new Error("no such artist");
      return radio;
    },
  };
}

// No shuffling: Math.random() < 1, so 0.999… keeps every order as it is.
const keep = () => 0.999;

describe("Discovery Station on Apple Music", () => {
  test("takes the seeds' and similar artists' top songs in turn", async () => {
    const songs = await recommendSongs(
      fakeSource(),
      {
        artists: [{ name: "Ann" }, { name: "Nobody" }],
        tracks: [{ title: "Cat's song", artist: "Cat" }],
      },
      { exclude: new Set(["a2"]), limit: 10, random: keep },
    );
    // Ann, Cat, then Bob (similar to Ann); a1 once; a2 excluded.
    expect(songs.map((s) => s.id)).toEqual(["a1", "c1", "b1"]);
  });

  test("stops at the limit", async () => {
    const songs = await recommendSongs(
      fakeSource(),
      { artists: [{ name: "Ann" }], tracks: [] },
      { exclude: new Set(), limit: 2, random: keep },
    );
    expect(songs.map((s) => s.id)).toEqual(["a1", "b1"]);
  });

  test("caches lookups and radio for six hours", async () => {
    const calls: string[] = [];
    let now = 0;
    const source = cachedRadioSource(fakeSource(calls), () => now);
    const seeds = { artists: [{ name: "Ann" }], tracks: [] };
    const options = { exclude: new Set<string>(), limit: 5, random: keep };
    await recommendSongs(source, seeds, options);
    await recommendSongs(source, seeds, options);
    expect(calls).toEqual(["artist:Ann", "radio:1", "radio:2"]);
    now = 7 * 60 * 60_000;
    await recommendSongs(source, seeds, options);
    expect(calls).toHaveLength(6);
  });
});
