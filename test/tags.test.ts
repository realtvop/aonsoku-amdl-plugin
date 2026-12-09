import { describe, expect, test } from "bun:test";
import { songIdOf, songTags } from "../src/apple/tags";

describe("localized tags", () => {
  test("a catalog song becomes tags, the album artist from its album", () => {
    expect(
      songTags({
        id: "1",
        type: "songs",
        attributes: {
          name: "夜に駆ける",
          artistName: "YOASOBI",
          albumName: "THE BOOK",
          genreNames: ["J-Pop", "ミュージック"],
          trackNumber: 2,
          discNumber: 1,
          releaseDate: "2019-12-15",
        },
        relationships: {
          albums: {
            data: [
              {
                id: "9",
                type: "albums",
                attributes: {
                  artistName: "YOASOBI",
                  releaseDate: "2021-01-06",
                },
              },
            ],
          },
        },
      }),
    ).toEqual({
      title: "夜に駆ける",
      artist: "YOASOBI",
      album: "THE BOOK",
      albumArtist: "YOASOBI",
      genre: "J-Pop",
      trackNumber: 2,
      discNumber: 1,
      year: 2021,
    });
  });

  test("several artists are joined with the separator, as AMDL does", () => {
    const song = {
      id: "1",
      type: "songs",
      attributes: { name: "Song", artistName: "甲 & 乙" },
      relationships: {
        artists: {
          data: [
            { id: "a", type: "artists", attributes: { name: "甲" } },
            { id: "b", type: "artists", attributes: { name: "乙" } },
          ],
        },
      },
    };
    expect(songTags(song, "; ")).toMatchObject({
      artist: "甲; 乙",
      albumArtist: "甲; 乙",
    });
    expect(songTags(song).artist).toBe("甲 & 乙");
  });

  test("missing fields stay out, so AMDL's tags keep them", () => {
    expect(
      songTags({ id: "1", type: "songs", attributes: { name: "Song" } }),
    ).toEqual({ title: "Song" });
  });

  test("song ids come from a download's external id", () => {
    expect(songIdOf("jp:song:1477880265")).toBe("1477880265");
    expect(songIdOf("jp:album:1")).toBeNull();
    expect(songIdOf(undefined)).toBeNull();
  });
});
