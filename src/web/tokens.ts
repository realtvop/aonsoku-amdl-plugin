/**
 * The media-user-token full songs, For You and stations use: the plugin's
 * own setting when set, else the token of a signed-in account, from where
 * that account lives: a wrapper-manager v2, which hands it out through
 * amhelper's `/token` (and refreshes it itself), or AMDL's own engine,
 * which keeps it in the account's session file (`engineTokens`). The token
 * never leaves the plugin: it goes only to Apple.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { PluginError } from "../protocol";
import type { HelperClient, UserTokens } from "./playback";

const KEEP_MS = 30 * 60_000;

export interface TokenAnswer {
  token?: string;
  region?: string;
}

/** Loads a signed-in account's token; null when there is none. */
export type TokenLoader = (signal?: AbortSignal) => Promise<TokenAnswer | null>;

/** Where account tokens come from, for health and messages. */
export type TokenOrigin = "wrapper" | "engine";

/** A wrapper-manager's tokens, through amhelper's `/token`. */
export function wrapperTokens(helper: HelperClient): TokenLoader {
  return (signal) =>
    helper.call<TokenAnswer>("GET", "/token", undefined, signal);
}

/** An account as AMDL lists it; `id` names its folder too. */
export interface EngineAccount {
  id: string;
  region: string;
}

/** AMDL's accounts, as `engineTokens` asks for them. */
export interface EngineAccounts {
  /** `GET /accounts`, default first; empty while the engine is not running. */
  list(signal?: AbortSignal): Promise<EngineAccount[]>;
  /** Has AMDL look its token up, which mints a missing or old one. */
  refresh(id: string, signal?: AbortSignal): Promise<unknown>;
}

/**
 * The tokens AMDL's own engine mints for its accounts. AMDL's state folder
 * is `accounts` next to its database, and each account is in `accounts/<id>`
 * inside that, with the token in `session.json` (`mediaUserToken`). AMDL
 * mints and renews a token only when something asks it for one, and never
 * hands it out, so it is asked first and the file read after.
 */
export function engineTokens(
  root: string,
  accounts: EngineAccounts,
): TokenLoader {
  return async (signal) => {
    const dir = path.join(root, "accounts", "accounts");
    const listed = await accounts.list(signal).catch(() => []);
    for (const { id, region } of listed) {
      // The id becomes a folder name: never one that leads elsewhere.
      if (!id || path.basename(id) !== id || id === "..") continue;
      await accounts.refresh(id, signal).catch(() => {});
      const token = await sessionToken(path.join(dir, id));
      if (token) return { token, region };
    }
    // The engine is not up yet: any signed-in account's.
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const token = await sessionToken(path.join(dir, entry.name));
      if (token) return { token };
    }
    return null;
  };
}

async function sessionToken(dir: string): Promise<string | null> {
  try {
    const doc = JSON.parse(
      await readFile(path.join(dir, "session.json"), "utf8"),
    ) as Record<string, unknown>;
    const value = doc.mediaUserToken ?? doc.media_user_token;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  } catch {
    return null;
  }
}

export class AccountTokens implements UserTokens {
  #setting: string | null = null;
  #loader: TokenLoader | null = null;
  #origin: TokenOrigin = "wrapper";
  #cached: { token: string; region: string | null; at: number } | null = null;
  #loading: Promise<string | null> | null = null;

  /** `loader` is null when no account can give a token. */
  configure(
    setting: string | null,
    loader: TokenLoader | null,
    origin: TokenOrigin = "wrapper",
  ) {
    this.#setting = setting;
    this.#loader = loader;
    this.#origin = origin;
    this.#cached = null;
  }

  /** Where tokens come from, for health. */
  get source(): "setting" | TokenOrigin | null {
    return this.#setting ? "setting" : this.#loader ? this.#origin : null;
  }

  /** The region of the account the last token came from, if known. */
  get region(): string | null {
    return this.#cached?.region ?? null;
  }

  async get(signal?: AbortSignal): Promise<string | null> {
    if (this.#setting) return this.#setting;
    const cached = this.#cached;
    if (cached && Date.now() - cached.at < KEEP_MS) return cached.token;
    return this.#load(signal);
  }

  async refused(token: string, signal?: AbortSignal): Promise<string | null> {
    // A token typed into the settings cannot be refreshed here.
    if (this.#setting) return null;
    if (this.#cached?.token === token) this.#cached = null;
    return this.#load(signal);
  }

  #load(signal?: AbortSignal): Promise<string | null> {
    const loader = this.#loader;
    if (!loader) return Promise.resolve(null);
    const origin = this.#origin === "engine" ? "AMDL's engine" : "The wrapper";
    this.#loading ??= loader(signal)
      .then((answer) => {
        const token = answer?.token?.trim() || null;
        this.#cached = token
          ? {
              token,
              region: answer?.region?.trim().toLowerCase() || null,
              at: Date.now(),
            }
          : null;
        return token;
      })
      .catch((error) => {
        // The account's source cannot give one: a setup problem, not the song's.
        throw new PluginError(
          "NO_USER_TOKEN",
          `${origin} gave no media-user-token: ${(error as Error).message}`,
        );
      })
      .finally(() => {
        this.#loading = null;
      });
    return this.#loading;
  }
}
