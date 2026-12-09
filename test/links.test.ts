import { describe, expect, test } from "bun:test";
import {
  albumSongUrl,
  formatExternalId,
  normalizeStorefront,
  parseAppleMusicUrl,
  parseExternalId,
} from "../src/apple/links";

describe("parseAppleMusicUrl", () => {
  test("album, with and without a song", () => {
    expect(
      parseAppleMusicUrl(
        "https://music.apple.com/us/album/random-access-memories/617154241",
      ),
    ).toMatchObject({
      storefront: "us",
      kind: "album",
      id: "617154241",
      songId: null,
    });
    expect(
      parseAppleMusicUrl(
        "https://music.apple.com/JP/album/x/617154241?i=617154366&l=en",
      ),
    ).toMatchObject({
      storefront: "jp",
      kind: "album",
      id: "617154241",
      songId: "617154366",
    });
    expect(
      parseAppleMusicUrl("https://music.apple.com/us/album/617154241"),
    ).toMatchObject({
      kind: "album",
      id: "617154241",
    });
  });

  test("song, playlist, artist, station, video, library playlist", () => {
    expect(
      parseAppleMusicUrl(
        "https://music.apple.com/us/song/instant-crush/617154366",
      ),
    ).toMatchObject({
      kind: "song",
      id: "617154366",
      songId: "617154366",
    });
    expect(
      parseAppleMusicUrl(
        "https://music.apple.com/us/playlist/todays-hits/pl.f4d106fed2bd41149aaacabb233eb5eb",
      ),
    ).toMatchObject({
      kind: "playlist",
      id: "pl.f4d106fed2bd41149aaacabb233eb5eb",
    });
    expect(
      parseAppleMusicUrl("https://music.apple.com/us/artist/daft-punk/5468295"),
    ).toMatchObject({
      kind: "artist",
      id: "5468295",
    });
    expect(
      parseAppleMusicUrl("https://music.apple.com/us/station/x/ra.978194965"),
    ).toMatchObject({
      kind: "station",
      id: "ra.978194965",
    });
    expect(
      parseAppleMusicUrl("https://music.apple.com/us/music-video/x/1234"),
    ).toMatchObject({
      kind: "music-video",
    });
    expect(
      parseAppleMusicUrl(
        "https://music.apple.com/us/library/playlist/p.abcDEF123",
      ),
    ).toMatchObject({
      kind: "library-playlist",
      id: "p.abcDEF123",
    });
  });

  test("other hosts and shapes are not links", () => {
    expect(parseAppleMusicUrl("https://example.com/us/album/x/1")).toBeNull();
    expect(
      parseAppleMusicUrl("https://music.apple.com.evil.com/us/album/x/1"),
    ).toBeNull();
    expect(parseAppleMusicUrl("https://music.apple.com/album/x/1")).toBeNull();
    expect(
      parseAppleMusicUrl("https://music.apple.com/us/album/x/abc"),
    ).toBeNull();
    expect(parseAppleMusicUrl("ftp://music.apple.com/us/album/x/1")).toBeNull();
    expect(parseAppleMusicUrl("daft punk")).toBeNull();
    expect(
      parseAppleMusicUrl("https://beta.music.apple.com/us/album/x/1"),
    ).toMatchObject({
      kind: "album",
    });
  });
});

describe("external ids", () => {
  test("round trip", () => {
    const id = { storefront: "us", kind: "song", id: "617154366" } as const;
    expect(parseExternalId(formatExternalId(id))).toEqual(id);
    expect(parseExternalId("jp:playlist:pl.abc-DEF")).toEqual({
      storefront: "jp",
      kind: "playlist",
      id: "pl.abc-DEF",
    });
  });

  test("stations keep their ra. ids", () => {
    expect(parseExternalId("us:station:ra.u-abc")).toEqual({
      storefront: "us",
      kind: "station",
      id: "ra.u-abc",
    });
  });

  test("anything else is refused", () => {
    for (const bad of [
      "",
      "us:song",
      "us:station:123",
      "us:video:1",
      "us:artist:pl.x",
      "usa:song:1",
      "us:song:x",
      "us:playlist:123",
      "us:song:1:2",
      42,
    ]) {
      expect(parseExternalId(bad)).toBeNull();
    }
  });
});

test("normalizeStorefront", () => {
  expect(normalizeStorefront(" JP ")).toBe("jp");
  expect(normalizeStorefront("usa")).toBe("us");
  expect(normalizeStorefront(undefined, "cn")).toBe("cn");
});

test("albumSongUrl is the album-track link AMDL reads as one song", () => {
  expect(albumSongUrl("us", "617154241", "617154366")).toBe(
    "https://music.apple.com/us/album/617154241?i=617154366",
  );
});
