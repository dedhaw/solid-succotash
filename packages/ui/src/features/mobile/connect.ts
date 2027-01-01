/**
 * Checking a daemon address before the app is pointed at it.
 *
 * Nothing here changes the current daemon target: `checkDaemon` talks to the
 * address it is given, so a typo never disconnects a working session.
 */

import { isTauri } from "../../lib/daemon";
import { isLoopbackUrl, normaliseDaemonAddress } from "../network/address";
import { DEFAULT_DAEMON_PORT, type PairToken } from "../network/types";

// Which daemon was chosen is the Machines feature's knowledge; this slot only
// builds screens around it.
export { hasChosenDaemon } from "../network/machines";

/** The port `workspaced` listens on unless told otherwise. */
export const DEFAULT_PORT = DEFAULT_DAEMON_PORT;

const TIMEOUT_MS = 6000;

/** Mirrors `Health` in `crates/protocol`. */
export interface Health {
  name: string;
  version: string;
}

export type CheckFailure = "invalid" | "unreachable" | "not-daemon" | "unauthorized";

export type CheckResult =
  { ok: true; url: string; version: string } | { ok: false; reason: CheckFailure; message: string };

/**
 * Turns what a person types (`100.64.0.2`, `my-mac:7433`, `fd7a::1`,
 * `https://my-mac.tailnet.ts.net`) into a base URL, or null if it cannot be
 * one. The rules are in `features/network/address.ts`, shared with the
 * Machines panel.
 */
export function normaliseAddress(input: string): string | null {
  return normaliseDaemonAddress(input);
}

/** The app on a phone or tablet. A Mac's web view has no touch points. */
export const isPhoneApp = (): boolean => isTauri() && navigator.maxTouchPoints > 0;

interface Answer {
  ok: boolean;
  status: number;
  /** The JSON in it, or null when it has none. */
  body: unknown;
}

/** Null when there is no whole answer in time: one can also stop halfway. */
async function request(url: string, init: RequestInit): Promise<Answer | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(url, { ...init, signal: controller.signal });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = JSON.parse(text);
    } catch {
      // Not JSON: a web page, or nothing.
    }
    return { ok: response.ok, status: response.status, body };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const get = (url: string, token?: string) =>
  request(url, { headers: token ? { Authorization: `Bearer ${token}` } : undefined });

/** A VPN has no part in reaching this device's own loopback address. */
function unreachable(url: string): string {
  if (!isLoopbackUrl(url)) {
    return `Couldn't reach ${url}. Check that your VPN is on, the daemon is running on that machine, and the address and port are right.`;
  }
  return isPhoneApp()
    ? `Couldn't reach ${url}: that address is this device itself. Enter the address your computer has on your VPN, such as 100.64.0.2.`
    : `Couldn't reach ${url}. Check that the daemon is running on this machine and the port is right.`;
}

/**
 * Trades the one-time code of a pairing link for the token of the daemon at
 * `url`. `over`: this code will not work any more.
 */
export async function claimPairing(
  url: string,
  code: string,
): Promise<{ ok: true; token: string } | { ok: false; message: string; over?: boolean }> {
  const response = await request(`${url}/pair/claim`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
  });
  if (!response) return { ok: false, message: unreachable(url) };
  if (response.status === 403) {
    return {
      ok: false,
      over: true,
      message: "This code has expired, or was used already. Show a new one on your computer.",
    };
  }
  const body = response.body as Partial<PairToken> | null;
  return response.ok && typeof body?.token === "string" && body.token !== ""
    ? { ok: true, token: body.token }
    : { ok: false, message: `The machine at ${url} did not accept the code.` };
}

/**
 * Checks that a Workspace daemon answers at `address` and accepts `token`.
 *
 * `/health` needs no token, so it only proves something is there. The token is
 * checked against `/api/terminal`: the daemon answers 401 to anything under
 * `/api` without the right token, whether or not that route exists yet.
 */
export async function checkDaemon(address: string, token?: string): Promise<CheckResult> {
  const url = normaliseAddress(address);
  if (!url) {
    return {
      ok: false,
      reason: "invalid",
      message: "That doesn't look like an address. Try something like 100.64.0.2:7433.",
    };
  }

  const health = await get(`${url}/health`);
  if (!health) {
    return { ok: false, reason: "unreachable", message: unreachable(url) };
  }
  const body = health.ok ? (health.body as Partial<Health> | null) : null;
  if (body?.name !== "workspaced") {
    return {
      ok: false,
      reason: "not-daemon",
      message: `Something answered at ${url}, but it isn't a Workspace daemon. Check the port.`,
    };
  }

  const authed = await get(`${url}/api/terminal`, token || undefined);
  if (!authed) {
    return {
      ok: false,
      reason: "unreachable",
      message: `Lost the connection to ${url} while checking the token. Try again.`,
    };
  }
  if (authed.status === 401 || authed.status === 403) {
    return {
      ok: false,
      reason: "unauthorized",
      message: token
        ? "The daemon rejected that token. Use the one it shows when it starts, or the one set with --token or WORKSPACE_TOKEN."
        : "This daemon needs a token. Use the one it shows when it starts, or the one set with --token or WORKSPACE_TOKEN.",
    };
  }
  return { ok: true, url, version: typeof body.version === "string" ? body.version : "" };
}
