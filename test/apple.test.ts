import { describe, expect, test } from "bun:test";
import { artworkUrl, qualityLabel, toSearchItem } from "../src/apple/catalog";
import {
  extractToken,
  indexScripts,
  jwtExpiry,
  usableUntil,
} from "../src/apple/token";

function jwt(header: object, claims: object) {
  const part = (value: object) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  return `${part(header)}.${part(claims)}.c2lnbmF0dXJl`;
}

describe("web player token", () => {
  test("finds both index bundle spellings, each once", () => {
    const html =
      '<script src="/assets/index~a1b2c3.js"></script><link href="/assets/index-ffee.js"><script src="/assets/index~a1b2c3.js">';
    expect(indexScripts(html)).toEqual([
      "/assets/index~a1b2c3.js",
      "/assets/index-ffee.js",
    ]);
  });

  test("prefers the WebPlayKid token over other JWTs", () => {
    const other = jwt({ alg: "ES256", kid: "Other" }, { exp: 2_000_000_000 });
    const web = jwt(
      { alg: "ES256", typ: "JWT", kid: "WebPlayKid" },
      { exp: 2_000_000_000 },
    );
    expect(extractToken(`const a="${other}";const b="${web}";`)).toBe(web);
    expect(extractToken(`x="${other}"`)).toBe(other);
    expect(extractToken("no token here")).toBeNull();
  });

  test("keeps a token half its life, ending an hour before it expires", () => {
    const now = 1_000_000_000_000;
    const exp = now / 1000 + 10 * 3600;
    const token = jwt({ kid: "WebPlayKid" }, { exp });
    expect(jwtExpiry(token)).toBe(exp * 1000);
    expect(usableUntil(token, now)).toBe(now + 5 * 3600 * 1000);
    const short = jwt({ kid: "WebPlayKid" }, { exp: now / 1000 + 3600 });
    expect(usableUntil(short, now)).toBe(now + 60_000);
    expect(usableUntil("not.a.jwt", now)).toBe(now + 3 * 3600 * 1000);
  });
});

describe("catalog mapping", () => {
  test("quality labels, best first", () => {
    expect(
      qualityLabel([
        "lossless",
        "hi-res-lossless",
        "atmos",
        "spatial",
        "lossy-stereo",
      ]),
    ).toBe("Hi-Res Lossless · Dolby Atmos");
    expect(qualityLabel(["lossless", "lossy-stereo"])).toBe("Lossless");
    expect(qualityLabel(["lossy-stereo"])).toBe("AAC");
    expect(qualityLabel([])).toBeNull();
    expect(qualityLabel(undefined)).toBeNull();
  });

  test("artwork templates fill at most their own size", () => {
    expect(
      artworkUrl({
        url: "https://is1.mzstatic.com/a/{w}x{h}bb.{f}",
        width: 3000,
        height: 3000,
      }),
    ).toBe("https://is1.mzstatic.com/a/1200x1200bb.jpg");
    expect(
      artworkUrl({ url: "https://x/{w}x{h}{c}.{f}", width: 600, height: 600 }),
    ).toBe("https://x/600x600bb.jpg");
    expect(artworkUrl(undefined)).toBeNull();
  });

  test("songs, albums and playlists become search items", () => {
    const song = toSearchItem(
      {
        id: "617154366",
        type: "songs",
        attributes: {
          name: "Instant Crush",
          artistName: "Daft Punk",
          albumName: "Random Access Memories",
          durationInMillis: 337_560,
          url: "https://music.apple.com/us/album/x/617154241?i=617154366",
          artwork: {
            url: "https://a/{w}x{h}bb.jpg",
            width: 1400,
            height: 1400,
          },
          isrc: "USQX91300108",
          audioTraits: ["hi-res-lossless", "lossless", "lossy-stereo"],
          previews: [{ url: "https://audio-ssl.itunes.apple.com/p.m4a" }],
        },
      },
      "us",
    );
    expect(song).toEqual({
      externalId: "us:song:617154366",
      type: "track",
      title: "Instant Crush",
      artist: "Daft Punk",
      album: "Random Access Memories",
      durationSec: 338,
      artworkUrl: "https://a/1200x1200bb.jpg",
      sourceUrl: "https://music.apple.com/us/album/x/617154241?i=617154366",
      qualityHint: "Hi-Res Lossless",
      supportsInstantPreview: true,
      artistId: null,
      albumId: "us:album:617154241",
      releaseDate: null,
      trackCount: null,
      trackNumber: null,
      description: null,
      isrc: "USQX91300108",
    });
    const playlist = toSearchItem(
      {
        id: "pl.abc",
        type: "playlists",
        attributes: { name: "Hits", curatorName: "Apple Music" },
      },
      "jp",
    );
    expect(playlist).toMatchObject({
      externalId: "jp:playlist:pl.abc",
      type: "playlist",
      artist: "Apple Music",
      album: null,
      supportsInstantPreview: false,
    });
    expect(
      toSearchItem(
        { id: "1", type: "artists", attributes: { name: "X" } },
        "us",
      ),
    ).toMatchObject({
      externalId: "us:artist:1",
      type: "artist",
      artist: null,
    });
    // Stations are items that neither preview nor name an artist.
    expect(
      toSearchItem(
        { id: "ra.1", type: "stations", attributes: { name: "X" } },
        "us",
      ),
    ).toMatchObject({
      externalId: "us:station:ra.1",
      type: "station",
      artist: null,
      supportsInstantPreview: false,
    });
    expect(
      toSearchItem(
        { id: "1", type: "music-videos", attributes: { name: "X" } },
        "us",
      ),
    ).toBeNull();
    expect(toSearchItem({ id: "1", type: "songs" }, "us")).toBeNull();
  });
});
