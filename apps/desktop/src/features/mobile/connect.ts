/**
 * Checking a daemon address before the app is pointed at it.
 *
 * Nothing here changes the current daemon target: `checkDaemon` talks to the
 * address it is given, so a typo never disconnects a working session.
 */

/** The port `workspaced` listens on unless told otherwise. */
export const DEFAULT_PORT = 7433;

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
 * Turns what a person types (`100.64.0.2`, `my-mac:7433`,
 * `https://my-mac.tailnet.ts.net`) into a base URL, or null if it cannot be
 * one. A bare host gets `http://` and the default port.
 */
export function normaliseAddress(input: string): string | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  const hasScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text);
  let url: URL;
  try {
    url = new URL(hasScheme ? text : `http://${text}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  // A token belongs in the token field, never in the address.
  if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
  if (!hasScheme && !url.port) url.port = String(DEFAULT_PORT);
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/**
 * True if the user picked a daemon earlier (as opposed to the app falling back
 * to the embedded or default one). Reads the key `lib/daemon.ts` writes.
 */
export function hasChosenDaemon(): boolean {
  try {
    return localStorage.getItem("workspace.daemon") !== null;
  } catch {
    return false;
  }
}

async function get(url: string, token?: string): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : undefined,
      signal: controller.signal,
    });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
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
    return {
      ok: false,
      reason: "unreachable",
      message: `Couldn't reach ${url}. Check that your VPN is on, the daemon is running on that machine, and the address and port are right.`,
    };
  }
  let body: Partial<Health> | null = null;
  try {
    body = health.ok ? ((await health.json()) as Partial<Health>) : null;
  } catch {
    body = null;
  }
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
        ? "The daemon rejected that token. Use the one it was started with (--token or WORKSPACE_TOKEN)."
        : "This daemon needs a token. Use the one it was started with (--token or WORKSPACE_TOKEN).",
    };
  }
  return { ok: true, url, version: typeof body.version === "string" ? body.version : "" };
}
