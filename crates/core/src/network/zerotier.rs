//! ZeroTier, via `zerotier-cli -j info | listnetworks | peers`.
//!
//! ZeroTier does not tell one member the managed addresses of the others
//! (only the network controller knows them). Two of its IPv6 schemes derive
//! the address from the network id and the node id, though, so when this
//! machine has such an address its peers' addresses can be computed.

use std::net::Ipv6Addr;

use async_trait::async_trait;
use serde::Deserialize;
use workspace_protocol::network::{Peer, ProviderKind, ProviderStatus};

use super::command::{first_line, run_first, CommandOutcome, CommandRunner};
use super::provider::{clean_addresses, sort_peers, MeshProvider, Scan};

const KIND: ProviderKind = ProviderKind::Zerotier;
const NAME: &str = "ZeroTier";
const PROGRAMS: &[&str] = &[
    "zerotier-cli",
    "/usr/local/bin/zerotier-cli",
    "/opt/homebrew/bin/zerotier-cli",
    "/usr/sbin/zerotier-cli",
];

pub struct ZeroTier;

#[async_trait]
impl MeshProvider for ZeroTier {
    fn kind(&self) -> ProviderKind {
        KIND
    }

    fn name(&self) -> &'static str {
        NAME
    }

    async fn scan(&self, runner: &dyn CommandRunner) -> Scan {
        let info = match json(runner, "info").await {
            Ok(text) => text,
            Err(scan) => return *scan,
        };
        // If the service answered `info`, treat a failure of the other two as
        // "nothing to list" rather than hiding what is known.
        let networks = json(runner, "listnetworks").await.unwrap_or_default();
        let peers = json(runner, "peers").await.unwrap_or_default();
        parse(&info, &networks, &peers)
    }
}

/// Runs one `zerotier-cli -j <what>` and returns its output, or the scan to
/// report when the tool is missing or the service is not answering.
async fn json(runner: &dyn CommandRunner, what: &str) -> Result<String, Box<Scan>> {
    match run_first(runner, PROGRAMS, &["-j", what]).await {
        CommandOutcome::NotInstalled => Err(Box::new(Scan::not_installed(KIND, NAME))),
        CommandOutcome::Failed(message) => Err(Box::new(Scan::stopped(KIND, NAME, message))),
        CommandOutcome::Finished {
            success: true,
            stdout,
            ..
        } => Ok(stdout),
        CommandOutcome::Finished { stdout, stderr, .. } => {
            let detail = first_line(&stderr)
                .or_else(|| first_line(&stdout))
                .unwrap_or_else(|| "The ZeroTier service is not running.".into());
            Err(Box::new(Scan::stopped(KIND, NAME, detail)))
        }
    }
}

#[derive(Deserialize)]
struct Info {
    #[serde(default)]
    address: String,
    #[serde(default)]
    online: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Network {
    #[serde(default)]
    nwid: String,
    #[serde(default)]
    id: String,
    #[serde(default)]
    status: String,
    #[serde(default)]
    assigned_addresses: Vec<String>,
}

#[derive(Deserialize)]
struct ZtPeer {
    #[serde(default)]
    address: String,
    #[serde(default)]
    role: String,
    #[serde(default)]
    paths: Vec<Path>,
}

#[derive(Deserialize)]
struct Path {
    #[serde(default)]
    active: bool,
    #[serde(default)]
    expired: bool,
}

/// A way of deriving a member's IPv6 address from network id and node id.
type Scheme = fn(u64, u64) -> Ipv6Addr;

/// ZeroTier's "RFC4193" scheme: `fd` + network id + `9993` + node id.
pub(crate) fn rfc4193(network: u64, node: u64) -> Ipv6Addr {
    let mut bytes = [0u8; 16];
    bytes[0] = 0xfd;
    bytes[1..9].copy_from_slice(&network.to_be_bytes());
    bytes[9] = 0x99;
    bytes[10] = 0x93;
    bytes[11..16].copy_from_slice(&node.to_be_bytes()[3..]);
    Ipv6Addr::from(bytes)
}

/// ZeroTier's "6PLANE" scheme: `fc` + folded network id + node id + `::1`.
pub(crate) fn sixplane(network: u64, node: u64) -> Ipv6Addr {
    let folded = ((network >> 32) ^ network) as u32;
    let mut bytes = [0u8; 16];
    bytes[0] = 0xfc;
    bytes[1..5].copy_from_slice(&folded.to_be_bytes());
    bytes[5..10].copy_from_slice(&node.to_be_bytes()[3..]);
    bytes[15] = 1;
    Ipv6Addr::from(bytes)
}

fn hex(text: &str, digits: usize) -> Option<u64> {
    (text.len() == digits)
        .then(|| u64::from_str_radix(text, 16).ok())
        .flatten()
}

pub(crate) fn parse(info: &str, networks: &str, peers: &str) -> Scan {
    let Ok(info) = serde_json::from_str::<Info>(info) else {
        return Scan::stopped(
            KIND,
            NAME,
            first_line(info).unwrap_or_else(|| "The ZeroTier service is not running.".into()),
        );
    };
    let networks: Vec<Network> = serde_json::from_str(networks).unwrap_or_default();
    let peers: Vec<ZtPeer> = serde_json::from_str(peers).unwrap_or_default();

    let joined: Vec<&Network> = networks.iter().filter(|n| n.status == "OK").collect();
    let self_addresses = clean_addresses(
        joined
            .iter()
            .flat_map(|network| network.assigned_addresses.iter()),
    );
    if joined.is_empty() {
        let mut scan = Scan::stopped(
            KIND,
            NAME,
            if networks.is_empty() {
                "ZeroTier is running but has not joined a network."
            } else {
                "ZeroTier is waiting for access to its network."
            },
        );
        scan.status.self_name = Some(info.address);
        return scan;
    }

    // The (network, scheme) pairs this machine demonstrably uses.
    let self_node = hex(&info.address, 10);
    let mut derivable: Vec<(u64, Scheme)> = Vec::new();
    for network in &joined {
        let id = if network.nwid.is_empty() {
            &network.id
        } else {
            &network.nwid
        };
        let (Some(network_id), Some(node)) = (hex(id, 16), self_node) else {
            continue;
        };
        for scheme in [rfc4193 as Scheme, sixplane as Scheme] {
            if self_addresses.contains(&scheme(network_id, node).to_string()) {
                derivable.push((network_id, scheme));
            }
        }
    }

    let mut found: Vec<Peer> = peers
        .into_iter()
        .filter(|peer| peer.role == "LEAF" && !peer.address.is_empty())
        .map(|peer| {
            let addresses = hex(&peer.address, 10)
                .map(|node| {
                    derivable
                        .iter()
                        .map(|(network, scheme)| scheme(*network, node).to_string())
                        .collect()
                })
                .unwrap_or_default();
            Peer {
                provider: KIND,
                online: peer.paths.iter().any(|path| path.active && !path.expired),
                name: peer.address,
                dns_name: None,
                addresses,
                os: None,
                workspace: None,
            }
        })
        .collect();
    sort_peers(&mut found);

    Scan {
        status: ProviderStatus {
            id: KIND,
            name: NAME.into(),
            installed: true,
            running: true,
            detail: (!info.online)
                .then(|| "ZeroTier cannot reach its root servers right now.".to_owned()),
            self_name: Some(info.address),
            self_addresses,
        },
        peers: found,
    }
}

#[cfg(test)]
mod tests {
    use super::super::command::fake::FakeRunner;
    use super::*;

    const INFO: &str = include_str!("fixtures/zerotier_info.json");
    const NETWORKS: &str = include_str!("fixtures/zerotier_networks.json");
    const PEERS: &str = include_str!("fixtures/zerotier_peers.json");

    fn running() -> FakeRunner {
        FakeRunner::new()
            .ok("zerotier-cli -j info", INFO)
            .ok("zerotier-cli -j listnetworks", NETWORKS)
            .ok("zerotier-cli -j peers", PEERS)
    }

    #[test]
    fn derives_addresses_the_way_zerotier_does() {
        // Layouts as described in ZeroTier's IPv6 auto-assign documentation.
        assert_eq!(
            rfc4193(0x8056c2e21c000001, 0x1122334455).to_string(),
            "fd80:56c2:e21c:0:199:9311:2233:4455"
        );
        assert_eq!(
            sixplane(0x8056c2e21c000001, 0x1122334455).to_string(),
            "fc9c:56c2:e311:2233:4455::1"
        );
    }

    #[tokio::test]
    async fn lists_this_machine_and_its_peers() {
        let scan = ZeroTier.scan(&running()).await;

        assert!(scan.status.installed && scan.status.running);
        assert_eq!(scan.status.detail, None);
        assert_eq!(scan.status.self_name.as_deref(), Some("1122334455"));
        assert_eq!(
            scan.status.self_addresses,
            ["10.147.20.5", "fd80:56c2:e21c:0:199:9311:2233:4455"]
        );

        // Root servers (PLANET) are not machines the user owns.
        let names: Vec<_> = scan.peers.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["aabbccddee", "0102030405"]);

        // This machine has an RFC4193 address, so its peers' can be derived.
        let online = &scan.peers[0];
        assert!(online.online);
        assert_eq!(online.addresses, ["fd80:56c2:e21c:0:199:93aa:bbcc:ddee"]);
        assert_eq!(online.os, None);
        assert!(!scan.peers[1].online);
    }

    #[tokio::test]
    async fn peers_have_no_address_without_a_derivable_scheme() {
        let networks =
            r#"[{"nwid":"8056c2e21c000001","status":"OK","assignedAddresses":["10.147.20.5/24"]}]"#;
        let runner = FakeRunner::new()
            .ok("zerotier-cli -j info", INFO)
            .ok("zerotier-cli -j listnetworks", networks)
            .ok("zerotier-cli -j peers", PEERS);
        let scan = ZeroTier.scan(&runner).await;
        assert!(scan.status.running);
        assert_eq!(scan.status.self_addresses, ["10.147.20.5"]);
        assert!(scan.peers.iter().all(|peer| peer.addresses.is_empty()));
    }

    #[tokio::test]
    async fn a_stopped_service_is_installed_but_not_running() {
        let runner = FakeRunner::new().fails(
            "zerotier-cli -j info",
            "zerotier-cli: missing port and zerotier-one.port not found in /var/lib/zerotier-one\n",
        );
        let scan = ZeroTier.scan(&runner).await;
        assert!(scan.status.installed);
        assert!(!scan.status.running);
        assert!(scan
            .status
            .detail
            .as_deref()
            .unwrap()
            .starts_with("zerotier-cli: missing port"));
        assert!(scan.peers.is_empty());
        // No point asking for networks and peers once `info` has failed.
        assert_eq!(runner.calls.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn no_joined_network_is_not_running() {
        let runner = FakeRunner::new()
            .ok("zerotier-cli -j info", INFO)
            .ok("zerotier-cli -j listnetworks", "[]")
            .ok("zerotier-cli -j peers", PEERS);
        let scan = ZeroTier.scan(&runner).await;
        assert!(scan.status.installed && !scan.status.running);
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("ZeroTier is running but has not joined a network.")
        );
        assert!(scan.peers.is_empty());
    }

    #[tokio::test]
    async fn missing_cli_is_not_installed() {
        let scan = ZeroTier.scan(&FakeRunner::new()).await;
        assert!(!scan.status.installed && !scan.status.running);
        assert!(scan.peers.is_empty());
    }

    #[tokio::test]
    async fn a_timeout_is_reported_as_the_reason() {
        let runner = FakeRunner::new().outcome(
            "zerotier-cli -j info",
            CommandOutcome::Failed("did not answer in time".into()),
        );
        let scan = ZeroTier.scan(&runner).await;
        assert!(scan.status.installed && !scan.status.running);
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("did not answer in time")
        );
    }

    #[test]
    fn info_that_is_not_json_is_shown_as_the_reason() {
        let scan = parse("\nconnection refused\n", NETWORKS, PEERS);
        assert!(scan.status.installed && !scan.status.running);
        assert_eq!(scan.status.detail.as_deref(), Some("connection refused"));
        assert!(scan.peers.is_empty());

        let silent = parse("", NETWORKS, PEERS);
        assert_eq!(
            silent.status.detail.as_deref(),
            Some("The ZeroTier service is not running.")
        );
    }

    #[test]
    fn a_network_that_has_not_let_this_machine_in_is_not_running() {
        let networks = r#"[{"nwid":"8056c2e21c000001","status":"ACCESS_DENIED",
            "assignedAddresses":["10.147.20.5/24"]}]"#;
        let scan = parse(INFO, networks, PEERS);
        assert!(scan.status.installed && !scan.status.running);
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("ZeroTier is waiting for access to its network.")
        );
        assert_eq!(scan.status.self_name.as_deref(), Some("1122334455"));
        assert!(scan.status.self_addresses.is_empty() && scan.peers.is_empty());
    }

    #[test]
    fn a_network_may_be_named_by_id_and_a_malformed_one_derives_nothing() {
        let network = |id: &str| {
            format!(
                r#"[{{"id":"{id}","status":"OK",
                    "assignedAddresses":["fd80:56c2:e21c:0:199:9311:2233:4455/88"]}}]"#
            )
        };
        let scan = parse(INFO, &network("8056c2e21c000001"), PEERS);
        assert_eq!(
            scan.peers[0].addresses,
            ["fd80:56c2:e21c:0:199:93aa:bbcc:ddee"]
        );

        let scan = parse(INFO, &network("not-a-network-id"), PEERS);
        assert!(scan.status.running);
        assert_eq!(scan.peers.len(), 2);
        assert!(scan.peers.iter().all(|peer| peer.addresses.is_empty()));
    }
}
