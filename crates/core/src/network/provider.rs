//! The contract every mesh VPN integration fulfils.

use std::net::IpAddr;

use async_trait::async_trait;
use workspace_protocol::network::{Peer, ProviderKind, ProviderStatus};

use super::command::CommandRunner;

/// What one provider knows right now: its own state and its peers.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scan {
    pub status: ProviderStatus,
    pub peers: Vec<Peer>,
}

impl Scan {
    pub(crate) fn not_installed(id: ProviderKind, name: &str) -> Self {
        Self::down(id, name, false, None)
    }

    /// Installed, but not connected. `detail` says why in plain language.
    pub(crate) fn stopped(id: ProviderKind, name: &str, detail: impl Into<String>) -> Self {
        Self::down(id, name, true, Some(detail.into()))
    }

    fn down(id: ProviderKind, name: &str, installed: bool, detail: Option<String>) -> Self {
        Self {
            status: ProviderStatus {
                id,
                name: name.into(),
                installed,
                running: false,
                detail,
                self_name: None,
                self_addresses: Vec::new(),
            },
            peers: Vec::new(),
        }
    }
}

/// A mesh VPN that can list this machine's addresses and its peers by asking
/// its command-line tool. A missing or stopped tool is reported in the
/// returned [`Scan`], never as an error.
#[async_trait]
pub trait MeshProvider: Send + Sync {
    fn kind(&self) -> ProviderKind;
    fn name(&self) -> &'static str;
    async fn scan(&self, runner: &dyn CommandRunner) -> Scan;
}

/// Drops any `/prefix` suffix, discards anything that is not an IP address,
/// removes duplicates and puts IPv4 first (it is what people expect to type).
pub(crate) fn clean_addresses<I, S>(addresses: I) -> Vec<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<str>,
{
    let mut parsed: Vec<IpAddr> = Vec::new();
    for address in addresses {
        let text = address.as_ref().trim();
        let text = text.split('/').next().unwrap_or(text);
        if let Ok(ip) = text.parse::<IpAddr>() {
            if !parsed.contains(&ip) {
                parsed.push(ip);
            }
        }
    }
    parsed.sort_by_key(|ip| ip.is_ipv6());
    parsed.iter().map(IpAddr::to_string).collect()
}

/// Peers in a stable order: online first, then by name.
pub(crate) fn sort_peers(peers: &mut [Peer]) {
    peers.sort_by(|a, b| {
        b.online
            .cmp(&a.online)
            .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_are_cleaned_and_ipv4_comes_first() {
        let cleaned = clean_addresses([
            "fd7a:115c:a1e0::1/128",
            "100.64.0.1/32",
            "not an address",
            "100.64.0.1",
        ]);
        assert_eq!(cleaned, ["100.64.0.1", "fd7a:115c:a1e0::1"]);
    }
}
