/**
 * The media-user-token full songs play with: the plugin's own setting when
 * set, else the token of an account signed in to the wrapper, which a
 * wrapper-manager v2 hands out through amhelper's `/token` (and refreshes
 * itself). The token never leaves the plugin: it goes only to Apple.
 */
import { PluginError } from "../protocol";
import type { HelperClient, UserTokens } from "./playback";

const KEEP_MS = 30 * 60_000;

interface TokenAnswer {
  token?: string;
  region?: string;
}

export class AccountTokens implements UserTokens {
  #setting: string | null = null;
  #helper: HelperClient | null = null;
  #cached: { token: string; region: string | null; at: number } | null = null;
  #loading: Promise<string | null> | null = null;

  /** `helper` is null when no wrapper is configured. */
  configure(setting: string | null, helper: HelperClient | null) {
    this.#setting = setting;
    this.#helper = helper;
    this.#cached = null;
  }

  /** Where tokens come from, for health. */
  get source(): "setting" | "wrapper" | null {
    return this.#setting ? "setting" : this.#helper ? "wrapper" : null;
  }

  /** The region of the wrapper account the last token came from, if known. */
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
    const helper = this.#helper;
    if (!helper) return Promise.resolve(null);
    this.#loading ??= helper
      .call<TokenAnswer>("GET", "/token", undefined, signal)
      .then((answer) => {
        const token = answer.token?.trim() || null;
        this.#cached = token
          ? {
              token,
              region: answer.region?.trim().toLowerCase() || null,
              at: Date.now(),
            }
          : null;
        return token;
      })
      .catch((error) => {
        // amhelper or the wrapper cannot give one: a setup problem, not the song's.
        throw new PluginError(
          "NO_USER_TOKEN",
          `The wrapper gave no media-user-token: ${(error as Error).message}`,
        );
      })
      .finally(() => {
        this.#loading = null;
      });
    return this.#loading;
  }
}
