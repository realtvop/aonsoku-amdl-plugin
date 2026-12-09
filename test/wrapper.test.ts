import { expect, test } from "bun:test";
import { nativePlatform, parseNativePin } from "../src/amdl/wrapper";

const SHA = "3b30a368040403dfea1fddd82a042a46fdef18239a7d2ceddc5c13ff88b97601";
const PIN = {
  repo: "AMDL-Web/native-lite",
  protocol_version: 2,
  tag: "runtime-f77ce37d9777",
  platforms: {
    "linux-amd64": {
      asset: "native-runtime-linux-amd64.zip",
      url: "https://github.com/AMDL-Web/native-lite/releases/download/runtime-f77ce37d9777/native-runtime-linux-amd64.zip",
      sha256: SHA,
      size: 30544015,
    },
  },
};

test("native-lite runs on macOS arm64 and Linux x86_64", () => {
  expect(nativePlatform("darwin", "arm64")).toBe("darwin-arm64");
  expect(nativePlatform("linux", "x64")).toBe("linux-amd64");
  expect(nativePlatform("win32", "x64")).toBe("windows-amd64");
  expect(nativePlatform("linux", "arm64")).toBeNull();
  expect(nativePlatform("darwin", "x64")).toBeNull();
});

test("AMDL's wrapper pin gives this platform's archive", () => {
  expect(parseNativePin(PIN, "linux-amd64")).toEqual({
    tag: "runtime-f77ce37d9777",
    url: PIN.platforms["linux-amd64"].url,
    sha256: SHA,
    size: 30544015,
  });
  expect(parseNativePin(PIN, "darwin-arm64")).toBeNull();
});

test("a pin this plugin does not trust gives nothing", () => {
  const entry = PIN.platforms["linux-amd64"];
  const variants = [
    { ...PIN, protocol_version: 3 },
    { ...PIN, tag: "../../x" },
    {
      ...PIN,
      platforms: {
        "linux-amd64": { ...entry, url: entry.url.replace("https:", "http:") },
      },
    },
    {
      ...PIN,
      platforms: {
        "linux-amd64": {
          ...entry,
          url: "https://evil.example/native-runtime.zip",
        },
      },
    },
    {
      ...PIN,
      platforms: {
        "linux-amd64": {
          ...entry,
          url: "https://github.com/someone/else/releases/download/x/native-runtime-linux-amd64.zip",
        },
      },
    },
    { ...PIN, platforms: { "linux-amd64": { ...entry, sha256: "abc" } } },
    { ...PIN, platforms: { "linux-amd64": { ...entry, size: 0 } } },
    {
      ...PIN,
      platforms: { "linux-amd64": { ...entry, size: 900 * 1024 * 1024 } },
    },
    null,
  ];
  for (const variant of variants) {
    expect(parseNativePin(variant, "linux-amd64")).toBeNull();
  }
});
