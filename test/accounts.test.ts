import { describe, expect, it } from "bun:test";
import {
  accountError,
  askForCode,
  describeAccounts,
  loginContext,
  logoutBody,
  twoStepCode,
  type WrapperAccount,
  wrapperSource,
} from "../src/amdl/accounts";
import { AmdlError } from "../src/amdl/engine";

const account = (over: Partial<WrapperAccount>): WrapperAccount => ({
  id: "inst-1",
  name: "a@example.com",
  region: "jp",
  default: true,
  state: "active",
  ...over,
});

describe("wrapper source", () => {
  it("reads 0.2.0's external as remote", () => {
    expect(wrapperSource("external")).toBe("remote");
    expect(wrapperSource("remote")).toBe("remote");
    expect(wrapperSource(undefined)).toBe("remote");
    expect(wrapperSource("local")).toBe("local");
  });
});

describe("accounts", () => {
  it("lists the active accounts with their storefronts", () => {
    expect(describeAccounts([])).toBe("No account is signed in");
    expect(describeAccounts([account({})])).toBe("Account: a@example.com (jp)");
    expect(
      describeAccounts([
        account({}),
        account({
          id: "inst-2",
          name: "",
          region: "us",
          default: false,
          needs_login: true,
        }),
        account({ id: "gone", state: "missing" }),
      ]),
    ).toBe("Accounts: a@example.com (jp, default), inst-2 (us, sign in again)");
  });

  it("signs out a listed account by id, anything else by Apple ID", () => {
    const accounts = [account({})];
    expect(logoutBody(accounts, " A@Example.com ")).toEqual({
      account_id: "inst-1",
    });
    expect(logoutBody(accounts, "inst-1")).toEqual({ account_id: "inst-1" });
    expect(logoutBody(accounts, "b@example.com")).toEqual({
      username: "b@example.com",
    });
  });
});

describe("sign-in", () => {
  it("asks for the code with only the login's id as context", () => {
    const answer = askForCode({ loginId: "L1", username: "a" }, "Enter it");
    expect(answer.next.context).toEqual({ loginId: "L1", username: "a" });
    expect(answer.next.inputs[0]?.key).toBe("code");
    expect(JSON.stringify(answer)).not.toContain("password");
    expect(loginContext(answer.next.context)).toEqual({
      loginId: "L1",
      username: "a",
    });
    expect(loginContext(null)).toBeNull();
    expect(loginContext({ loginId: "" })).toBeNull();
  });

  it("takes six digits, spaces allowed", () => {
    expect(twoStepCode("123 456")).toBe("123456");
    expect(twoStepCode("12345")).toBeNull();
    expect(twoStepCode("12345a")).toBeNull();
  });

  it("explains AMDL's login errors", () => {
    expect(
      accountError(new AmdlError(401, "authentication_failed", "nope")),
    ).toContain("did not accept");
    expect(accountError(new AmdlError(500, "other", "raw"))).toBe("raw");
  });
});
