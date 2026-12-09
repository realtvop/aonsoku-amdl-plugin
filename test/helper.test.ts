import { expect, test } from "bun:test";
import { helperAsset, helperBase } from "../src/web/helper";

test("amhelper builds are named per platform", () => {
  expect(helperAsset("linux", "x64")).toBe("amhelper_linux_amd64");
  expect(helperAsset("linux", "arm64")).toBe("amhelper_linux_arm64");
  expect(helperAsset("darwin", "arm64")).toBe("amhelper_darwin_arm64");
  expect(helperAsset("darwin", "x64")).toBe("amhelper_darwin_amd64");
  expect(helperAsset("win32", "x64")).toBeNull();
  expect(helperAsset("linux", "arm")).toBeNull();
});

test("amhelper's hello line becomes its loopback base URL", () => {
  const secret = "0123456789abcdef0123456789abcdef";
  expect(helperBase(JSON.stringify({ port: 40123, secret }))).toBe(
    `http://127.0.0.1:40123/${secret}`,
  );
  for (const bad of [
    "",
    "not json",
    JSON.stringify({ port: 0, secret }),
    JSON.stringify({ port: 70000, secret }),
    JSON.stringify({ port: 4000, secret: "short" }),
    JSON.stringify({ port: 4000, secret: "../../etc/passwd/0123456789abcdef" }),
    JSON.stringify({ port: "4000", secret }),
  ]) {
    expect(helperBase(bad)).toBeNull();
  }
});
