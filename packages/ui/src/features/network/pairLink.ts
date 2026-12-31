/**
 * The link in a pairing QR code: where the daemon is, and a one-time code to
 * trade for its token. `crates/daemon/src/routes/pair.rs` makes the code.
 */
import { normaliseDaemonAddress } from "./address";

export interface PairTarget {
  url: string;
  code: string;
}

export function pairLink({ url, code }: PairTarget): string {
  return `workspace://pair?${new URLSearchParams({ url, code })}`;
}

/** What a link says, or null when it is not a pairing link. Anyone can make one. */
export function readPairLink(text: string): PairTarget | null {
  const query = /^workspace:\/\/pair\/?\?(.*)$/s.exec(text.trim())?.[1];
  if (query === undefined) return null;
  const params = new URLSearchParams(query);
  const url = normaliseDaemonAddress(params.get("url") ?? "");
  const code = params.get("code") ?? "";
  return url && /^[0-9a-f]{32}$/.test(code) ? { url, code } : null;
}
