/**
 * Signing Apple Music accounts in and out of the wrapper through AMDL's
 * `/wrapper/login`, `/wrapper/login/{id}/2fa` and `/wrapper/logout`, and
 * listing them from `/accounts`. These helpers are pure; `main.ts` calls the
 * engine.
 */
import type { AmdlError } from "./engine";

/** Where the wrapper runs: a wrapper-manager elsewhere, or AMDL's own here. */
export type WrapperSource = "remote" | "local";

/** The setting's value; 0.2.0 called the remote source `external`. */
export function wrapperSource(value: unknown): WrapperSource {
  const choice = String(value ?? "").toLowerCase();
  return choice === "local" || choice === "on this server" ? "local" : "remote";
}

export interface WrapperAccount {
  id: string;
  /** The Apple ID; "" when the wrapper does not say. */
  name: string;
  /** The storefront, lower case; "" while unknown. */
  region: string;
  default: boolean;
  state: "active" | "missing";
  needs_login?: boolean;
}

/** One line for `check_wrapper`: who is signed in, and where. */
export function describeAccounts(accounts: readonly WrapperAccount[]): string {
  const shown = accounts.filter((account) => account.state === "active");
  if (shown.length === 0) return "No account is signed in";
  const parts = shown.map((account) => {
    const notes = [
      account.region,
      account.default && shown.length > 1 ? "default" : "",
      account.needs_login ? "sign in again" : "",
    ].filter(Boolean);
    const name = account.name || account.id;
    return notes.length ? `${name} (${notes.join(", ")})` : name;
  });
  return `${shown.length === 1 ? "Account" : "Accounts"}: ${parts.join(", ")}`;
}

/**
 * The `/wrapper/logout` body for what the user typed: an account it names
 * by Apple ID (any case) or id goes by id, anything else by Apple ID.
 */
export function logoutBody(
  accounts: readonly WrapperAccount[],
  typed: string,
): { account_id: string } | { username: string } {
  const text = typed.trim();
  const lower = text.toLowerCase();
  const found = accounts.find(
    (account) => account.id === text || account.name.toLowerCase() === lower,
  );
  return found ? { account_id: found.id } : { username: text };
}

export const CODE_INPUT = {
  key: "code",
  type: "string",
  label: "Verification code",
  description: "The six digits Apple shows on your other devices.",
  placeholder: "123456",
  required: true,
} as const;

/** What `sign_in` keeps between asking for the code and sending it. */
export interface LoginContext {
  loginId: string;
  username: string;
}

export function loginContext(value: unknown): LoginContext | null {
  const raw = value as Partial<LoginContext> | null;
  return raw &&
    typeof raw.loginId === "string" &&
    raw.loginId &&
    typeof raw.username === "string"
    ? { loginId: raw.loginId, username: raw.username }
    : null;
}

/** An action answer asking for the code (again, when `message` says why). */
export function askForCode(context: LoginContext, message: string) {
  return {
    ok: true,
    message: "",
    next: { message, inputs: [CODE_INPUT], context },
  };
}

/** A two-step code as typed, or null when it is not six digits. */
export function twoStepCode(value: unknown): string | null {
  const code = String(value ?? "").replace(/\s+/g, "");
  return /^\d{6}$/.test(code) ? code : null;
}

/** Why a login or logout did not work, in words for the person signing in. */
export function accountError(error: AmdlError): string {
  switch (error.code) {
    case "authentication_failed":
      return "Apple did not accept the Apple ID, password or code";
    case "already_logged_in":
      return "That account is already signed in";
    case "login_pending":
      return "A sign-in for that account is already waiting for its code; try again in a minute";
    case "account_limit_reached":
      return "The wrapper holds its most accounts; sign one out first";
    case "login_not_found":
      return "The code came too late; sign in again";
    case "login_unsupported":
      return "This wrapper cannot sign in from here (a bare wrapper-lite); sign in where it runs";
    case "wrapper_unavailable":
      return "The wrapper is stopped";
    case "wrapper_unauthorized":
      return "The wrapper refused the wrapper key";
    case "upstream_timeout":
      return "Apple took too long to answer; try again";
    case "not_found":
    case "account_not_found":
      return "No account has that Apple ID";
    default:
      return error.message;
  }
}
