import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { WebToken } from "../src/apple/token";
import {
  contentKey,
  decodeKid,
  type HelperClient,
  licenseOf,
  PlaybackFailure,
  parseAacPlaylist,
  parseAttributes,
  playlistUrl,
  WEB_LICENSE_URL,
  WEB_PLAYBACK_URL,
  WebPlayback,
} from "../src/web/playback";
import { AccountTokens, engineTokens, wrapperTokens } from "../src/web/tokens";

// A 16-byte KID behind a Widevine PSSH-style prefix, as Apple's URIs carry.
const KID = Buffer.concat([
  Buffer.from("prefix-bytes"),
  Buffer.from("00112233445566778899aabbccddeeff", "hex"),
]).toString("base64");

const PLAYLIST = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:10
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://itunes.apple.com/P000000000/s1/e1",KEYFORMAT="com.apple.streamingkeydelivery",KEYFORMATVERSIONS="1"
#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,${KID}",KEYFORMAT="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed",KEYFORMATVERSIONS="1"
#EXT-X-MAP:URI="P123_A456.m4a",BYTERANGE="1200@0"
#EXTINF:10.0,
#EXT-X-BYTERANGE:160000@1200
P123_A456.m4a
#EXTINF:5.5,
#EXT-X-BYTERANGE:88000@161200
P123_A456.m4a
#EXT-X-ENDLIST
`;

describe("web playback parsing", () => {
  test("HLS attributes keep commas inside quotes", () => {
    expect(
      parseAttributes(
        'METHOD=SAMPLE-AES,URI="data:text/plain;base64,QUJD",KEYFORMATVERSIONS="1,2"',
      ),
    ).toEqual({
      METHOD: "SAMPLE-AES",
      URI: "data:text/plain;base64,QUJD",
      KEYFORMATVERSIONS: "1,2",
    });
  });

  test("the playlist gives the media file, the Widevine key and the length", () => {
    expect(
      parseAacPlaylist(
        PLAYLIST,
        "https://aod.itunes.apple.com/itunes-assets/x/P.m3u8",
      ),
    ).toEqual({
      mediaUri: "https://aod.itunes.apple.com/itunes-assets/x/P123_A456.m4a",
      keyUri: `data:text/plain;base64,${KID}`,
      kid: KID,
      seconds: 15.5,
    });
  });

  test("an untagged data: key counts only without a Widevine one", () => {
    const untagged = `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,${KID}"\n#EXT-X-MAP:URI="a.m4a"\n`;
    expect(parseAacPlaylist(untagged, "https://x.apple.com/").kid).toBe(KID);
    expect(() =>
      parseAacPlaylist('#EXT-X-MAP:URI="a.m4a"\n', "https://x.apple.com/"),
    ).toThrow("no Widevine key");
    expect(() =>
      parseAacPlaylist(
        `#EXT-X-KEY:METHOD=SAMPLE-AES,URI="data:text/plain;base64,${KID}"\n`,
        "https://x.apple.com/",
      ),
    ).toThrow("no media file");
  });

  test("webPlayback answers", () => {
    expect(
      playlistUrl({
        songList: [{ "hls-playlist-url": "https://aod.apple.com/p.m3u8" }],
      }),
    ).toBe("https://aod.apple.com/p.m3u8");
    expect(
      playlistUrl({
        songList: [
          {
            assets: [
              { flavor: "30:cbcp256", URL: "https://x/fp.m3u8" },
              { flavor: "28:ctrp256", URL: "https://x/wv.m3u8" },
            ],
          },
        ],
      }),
    ).toBe("https://x/wv.m3u8");
    expect(() => playlistUrl({ songList: [] })).toThrow("no web stream");
    try {
      playlistUrl({
        failureType: "3076",
        customerMessage: "Not in your country",
      });
      throw new Error("no failure");
    } catch (error) {
      expect(error).toBeInstanceOf(PlaybackFailure);
      expect((error as PlaybackFailure).unavailableInRegion).toBe(true);
      expect((error as PlaybackFailure).message).toBe("Not in your country");
    }
    expect(() => licenseOf({ failureType: 2002 })).toThrow(PlaybackFailure);
    expect(licenseOf({ status: 0, license: "TElD" })).toBe("TElD");
    expect(() => licenseOf({ status: -1 })).toThrow("no license");
  });

  test("the content key is the one for the playlist's key id", () => {
    const keys = [
      {
        kid: "ffffffffffffffffffffffffffffffff",
        key: "11".repeat(16),
        type: 1,
      },
      {
        kid: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        key: "22".repeat(16),
        type: 2,
      },
      {
        kid: "00112233445566778899aabbccddeeff",
        key: "33".repeat(16),
        type: 2,
      },
    ];
    expect(contentKey(keys, KID)).toBe("33".repeat(16));
    expect(contentKey(keys.slice(0, 2), KID)).toBe("22".repeat(16));
    expect(contentKey(keys.slice(0, 1), KID)).toBeNull();
    expect(decodeKid("not base64!")).toBeNull();
    expect(decodeKid("AAEC_-8=")).toEqual(new Uint8Array([0, 1, 2, 255, 239]));
  });
});

describe("the web playback flow", () => {
  const developer = {
    token: "dev-1",
    async get() {
      return this.token;
    },
    async renew() {
      this.token = "dev-2";
      return this.token;
    },
  };

  function setup(options: {
    refuseFirstUser?: boolean;
    expireDeveloper?: boolean;
  }) {
    const requests: {
      url: string;
      headers: Record<string, string>;
      body: unknown;
    }[] = [];
    const helperCalls: { route: string; body: unknown }[] = [];
    let first = true;
    const fetcher = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = String(input);
      const headers = Object.fromEntries(new Headers(init?.headers).entries());
      const body = init?.body ? JSON.parse(String(init.body)) : null;
      requests.push({ url, headers, body });
      if (url === WEB_PLAYBACK_URL) {
        if (
          options.expireDeveloper &&
          headers.authorization === "Bearer dev-1"
        ) {
          return new Response("", { status: 401 });
        }
        if (options.refuseFirstUser && first) {
          first = false;
          return Response.json({ failureType: "2002" });
        }
        return Response.json({
          songList: [{ "hls-playlist-url": "https://aod.apple.com/x/p.m3u8" }],
        });
      }
      if (url === "https://aod.apple.com/x/p.m3u8")
        return new Response(PLAYLIST);
      if (url === WEB_LICENSE_URL)
        return Response.json({ status: 0, license: "TElDRU5TRQ==" });
      return new Response("", { status: 404 });
    }) as typeof fetch;
    const helper: HelperClient = {
      async call<T>(_method: string, route: string, body?: unknown) {
        helperCalls.push({ route, body });
        if (route === "/widevine/challenge")
          return { session: "s1", challenge: "Q0hBTA==" } as T;
        if (route === "/widevine/keys") {
          return {
            keys: [
              {
                kid: "00112233445566778899aabbccddeeff",
                key: "ab".repeat(16),
                type: 2,
              },
            ],
          } as T;
        }
        if (route === "/token") {
          return {
            token: helperCalls.length > 1 ? "user-2" : "user-1",
            region: "JP",
          } as T;
        }
        return {} as T;
      },
      async open() {
        return new Response("audio");
      },
    };
    const tokens = new AccountTokens();
    tokens.configure(null, wrapperTokens(helper));
    developer.token = "dev-1";
    const playback = new WebPlayback({
      token: developer as unknown as WebToken,
      tokens,
      helper,
      fetcher,
    });
    return { playback, requests, helperCalls, tokens };
  }

  test("resolves a song's media and key with both tokens", async () => {
    const { playback, requests, helperCalls, tokens } = setup({});
    expect(await playback.resolve("1440818839")).toEqual({
      media: "https://aod.apple.com/x/P123_A456.m4a",
      key: "ab".repeat(16),
      seconds: 15.5,
    });
    const play = requests[0];
    expect(play.headers.authorization).toBe("Bearer dev-1");
    expect(play.headers["x-apple-music-user-token"]).toBe("user-1");
    expect(play.headers.origin).toBe("https://music.apple.com");
    expect(play.body).toEqual({
      salableAdamId: "1440818839",
      language: "en-US",
    });
    const license = requests.find((r) => r.url === WEB_LICENSE_URL);
    expect(license?.body).toMatchObject({
      challenge: "Q0hBTA==",
      uri: `data:text/plain;base64,${KID}`,
      "key-system": "com.widevine.alpha",
      adamId: "1440818839",
    });
    expect(helperCalls.map((c) => c.route)).toEqual([
      "/token",
      "/widevine/challenge",
      "/widevine/keys",
    ]);
    expect(helperCalls[1].body).toEqual({ kid: KID });
    expect(helperCalls[2].body).toEqual({
      session: "s1",
      license: "TElDRU5TRQ==",
    });
    expect(tokens.region).toBe("jp");
  });

  test("a refused user token is fetched again once", async () => {
    const { playback, requests } = setup({ refuseFirstUser: true });
    await playback.resolve("1");
    const plays = requests.filter((r) => r.url === WEB_PLAYBACK_URL);
    expect(plays.map((r) => r.headers["x-apple-music-user-token"])).toEqual([
      "user-1",
      "user-2",
    ]);
  });

  test("an expired developer token is renewed once", async () => {
    const { playback, requests } = setup({ expireDeveloper: true });
    await playback.resolve("1");
    const plays = requests.filter((r) => r.url === WEB_PLAYBACK_URL);
    expect(plays.map((r) => r.headers.authorization)).toEqual([
      "Bearer dev-1",
      "Bearer dev-2",
    ]);
  });

  test("without any token there is no full song", async () => {
    const tokens = new AccountTokens();
    tokens.configure(null, null);
    const playback = new WebPlayback({
      token: developer as unknown as WebToken,
      tokens,
      helper: {} as HelperClient,
      fetcher: fetch,
    });
    await expect(playback.resolve("1")).rejects.toThrow("No media-user-token");
  });

  test("a token in the settings wins and is never refreshed", async () => {
    const tokens = new AccountTokens();
    tokens.configure("typed", wrapperTokens({} as HelperClient));
    expect(await tokens.get()).toBe("typed");
    expect(await tokens.refused("typed")).toBeNull();
    expect(tokens.source).toBe("setting");
  });
});

describe("the tokens of AMDL's own engine", () => {
  test("come from the default account's session, once AMDL renewed it", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "engine-tokens-"));
    // AMDL's state folder holds an `accounts` folder of its own.
    const session = async (id: string, token: string) => {
      const dir = path.join(root, "accounts", "accounts", id);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "session.json"),
        JSON.stringify({ dsid: "1", mediaUserToken: token }),
      );
    };
    await session("a", "token-a");
    await session("b", "token-b");
    const asked: string[] = [];
    const accounts = {
      list: async () => [
        { id: "../a", region: "us" },
        { id: "b", region: "jp" },
        { id: "a", region: "us" },
      ],
      refresh: async (id: string) => {
        asked.push(id);
        await session(id, `renewed-${id}`);
      },
    };
    expect(await engineTokens(root, accounts)()).toEqual({
      token: "renewed-b",
      region: "jp",
    });
    expect(asked).toEqual(["b"]);
    // A renewal that fails leaves the token there is.
    const failing = {
      ...accounts,
      refresh: () => Promise.reject(new Error("offline")),
    };
    expect((await engineTokens(root, failing)())?.token).toBe("renewed-b");
    // Before AMDL lists its accounts, any signed-in one.
    const unlisted = { ...accounts, list: async () => [] };
    expect((await engineTokens(root, unlisted)())?.token).toMatch(
      /^(token|renewed)-/,
    );
    expect(await engineTokens(path.join(root, "none"), accounts)()).toBeNull();
    await rm(root, { recursive: true, force: true });
  });
});
