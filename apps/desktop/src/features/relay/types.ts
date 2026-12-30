/** Mirror of `crates/protocol/src/relay.rs` (the daemon API part). */

export type RelayState = "disconnected" | "connecting" | "connected";

/** `GET /api/relay/status`, and the payload of the `relay`/`status` event. */
export interface RelayStatus {
  state: RelayState;
  /** Base URL of the relay, e.g. `https://relay.example.com`. */
  relay_url: string | null;
  machine_id: string | null;
  /** `{relay_url}/m/{machine_id}`: the daemon's base URL for a cloud agent. */
  public_url: string | null;
  /** Where forwarded requests are replayed on the daemon's machine. */
  local_url: string | null;
  /** Name of the environment variable the secret is read from, if any. */
  secret_env: string | null;
  /** True if the daemon already holds a registration secret. */
  has_secret: boolean;
  /** True if the relay is reached over plain HTTP on another machine. */
  insecure: boolean;
  last_error: string | null;
  connected_at_ms: number | null;
}

/** Body of `POST /api/relay/connect`. Omitted fields reuse the last values. */
export interface ConnectRequest {
  relay_url?: string;
  /** Held in the daemon's memory only; never saved. */
  secret?: string;
  secret_env?: string;
  machine_id?: string;
  local_url?: string;
}
