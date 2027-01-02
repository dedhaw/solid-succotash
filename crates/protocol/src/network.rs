//! Wire types for the `network` feature: mesh VPN discovery and finding other
//! machines that run the Workspace daemon.
//!
//! The TypeScript mirror is `packages/ui/src/features/network/types.ts`.

use serde::{Deserialize, Serialize};

/// The port `workspaced` listens on unless told otherwise.
pub const DEFAULT_DAEMON_PORT: u16 = 7433;

/// A mesh VPN the daemon knows how to ask about its peers.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ProviderKind {
    /// Tailscale, and Headscale (which uses the same client).
    Tailscale,
    Zerotier,
    Netbird,
}

/// What one mesh VPN reports about this machine.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderStatus {
    pub id: ProviderKind,
    /// Display name, e.g. "Tailscale".
    pub name: String,
    /// The provider's command-line tool was found on this machine.
    pub installed: bool,
    /// The provider is connected and its addresses are usable.
    pub running: bool,
    /// Plain-language reason when it is installed but not running.
    pub detail: Option<String>,
    /// This machine's name on the mesh, when the provider reports one.
    pub self_name: Option<String>,
    /// This machine's addresses on the mesh. Empty unless `running`.
    pub self_addresses: Vec<String>,
}

/// Another machine on a mesh network.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Peer {
    pub provider: ProviderKind,
    pub name: String,
    /// Fully qualified mesh name, when the provider has one.
    pub dns_name: Option<String>,
    /// Mesh addresses, IPv4 first. May be empty (ZeroTier does not always
    /// tell one member another member's address).
    pub addresses: Vec<String>,
    pub online: bool,
    pub os: Option<String>,
    /// Result of asking this peer whether it runs Workspace. `None` when the
    /// peer was not probed (probing not requested, offline, or no address).
    pub workspace: Option<ProbeResult>,
}

/// `GET /api/network/peers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PeersResponse {
    pub providers: Vec<ProviderStatus>,
    pub peers: Vec<Peer>,
}

/// Body of `POST /api/network/probe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeRequest {
    /// IP addresses or host names. No scheme, port or path.
    pub addresses: Vec<String>,
    /// Port to try on every address. Defaults to [`DEFAULT_DAEMON_PORT`].
    #[serde(default)]
    pub port: Option<u16>,
}

/// Whether one address answered `GET /health` as a Workspace daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeResult {
    pub address: String,
    pub port: u16,
    /// The base URL a client would connect to, e.g. `http://100.64.0.2:7433`.
    pub url: String,
    /// Something answered HTTP at this address and port.
    pub reachable: bool,
    /// What answered is a Workspace daemon.
    pub workspace: bool,
    /// The daemon's version, when `workspace` is true.
    pub version: Option<String>,
}

/// `POST /api/network/probe` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProbeResponse {
    pub results: Vec<ProbeResult>,
}

/// One address another device could use to reach this machine's daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelfAddress {
    pub provider: ProviderKind,
    pub address: String,
    /// What to type on the other device, e.g. `http://100.64.0.1:7433`.
    pub url: String,
    /// The daemon answers on this address. False usually means it is
    /// listening on loopback only.
    pub reachable: bool,
}

/// `GET` and `PUT /api/network/phone`: whether a phone can reach the daemon
/// inside the desktop app, and where. Its token is not in here.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhoneAccess {
    pub on: bool,
    /// The port it listens on. `None` while it listens nowhere.
    pub port: Option<u16>,
    /// Where it listens on this machine's mesh VPNs, e.g.
    /// `http://100.64.0.1:7433`.
    pub urls: Vec<String>,
    /// Where it listens on this machine itself, for the iPhone simulator.
    pub local_url: Option<String>,
    /// Plain-language reason when it does not listen everywhere it should.
    pub problem: Option<String>,
}

/// Body of `PUT /api/network/phone`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PhoneAccessChange {
    pub on: bool,
}

/// `GET /api/network/self`: how to reach the daemon answering the request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SelfInfo {
    pub hostname: String,
    /// The port the daemon is reached on.
    pub port: u16,
    pub addresses: Vec<SelfAddress>,
}
