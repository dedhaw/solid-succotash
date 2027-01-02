/** Mirror of `crates/protocol/src/network.rs`. */

export const DEFAULT_DAEMON_PORT = 7433;

export type ProviderKind = "tailscale" | "zerotier" | "netbird";

export interface ProviderStatus {
  id: ProviderKind;
  name: string;
  installed: boolean;
  running: boolean;
  detail: string | null;
  self_name: string | null;
  self_addresses: string[];
}

export interface ProbeResult {
  address: string;
  port: number;
  url: string;
  reachable: boolean;
  workspace: boolean;
  version: string | null;
}

export interface Peer {
  provider: ProviderKind;
  name: string;
  dns_name: string | null;
  addresses: string[];
  online: boolean;
  os: string | null;
  workspace: ProbeResult | null;
}

export interface PeersResponse {
  providers: ProviderStatus[];
  peers: Peer[];
}

export interface ProbeRequest {
  addresses: string[];
  port?: number;
}

export interface ProbeResponse {
  results: ProbeResult[];
}

export interface SelfAddress {
  provider: ProviderKind;
  address: string;
  url: string;
  reachable: boolean;
}

export interface SelfInfo {
  hostname: string;
  port: number;
  addresses: SelfAddress[];
}

/** Whether a phone can reach the daemon inside the Mac app, and where. */
export interface PhoneAccess {
  on: boolean;
  port: number | null;
  /** On this machine's mesh VPNs. */
  urls: string[];
  /** On this machine itself, for the iPhone simulator. */
  local_url: string | null;
  problem: string | null;
}

/** Mirror of `crates/protocol/src/pair.rs`. Never log one: `code` is a secret. */
export interface PairCode {
  code: string;
  expires_in_seconds: number;
}

export interface PairStatus {
  waiting: boolean;
}

export interface PairToken {
  token: string;
}
