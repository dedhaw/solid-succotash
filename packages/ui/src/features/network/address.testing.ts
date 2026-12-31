/**
 * What typed addresses must turn into. Run against every way into the shared
 * normaliser (`normaliseUrl` in the Machines panel, `normaliseAddress` on the
 * connect screen) so the two cannot drift apart again.
 */

const IPV6 = "fd7a:115c:a1e0::4438:223f";

/** `[typed, base URL, port a request to it goes to]`. */
export const ACCEPTED: [input: string, url: string, port: number][] = [
  ["host", "http://host:7433", 7433],
  // A typed port wins, even one `URL` hides because it is the scheme's default.
  ["host:80", "http://host", 80],
  ["host:443", "http://host:443", 443],
  ["host:8080", "http://host:8080", 8080],
  ["host:7433/", "http://host:7433", 7433],
  // With a scheme the URL is taken as written.
  ["http://host", "http://host", 80],
  ["https://host", "https://host", 443],
  ["https://host:443", "https://host", 443],
  ["https://host:8443/d/abc/", "https://host:8443/d/abc", 8443],
  ["  100.64.0.2 ", "http://100.64.0.2:7433", 7433],
  ["100.64.0.2:80", "http://100.64.0.2", 80],
  [IPV6, `http://[${IPV6}]:7433`, 7433],
  [`[${IPV6}]`, `http://[${IPV6}]:7433`, 7433],
  [`[${IPV6}]:9000`, `http://[${IPV6}]:9000`, 9000],
  [`[${IPV6}]:80`, `http://[${IPV6}]`, 80],
  [`http://[${IPV6}]:7433`, `http://[${IPV6}]:7433`, 7433],
];

export const REJECTED: string[] = [
  "",
  "   ",
  "not an address",
  "ftp://host",
  "http://",
  "host:notaport",
  "host:99999",
  "1:2:3",
  "http://user:pw@host",
  "host:7433?token=abc",
  "host#token",
];

/** The port a request to `url` is sent to. */
export function effectivePort(url: string): number {
  const parsed = new URL(url);
  return Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
}
