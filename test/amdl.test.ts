import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  assetFor,
  checksumFor,
  compareTags,
  fileFromTarGz,
  keepsInstalled,
  tagFromLocation,
  targetTag,
} from "../src/amdl/binary";
import {
  AmdlDownloader,
  describeItem,
  parseCodecs,
  qualityOverrides,
  recordRoute,
} from "../src/amdl/download";
import { Engine, renderConfig } from "../src/amdl/engine";

/** A ustar archive of `{ name: content }` files. */
function tar(files: Record<string, string>): Uint8Array {
  const blocks: Uint8Array[] = [];
  for (const [name, content] of Object.entries(files)) {
    const data = new TextEncoder().encode(content);
    const header = new Uint8Array(512);
    header.set(new TextEncoder().encode(name), 0);
    header.set(new TextEncoder().encode("0000755\0"), 100);
    header.set(
      new TextEncoder().encode(
        `${data.length.toString(8).padStart(11, "0")}\0`,
      ),
      124,
    );
    header[156] = 48;
    header.set(new TextEncoder().encode("ustar\0"), 257);
    blocks.push(
      header,
      data,
      new Uint8Array((512 - (data.length % 512)) % 512),
    );
  }
  blocks.push(new Uint8Array(1024));
  return new Uint8Array(Bun.concatArrayBuffers(blocks));
}

describe("AMDL releases", () => {
  test("asset names match the release's", () => {
    expect(assetFor("v2.3.0", "linux", "x64")).toBe(
      "amdl_v2.3.0_linux_amd64.tar.gz",
    );
    expect(assetFor("v2.3.0", "linux", "arm64")).toBe(
      "amdl_v2.3.0_linux_arm64.tar.gz",
    );
    expect(assetFor("v2.3.0", "darwin", "arm64")).toBe(
      "amdl_v2.3.0_darwin_arm64.tar.gz",
    );
    expect(assetFor("v2.3.0", "win32", "x64")).toBeNull();
    expect(assetFor("v2.3.0", "linux", "arm")).toBeNull();
  });

  test("tags", () => {
    expect(
      tagFromLocation(
        "https://github.com/AMDL-Web/apple-music-downloader/releases/tag/v2.3.0",
      ),
    ).toBe("v2.3.0");
    expect(tagFromLocation("https://github.com/x/y/releases")).toBeNull();
    expect(compareTags("v2.3.0", "v2.2.9")).toBe(1);
    expect(compareTags("v2.3.0", "v2.3.0-rc.4")).toBe(1);
    expect(compareTags("v2.3.0", "v2.3.0")).toBe(0);
    expect(compareTags("v2.10.0", "v2.9.0")).toBe(1);
  });

  test("stays on the tested release line", () => {
    expect(targetTag("v2.3.4", "v2.3.0")).toBe("v2.3.4");
    expect(targetTag("v2.4.0", "v2.3.0")).toBe("v2.3.0");
    expect(targetTag("v3.0.0", "v2.3.0")).toBe("v2.3.0");
    expect(targetTag("v2.3.0-rc.1", "v2.3.0")).toBe("v2.3.0");
    expect(targetTag("v2.7.3", "v2.7.2")).toBe("v2.7.3");
    expect(keepsInstalled("v2.4.0", "v2.7.2")).toBe(false);
    expect(keepsInstalled("v2.3.0", "v2.3.0")).toBe(true);
    expect(keepsInstalled("v2.3.2", "v2.3.0")).toBe(true);
    expect(keepsInstalled("v2.3.0", "v2.3.2")).toBe(false);
    expect(keepsInstalled("v2.4.0", "v2.3.0")).toBe(false);
  });

  test("checksums", () => {
    const sums = `${"a".repeat(64)}  amdl_v2.3.0_linux_amd64.tar.gz\n${"B".repeat(64)} *amdl_v2.3.0_darwin_arm64.tar.gz\n`;
    expect(checksumFor(sums, "amdl_v2.3.0_linux_amd64.tar.gz")).toBe(
      "a".repeat(64),
    );
    expect(checksumFor(sums, "amdl_v2.3.0_darwin_arm64.tar.gz")).toBe(
      "b".repeat(64),
    );
    expect(checksumFor(sums, "other")).toBeNull();
  });

  test("only the amdl binary comes out of the archive", () => {
    const archive = gzipSync(
      tar({
        "amdl_v2.3.0_linux_amd64/README.md": "readme",
        "amdl_v2.3.0_linux_amd64/amdl": "binary!",
        "amdl_v2.3.0_linux_amd64/LICENSE": "license",
      }),
    );
    expect(
      new TextDecoder().decode(fileFromTarGz(archive, "amdl") as Uint8Array),
    ).toBe("binary!");
    const deep = gzipSync(tar({ "a/b/amdl": "too deep" }));
    expect(fileFromTarGz(deep, "amdl")).toBeNull();
  });
});

describe("download helpers", () => {
  test("quality choices become AMDL overrides", () => {
    expect(qualityOverrides({ quality: "alac", maxSampleRate: 96000 })).toEqual(
      {
        quality_priority: ["alac", "aac", "aac-lc"],
        codec_alternative: true,
        alac_max_sample_rate: 96000,
        alac_max_bit_depth: 24,
      },
    );
    expect(
      qualityOverrides({ quality: "atmos", maxSampleRate: 192000 })
        .quality_priority,
    ).toEqual(["ec3", "alac", "aac", "aac-lc"]);
    expect(
      qualityOverrides({ quality: "aac", maxSampleRate: 192000 })
        .quality_priority,
    ).toEqual(["aac", "aac-lc"]);
    expect(
      qualityOverrides({
        quality: "custom",
        codecs: ["aac-binaural", "aac"],
        fallback: false,
        maxSampleRate: 48000,
        maxBitDepth: 16,
      }),
    ).toEqual({
      quality_priority: ["aac-binaural", "aac"],
      codec_alternative: false,
      alac_max_sample_rate: 48000,
      alac_max_bit_depth: 16,
    });
    // A custom order with nothing in it is Lossless's.
    expect(
      qualityOverrides({ quality: "custom", codecs: [], maxSampleRate: 1 })
        .quality_priority,
    ).toEqual(["alac", "aac", "aac-lc"]);
  });

  test("codecs follow the AMDL line in use", () => {
    // 2.7 calls 2.3's aac-lc aac-classic.
    expect(
      qualityOverrides({ quality: "alac", maxSampleRate: 1, amdl: "2.7" })
        .quality_priority,
    ).toEqual(["alac", "aac", "aac-classic"]);
    // Only 2.7 knows music videos and FLAC; 2.3 refuses the keys.
    const flac = { quality: "alac" as const, maxSampleRate: 1, flac: true };
    expect(qualityOverrides({ ...flac, amdl: "2.7" })).toMatchObject({
      music_video_quality: "sd",
      lossless_format: "flac",
    });
    expect(Object.keys(qualityOverrides({ ...flac, amdl: "2.3" }))).toEqual([
      "quality_priority",
      "codec_alternative",
      "alac_max_sample_rate",
      "alac_max_bit_depth",
    ]);
    const custom = { quality: "custom" as const, maxSampleRate: 1 };
    const codecs = ["xhe", "aac-lc", "alac"];
    expect(
      qualityOverrides({ ...custom, codecs, amdl: "2.7" }).quality_priority,
    ).toEqual(["xhe", "aac-classic", "alac"]);
    expect(
      qualityOverrides({
        ...custom,
        codecs: ["aac-classic", "aac-lc"],
        amdl: "2.3",
      }).quality_priority,
    ).toEqual(["aac-lc"]);
    // 2.3 has no HE-AAC: left out.
    expect(
      qualityOverrides({ ...custom, codecs, amdl: "2.3" }).quality_priority,
    ).toEqual(["aac-lc", "alac"]);
    expect(
      qualityOverrides({ ...custom, codecs: ["xhe"], amdl: "2.3" })
        .quality_priority,
    ).toEqual(["alac", "aac", "aac-lc"]);
  });

  test("a codec order keeps AMDL's codecs once each", () => {
    expect(parseCodecs(" ALAC, ec3 ec3,mp3 ; aac-lc")).toEqual([
      "alac",
      "ec3",
      "aac-lc",
    ]);
    expect(parseCodecs(undefined)).toEqual([]);
  });

  test("log lines and routes", () => {
    expect(
      describeItem({
        id: "1",
        adam_id: "2",
        index: 0,
        title: "Song",
        status: "completed",
        codec: "alac",
        bit_depth: 24,
        sample_rate: 96000,
      }),
    ).toBe("Song: completed (ALAC 24-bit/96 kHz)");
    expect(
      describeItem({
        id: "1",
        adam_id: "2",
        index: 2,
        status: "waiting_decrypt",
      }),
    ).toBe("Track 3: waiting decrypt");
    expect(recordRoute({ kind: "album", id: "123" })).toBe(
      "/library/albums/123",
    );
    expect(recordRoute({ kind: "playlist", id: "pl.x" })).toBe(
      "/library/playlists/pl.x",
    );
  });

  test("the engine config is valid YAML with the plugin's folders", () => {
    const text = renderConfig(
      {
        wrapperUrl: 'http://wrapper:8080/"x',
        wrapperToken: null,
        storefront: "jp",
        lyrics: "word",
        catalogProxy: null,
      },
      { root: "/data/amdl", port: 4000 },
    );
    const config = Bun.YAML.parse(text) as Record<
      string,
      Record<string, unknown>
    >;
    expect(config.server.listen).toBe("127.0.0.1:4000");
    expect(config.wrapper.address).toBe('http://wrapper:8080/"x');
    expect(config.download.downloads_dir).toBe("/data/amdl/downloads");
    expect(config.download.lyrics_files).toEqual(["lrc"]);
    expect(config.download.lyrics_timing).toBe("word");
    expect(config.catalog.default_storefront).toBe("jp");
  });

  test("download settings reach the engine config", () => {
    const text = renderConfig(
      {
        wrapperUrl: "http://wrapper:8080",
        wrapperToken: null,
        storefront: "us",
        lyrics: "line",
        catalogProxy: null,
        download: {
          artistSeparator: "; ",
          coverSize: "1400x1400",
          coverFormat: "png",
          embedCover: false,
          lyricsExtras: ["translation", "pronunciation"],
          checkIntegrity: false,
          alacRepair: "conceal",
          parallelDownloads: 4,
          runningJobs: 1,
          maxAttempts: 5,
          mediaCdnIp: "17.253.85.134",
        },
      },
      { root: "/data/amdl", port: 4000 },
    );
    const config = Bun.YAML.parse(text) as Record<
      string,
      Record<string, unknown>
    >;
    expect(config.download).toMatchObject({
      artist_separator: "; ",
      cover_size: "1400x1400",
      cover_format: "png",
      embed_cover: false,
      lyrics_extras: ["translation", "pronunciation"],
      check_integrity: false,
      alac_escape_repair: "conceal",
      max_parallel_downloads: 4,
      max_running_jobs: 1,
      max_attempts: 5,
      media_cdn_ip: "17.253.85.134",
    });
    // AMDL keeps its own catalog language; tags are localized by the plugin.
    expect(config.catalog.language).toBeUndefined();
  });

  test("without lyrics, no lyrics extras go in", () => {
    const text = renderConfig(
      {
        wrapperUrl: "http://wrapper:8080",
        wrapperToken: null,
        storefront: "us",
        lyrics: "none",
        catalogProxy: null,
        download: { lyricsExtras: ["translation"] },
      },
      { root: "/data/amdl", port: 4000 },
    );
    const config = Bun.YAML.parse(text) as Record<
      string,
      Record<string, unknown>
    >;
    expect(config.download.embed_lyrics).toBe(false);
    expect(config.download.lyrics_extras).toEqual([]);
    expect(config.download.max_running_jobs).toBe(2);
  });

  test("with the local wrapper, no outside address or key goes in", () => {
    const text = renderConfig(
      {
        wrapperUrl: "http://wrapper:8080",
        wrapperToken: "secret-key",
        storefront: "us",
        lyrics: "line",
        catalogProxy: null,
        local: { dir: "/data/amdl/wrapper", bundle: "/data/runtime.zip" },
      },
      { root: "/data/amdl", port: 4000 },
    );
    const config = Bun.YAML.parse(text) as Record<
      string,
      Record<string, unknown>
    >;
    expect(config.wrapper.address).toBe("http://127.0.0.1:12340");
    expect(config.wrapper.token).toBe("");
    expect(text).not.toContain("secret-key");
  });
});

describe("downloads through an engine", () => {
  let dir: string;
  const engine = new Engine();
  const downloader = new AmdlDownloader(engine);
  const fake = path.join(import.meta.dir, "fixtures", "fake-amdl.ts");
  const context = () => {
    const lines: string[] = [];
    const progress: number[] = [];
    return {
      lines,
      progress,
      context: {
        signal: new AbortController().signal,
        log: (_: string, line: string) => lines.push(line),
        progress: (value: number) => progress.push(value),
      },
    };
  };
  const config = {
    wrapperUrl: "http://127.0.0.1:1",
    wrapperToken: null,
    storefront: "us",
    lyrics: "line" as const,
    catalogProxy: null,
  };

  beforeAll(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "amdl-plugin-"));
    await chmod(fake, 0o755);
    engine.configure(dir);
    await engine.ensure(fake, config);
  });
  afterAll(async () => {
    await engine.stop();
    await rm(dir, { recursive: true, force: true });
  });

  test("an album lands in the work folder and AMDL forgets it", async () => {
    const workDir = await mkdtemp(path.join(dir, "work-"));
    const { context: ctx, lines, progress } = context();
    const files = await downloader.download(
      {
        url: "https://music.apple.com/us/album/100",
        lockKey: "album:100",
        overrides: qualityOverrides({ quality: "alac", maxSampleRate: 192000 }),
        workDir,
        sourceUrl: "https://music.apple.com/us/album/x/100",
        storefront: "us",
      },
      ctx,
    );
    expect(files.map((file) => path.basename(file.path))).toEqual([
      "01. One.m4a",
      "02. Two.m4a",
    ]);
    expect(files[0]).toMatchObject({
      externalId: "us:song:1000",
      sourceUrl: "https://music.apple.com/us/album/x/100",
      metadata: {
        title: "One",
        artist: "Fake Artist",
        album: "Fake Album",
        lyrics: "[00:01.00]la la\n",
      },
    });
    expect(await readFile(files[1].path, "utf8")).toBe("audio 1001");
    expect((await readdir(workDir)).sort()).toEqual([
      "01. One.m4a",
      "02. Two.m4a",
    ]);
    // Nothing is left in AMDL's folder, and the record is gone.
    expect(await readdir(path.join(dir, "amdl", "downloads"))).toEqual([]);
    expect(lines).toContain("One: completed (ALAC 24-bit/96 kHz)");
    expect(progress.at(-1)).toBe(100);

    // Downloading it again works: AMDL does not answer already_downloaded.
    const again = await downloader.download(
      {
        url: "https://music.apple.com/us/album/100",
        lockKey: "album:100",
        overrides: qualityOverrides({ quality: "alac", maxSampleRate: 192000 }),
        workDir,
        sourceUrl: "x",
        storefront: "us",
      },
      context().context,
    );
    expect(again.map((file) => path.basename(file.path))).toEqual([
      "01. One (2).m4a",
      "02. Two (2).m4a",
    ]);
  });

  test("music videos are left out, without waiting for them", async () => {
    const workDir = await mkdtemp(path.join(dir, "work-"));
    const { context: ctx, lines } = context();
    const files = await downloader.download(
      {
        url: "https://music.apple.com/us/album/300",
        lockKey: "album:300",
        overrides: qualityOverrides({
          quality: "alac",
          maxSampleRate: 192000,
          amdl: "2.7",
        }),
        workDir,
        sourceUrl: "x",
        storefront: "us",
      },
      ctx,
    );
    expect(files.map((file) => path.basename(file.path))).toEqual([
      "01. One.m4a",
      "04. Two.m4a",
    ]);
    expect(lines).toContain("Leaving out 2 music videos");
    expect(await readdir(path.join(dir, "amdl", "downloads"))).toEqual([]);
  });

  test("a track that fails fails the download", async () => {
    const workDir = await mkdtemp(path.join(dir, "work-"));
    await expect(
      downloader.download(
        {
          url: "https://music.apple.com/us/album/200?i=666",
          lockKey: "album:200",
          overrides: qualityOverrides({
            quality: "alac",
            maxSampleRate: 192000,
          }),
          workDir,
          sourceUrl: "x",
          storefront: "us",
        },
        context().context,
      ),
    ).rejects.toThrow("Nothing was downloaded: decrypt failed");
  });

  test("on 2.7 the separator between artists follows the setting", async () => {
    const next = new Engine();
    next.configure(dir, "amdl-next");
    const separators = async (artistSeparator: string) => {
      await next.ensure(fake, {
        ...config,
        line: "2.7",
        download: { artistSeparator },
      });
      const { rules } = await next.api<{
        rules: { actions: { params: { separator: string } }[] }[];
      }>("GET", "/rules");
      return rules.map((rule) => rule.actions[0].params.separator);
    };
    try {
      expect(await separators("")).toEqual([]);
      expect(await separators("; ")).toEqual(["; "]);
      expect(await separators(", ")).toEqual([", "]);
      expect(await separators("")).toEqual([]);
      const text = await readFile(path.join(next.root, "config.yaml"), "utf8");
      expect(text).toContain('artist_separator: ""');
    } finally {
      await next.stop();
    }
  });

  test("the engine answers its wrapper status", async () => {
    const status = await engine.api<{ logged_in: boolean }>(
      "GET",
      "/wrapper/status",
    );
    expect(status.logged_in).toBe(true);
  });
});
