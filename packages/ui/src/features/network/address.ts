/**
 * Reading a daemon address the way a person types it.
 *
 * The one place that does this: the Machines panel (`machines.ts`) and the
 * connect screen (`features/mobile/connect.ts`) both go through it, so an
 * address accepted in one is accepted in the other.
 */
import { DEFAULT_DAEMON_PORT } from "./types";

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;

/** `fd7a:115c:a1e0::1` or `::ffff:10.0.0.1`: an IPv6 address with no brackets. */
function isBareIpv6(text: string): boolean {
  return /^[0-9a-f:.]+$/i.test(text) && text.split(":").length > 2;
}

/**
 * True if the typed text names a port. `URL` cannot answer this: it drops a
 * port that is the scheme's default, so `host:80` reads back as no port.
 */
function namesPort(authority: string): boolean {
  // Colons inside the brackets of an IPv6 address are not a port.
  return /:\d+$/.test(authority.replace(/^\[[^\]]*\]/, ""));
}

/**
 * Turns what a person types (`100.64.0.2`, `my-mac:7433`, `fd7a::1`,
 * `https://my-mac.tailnet.ts.net`) into a daemon base URL with no trailing
 * slash, or null if it cannot be one.
 *
 * Without a scheme the address gets `http://`, and the default daemon port
 * unless a port was typed: `my-mac` is `http://my-mac:7433` but `my-mac:80`
 * is `http://my-mac` (port 80). With a scheme the URL is taken as written.
 * A user, password, query or fragment is refused, so a token cannot end up in
 * the address.
 */
export function normaliseDaemonAddress(input: string): string | null {
  const text = input.trim();
  if (!text || /\s/.test(text)) return null;
  const hasScheme = SCHEME.test(text);
  // A bare IPv6 address needs brackets before it can be part of a URL.
  const bare = !hasScheme && isBareIpv6(text) ? `[${text}]` : text;
  let url: URL;
  try {
    url = new URL(hasScheme ? bare : `http://${bare}`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!url.hostname || url.username || url.password || url.search || url.hash) return null;
  if (!hasScheme && !namesPort(bare.split(/[/?#]/)[0] ?? "")) {
    url.port = String(DEFAULT_DAEMON_PORT);
  }
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

/**
 * True if `url` points at the device the app itself runs on (`localhost`,
 * `127.x.x.x`, `[::1]`), as opposed to a machine reached over a network.
 */
export function isLoopbackUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return false;
  }
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(host)
  );
}
