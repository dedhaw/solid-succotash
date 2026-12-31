/**
 * Address handling for the Browser panel. This mirrors `normalize_url` in
 * `apps/desktop/src-tauri/src/features/browser.rs`, which is the authority inside the
 * desktop app; this copy gives instant feedback and guards the iframe fallback.
 */

export type Normalized = { ok: true; url: string } | { ok: false; error: string };

/** Hosts WebView2/Android use to serve Tauri's own protocols over http(s). */
const TAURI_HOSTS = ["tauri.localhost", "ipc.localhost", "asset.localhost"];
const MAX_URL_LEN = 8192;
const LOCAL_SUFFIXES = [".localhost", ".local", ".internal", ".lan", ".test"];

function bareHost(hostname: string): string {
  return hostname.replace(/\.+$/, "").toLowerCase();
}

function isLoopback(hostname: string): boolean {
  const host = bareHost(hostname);
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    /^127(\.\d+){3}$/.test(host) ||
    host === "0.0.0.0" ||
    host === "[::1]" ||
    host === "[::]"
  );
}

function port(url: URL): string {
  return url.port || (url.protocol === "https:" ? "443" : "80");
}

/** True if `url` is the app itself: a Tauri protocol host, or the page we are served from. */
export function isAppOrigin(url: URL, appHref: string): boolean {
  if (TAURI_HOSTS.includes(bareHost(url.hostname))) return true;
  let app: URL;
  try {
    app = new URL(appHref);
  } catch {
    return false;
  }
  if (app.protocol !== "http:" && app.protocol !== "https:") return false;
  if (port(url) !== port(app)) return false;
  return (
    bareHost(url.hostname) === bareHost(app.hostname) ||
    (isLoopback(url.hostname) && isLoopback(app.hostname))
  );
}

function looksLikeHostPort(input: string): boolean {
  return /^[a-z0-9.-]+:\d{1,5}([/?#]|$)/i.test(input);
}

function explicitScheme(input: string): string | null {
  const match = /^([a-z][a-z0-9+.-]*):/i.exec(input);
  return match?.[1]?.toLowerCase() ?? null;
}

/** Plain http for loopback, IP addresses, single-label machine names and local suffixes. */
function defaultScheme(rest: string): "http" | "https" {
  const authority = rest.split(/[/?#]/)[0] ?? "";
  if (authority.startsWith("[")) return "http";
  const host = bareHost(authority.replace(/:\d*$/, ""));
  const local =
    host === "localhost" ||
    !host.includes(".") ||
    /^\d+(\.\d+){3}$/.test(host) ||
    LOCAL_SUFFIXES.some((suffix) => host.endsWith(suffix));
  return local ? "http" : "https";
}

function onlyHttp(scheme: string): Normalized {
  return {
    ok: false,
    error: `Only http and https addresses can be opened here, not ${scheme}:.`,
  };
}

/**
 * Turns what the user typed into a URL the browser may load: `localhost:5173`
 * becomes `http://localhost:5173/`, `example.com` becomes
 * `https://example.com/`. Only http and https are allowed, and never the app's
 * own origin.
 */
export function normalizeUrl(raw: string, appHref: string = window.location.href): Normalized {
  const input = raw.trim();
  if (!input) return { ok: false, error: "Enter an address, for example localhost:3000." };
  if (input.length > MAX_URL_LEN) return { ok: false, error: "That address is too long." };
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what we reject
  if (/[\s\u0000-\u001f\u007f]/.test(input)) {
    return {
      ok: false,
      error: "That does not look like an address. Addresses cannot contain spaces.",
    };
  }

  let candidate: string;
  if (input.includes("://")) {
    candidate = input;
  } else if (looksLikeHostPort(input)) {
    candidate = `${defaultScheme(input)}://${input}`;
  } else {
    const scheme = explicitScheme(input);
    if (scheme && scheme !== "http" && scheme !== "https") return onlyHttp(scheme);
    candidate = scheme ? input : `${defaultScheme(input)}://${input}`;
  }

  let url: URL;
  try {
    url = new URL(candidate);
  } catch {
    return { ok: false, error: "That does not look like an address." };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return onlyHttp(url.protocol.replace(/:$/, ""));
  }
  if (!url.hostname) return { ok: false, error: "That address has no host name." };
  if (url.username || url.password) {
    return {
      ok: false,
      error: "Addresses with a user name or password in them are not supported.",
    };
  }
  if (isAppOrigin(url, appHref)) {
    return {
      ok: false,
      error: "That address is the Workspace app itself and cannot be opened here.",
    };
  }
  return { ok: true, url: url.href };
}

/** Where a search goes: Google, the browser's search engine. */
export function searchUrl(query: string): string {
  return `https://www.google.com/search?q=${encodeURIComponent(query)}`;
}

/**
 * True if what was typed in the address row is something to search for and not
 * an address: text with spaces in it, or one word that names no page (`cats`,
 * `c++`). A word is an address when it has a scheme, a dot, a port or a slash,
 * or is `localhost`: `example.com`, `my-mac:8080`, `my-mac/`, `[::1]`.
 */
export function isSearch(raw: string): boolean {
  const input = raw.trim();
  if (!input) return false;
  if (/\s/.test(input)) return true;
  if (input.includes("://") || looksLikeHostPort(input) || explicitScheme(input)) return false;
  if (input.startsWith("[") || input.includes("/")) return false;
  const host = bareHost(input.split(/[?#]/)[0] ?? "");
  return host !== "localhost" && !host.includes(".");
}

/**
 * The page to load for what was typed in the address row: the address if it
 * is one, else a search for it. Only the address row searches; an address
 * from anywhere else goes through `normalizeUrl` alone.
 */
export function resolveTyped(raw: string, appHref?: string): Normalized {
  return normalizeUrl(isSearch(raw) ? searchUrl(raw.trim()) : raw, appHref);
}

/** A short label for a tab: `localhost:5173/docs` for `http://localhost:5173/docs`. */
export function shortLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname === "/" ? "" : parsed.pathname;
    return `${parsed.host}${path}`;
  } catch {
    return url;
  }
}

/**
 * What the address row shows while it is not being edited: the host, and the
 * rest of the address (dimmed) unless that is just "/".
 */
export function urlParts(url: string): { host: string; rest: string } {
  try {
    const parsed = new URL(url);
    const rest = `${parsed.pathname === "/" ? "" : parsed.pathname}${parsed.search}${parsed.hash}`;
    return { host: parsed.host, rest };
  } catch {
    return { host: url, rest: "" };
  }
}

/**
 * The page a remembered tab should come back on: its saved address if that is
 * still a full http(s) URL the browser may load, else none (an empty tab).
 */
export function storedUrl(ref: string | undefined, appHref?: string): string {
  if (!ref || !/^https?:\/\//i.test(ref)) return "";
  const checked = normalizeUrl(ref, appHref);
  return checked.ok ? checked.url : "";
}
