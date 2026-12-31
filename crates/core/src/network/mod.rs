//! Mesh VPN discovery (Tailscale / Headscale, ZeroTier, NetBird) and finding
//! other machines that run the Workspace daemon.
//!
//! Each provider is asked through its command-line tool ([`MeshProvider`]).
//! A tool that is missing or stopped is a normal state and shows up in the
//! provider's status, not as an error. Plain WireGuard, or any address the
//! user can reach, needs no provider: the client connects to the address
//! directly, and [`Service::probe`] can check it first.

mod command;
mod netbird;
mod probe;
mod provider;
mod tailscale;
mod zerotier;

use std::net::IpAddr;
use std::sync::Arc;
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use tokio::sync::Mutex;
use workspace_protocol::network::{
    Peer, PeersResponse, ProbeRequest, ProbeResponse, ProviderStatus, SelfAddress, SelfInfo,
    DEFAULT_DAEMON_PORT,
};

pub use command::fake as testing;
pub use command::{CommandOutcome, CommandRunner, SystemRunner};
pub use netbird::NetBird;
pub use probe::{base_url, validate_address, Prober, MAX_ADDRESSES};
pub use provider::{MeshProvider, Scan};
pub use tailscale::Tailscale;
pub use zerotier::ZeroTier;

use crate::{Context, Error, Result};

/// How long one answer from the providers is reused. The UI asks for
/// providers, peers and this machine at the same moment; one scan serves all.
const SCAN_TTL: Duration = Duration::from_secs(3);
const PROBE_TIMEOUT: Duration = Duration::from_millis(1500);
/// What clients call this machine, instead of its host name.
const MACHINE_NAME: &str = "WORKSPACE_MACHINE_NAME";

pub struct Service {
    #[allow(dead_code)]
    ctx: Context,
    runner: Arc<dyn CommandRunner>,
    providers: Vec<Box<dyn MeshProvider>>,
    prober: Prober,
    cache: Mutex<Option<(Instant, Arc<Vec<Scan>>)>>,
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        Self::with_runner(ctx, Arc::new(SystemRunner::default()))
    }

    /// Like [`Service::new`], with command execution replaced. Used by tests.
    pub fn with_runner(ctx: Context, runner: Arc<dyn CommandRunner>) -> Self {
        Self {
            ctx,
            runner,
            providers: vec![Box::new(Tailscale), Box::new(ZeroTier), Box::new(NetBird)],
            prober: Prober::new(PROBE_TIMEOUT),
            cache: Mutex::new(None),
        }
    }

    /// Asks every provider, in parallel. The lock is held while scanning so
    /// that simultaneous callers share one run of the command-line tools.
    async fn scan(&self) -> Arc<Vec<Scan>> {
        let mut cache = self.cache.lock().await;
        if let Some((at, scans)) = cache.as_ref() {
            if at.elapsed() < SCAN_TTL {
                return scans.clone();
            }
        }
        let scans = Arc::new(
            join_all(
                self.providers
                    .iter()
                    .map(|provider| provider.scan(self.runner.as_ref())),
            )
            .await,
        );
        *cache = Some((Instant::now(), scans.clone()));
        scans
    }

    /// Every known mesh VPN and its state on this machine.
    pub async fn providers(&self) -> Vec<ProviderStatus> {
        self.scan()
            .await
            .iter()
            .map(|scan| scan.status.clone())
            .collect()
    }

    /// Other machines on this machine's mesh networks. With `probe`, each online
    /// peer with an address is also asked whether it runs Workspace on
    /// `port` (default 7433).
    pub async fn peers(&self, probe: bool, port: Option<u16>) -> Result<PeersResponse> {
        let port = checked_port(port)?;
        let scans = self.scan().await;
        let providers = scans.iter().map(|scan| scan.status.clone()).collect();
        let mut peers = other_machines(&scans);

        if probe {
            let targets: Vec<(usize, String)> = peers
                .iter()
                .enumerate()
                .filter(|(_, peer)| peer.online)
                .filter_map(|(index, peer)| Some((index, peer.addresses.first()?.clone())))
                .take(MAX_ADDRESSES)
                .collect();
            let addresses = targets.iter().map(|(_, address)| address.clone()).collect();
            let results = self.prober.probe_all(addresses, port).await;
            for ((index, _), result) in targets.into_iter().zip(results) {
                peers[index].workspace = Some(result);
            }
        }
        Ok(PeersResponse { providers, peers })
    }

    /// Asks the given addresses whether they run Workspace.
    pub async fn probe(&self, request: ProbeRequest) -> Result<ProbeResponse> {
        let port = checked_port(request.port)?;
        if request.addresses.len() > MAX_ADDRESSES {
            return Err(Error::Invalid(format!(
                "at most {MAX_ADDRESSES} addresses per request"
            )));
        }
        let addresses = request
            .addresses
            .iter()
            .map(|address| validate_address(address))
            .collect::<Result<Vec<_>>>()?;
        Ok(ProbeResponse {
            results: self.prober.probe_all(addresses, port).await,
        })
    }

    /// How another device can reach this machine's daemon. `port` is the port
    /// the daemon is being reached on; each mesh address is checked to see
    /// whether the daemon really answers there.
    pub async fn self_info(&self, port: u16) -> SelfInfo {
        let scans = self.scan().await;
        let candidates: Vec<_> = scans
            .iter()
            .flat_map(|scan| {
                scan.status
                    .self_addresses
                    .iter()
                    .map(move |address| (scan.status.id, address.clone()))
            })
            .collect();
        let results = self
            .prober
            .probe_all(candidates.iter().map(|(_, a)| a.clone()).collect(), port)
            .await;
        SelfInfo {
            hostname: machine_name(std::env::var(MACHINE_NAME).ok()),
            port,
            addresses: candidates
                .into_iter()
                .zip(results)
                .map(|((provider, address), result)| SelfAddress {
                    provider,
                    address,
                    url: result.url,
                    reachable: result.workspace,
                })
                .collect(),
        }
    }
}

/// The name `given` in the environment, else the machine's host name.
fn machine_name(given: Option<String>) -> String {
    given
        .map(|name| name.trim().to_owned())
        .filter(|name| !name.is_empty())
        .or_else(|| hostname::get().ok()?.into_string().ok())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "this machine".into())
}

/// The peers of every scan, without any that carries one of this machine's
/// own mesh addresses. Providers list this machine separately, so this should
/// drop nothing; it is here so that a tool that does report the machine among
/// its own peers (or two meshes that bridge the same address) can never make
/// the list offer "connect to yourself".
fn other_machines(scans: &[Scan]) -> Vec<Peer> {
    // Compared as addresses where they parse, so `::1` equals `0:0:0:0:0:0:0:1`.
    let parse = |address: &String| address.parse::<IpAddr>().ok();
    let own: Vec<IpAddr> = scans
        .iter()
        .flat_map(|scan| scan.status.self_addresses.iter().filter_map(parse))
        .collect();
    scans
        .iter()
        .flat_map(|scan| scan.peers.iter())
        .filter(|peer| {
            !peer
                .addresses
                .iter()
                .filter_map(parse)
                .any(|address| own.contains(&address))
        })
        .cloned()
        .collect()
}

fn checked_port(port: Option<u16>) -> Result<u16> {
    match port {
        Some(0) => Err(Error::Invalid("port must be between 1 and 65535".into())),
        Some(port) => Ok(port),
        None => Ok(DEFAULT_DAEMON_PORT),
    }
}

#[cfg(test)]
mod tests {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use workspace_protocol::network::ProviderKind;

    use super::command::fake::FakeRunner;
    use super::*;
    use crate::EventBus;

    fn service(runner: FakeRunner) -> (Service, Arc<FakeRunner>, tempfile::TempDir) {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().to_path_buf(),
        };
        let runner = Arc::new(runner);
        (Service::with_runner(ctx, runner.clone()), runner, tmp)
    }

    /// A minimal stand-in for a Workspace daemon's health check.
    async fn fake_daemon() -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let mut request = [0u8; 2048];
                let _ = socket.read(&mut request).await;
                let body = r#"{"name":"workspaced","version":"0.1.0"}"#;
                let response = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = socket.write_all(response.as_bytes()).await;
            }
        });
        port
    }

    /// An address for this machine that none of the loopback peers shares.
    const ELSEWHERE: &str = "100.64.0.1";

    /// Tailscale output whose peers are on 127.0.0.1 and ::1, so probing
    /// stays on the loopback interface. `own` is this machine's address.
    fn loopback_tailnet(own: &str) -> String {
        serde_json::json!({
            "BackendState": "Running",
            "Self": { "HostName": "here", "TailscaleIPs": [own], "Online": true },
            "Peer": {
                "k1": { "HostName": "runs-it", "TailscaleIPs": ["127.0.0.1"], "Online": true, "OS": "linux" },
                "k2": { "HostName": "does-not", "TailscaleIPs": ["::1"], "Online": true },
                "k3": { "HostName": "asleep", "TailscaleIPs": ["127.0.0.1"], "Online": false },
            }
        })
        .to_string()
    }

    #[tokio::test]
    async fn nothing_installed_is_three_quiet_providers() {
        let (service, _, _tmp) = service(FakeRunner::new());
        let providers = service.providers().await;
        assert_eq!(
            providers.iter().map(|p| p.id).collect::<Vec<_>>(),
            [
                ProviderKind::Tailscale,
                ProviderKind::Zerotier,
                ProviderKind::Netbird
            ]
        );
        assert!(providers.iter().all(|p| !p.installed && !p.running));

        let peers = service.peers(true, None).await.unwrap();
        assert!(peers.peers.is_empty());
        assert!(service.self_info(7433).await.addresses.is_empty());
    }

    #[tokio::test]
    async fn peers_from_every_running_provider_are_merged() {
        let runner = FakeRunner::new()
            .ok(
                "tailscale status --json",
                include_str!("fixtures/tailscale_running.json"),
            )
            .ok(
                "netbird status --json",
                include_str!("fixtures/netbird_running.json"),
            );
        let (service, _, _tmp) = service(runner);
        let response = service.peers(false, None).await.unwrap();
        assert_eq!(response.providers.len(), 3);
        assert_eq!(response.peers.len(), 5);
        // Not asked to probe, so nothing was.
        assert!(response.peers.iter().all(|peer| peer.workspace.is_none()));
    }

    #[tokio::test]
    async fn a_peer_with_one_of_this_machines_addresses_is_dropped() {
        // The fixture, with one peer given this machine's IPv6 address (in a
        // longer spelling) next to an address of its own.
        let mut status: serde_json::Value =
            serde_json::from_str(include_str!("fixtures/tailscale_running.json")).unwrap();
        let peers = status["Peer"].as_object_mut().unwrap();
        let twin = peers
            .values_mut()
            .find(|node| node["HostName"] == "build-box")
            .unwrap();
        twin["TailscaleIPs"] = serde_json::json!(["100.64.10.2", "fd7a:115c:a1e0:0::a01"]);

        let runner = FakeRunner::new()
            .ok("tailscale status --json", &status.to_string())
            .ok(
                "netbird status --json",
                include_str!("fixtures/netbird_running.json"),
            );
        let (service, _, _tmp) = service(runner);
        let response = service.peers(false, None).await.unwrap();

        let own: Vec<_> = response
            .providers
            .iter()
            .flat_map(|provider| provider.self_addresses.clone())
            .collect();
        assert!(own.contains(&"fd7a:115c:a1e0::a01".to_owned()));
        // NetBird has a "build-box" of its own, so look at Tailscale's peers.
        let tailscale: Vec<_> = response
            .peers
            .iter()
            .filter(|peer| peer.provider == ProviderKind::Tailscale)
            .map(|peer| peer.name.as_str())
            .collect();
        assert_eq!(tailscale, ["pocket-phone", "old-laptop"]);
        // Everyone else is still there: one peer fewer than the plain fixtures.
        assert_eq!(response.peers.len(), 4);
    }

    #[tokio::test]
    async fn probing_marks_the_peers_that_run_workspace() {
        let port = fake_daemon().await;
        let (service, _, _tmp) =
            service(FakeRunner::new().ok("tailscale status --json", &loopback_tailnet(ELSEWHERE)));

        let response = service.peers(true, Some(port)).await.unwrap();
        let by_name = |name: &str| {
            response
                .peers
                .iter()
                .find(|peer| peer.name == name)
                .unwrap()
                .clone()
        };

        let runs = by_name("runs-it").workspace.unwrap();
        assert!(runs.workspace);
        assert_eq!(runs.version.as_deref(), Some("0.1.0"));
        assert_eq!(runs.url, format!("http://127.0.0.1:{port}"));

        let does_not = by_name("does-not").workspace.unwrap();
        assert!(!does_not.workspace);

        // Offline peers are not asked at all.
        assert_eq!(by_name("asleep").workspace, None);
    }

    #[test]
    fn a_name_given_in_the_environment_replaces_the_host_name() {
        assert_eq!(machine_name(Some(" studio ".into())), "studio");
        let host = machine_name(None);
        assert!(!host.is_empty());
        assert_eq!(machine_name(Some("  ".into())), host);
    }

    #[tokio::test]
    async fn self_info_says_whether_the_daemon_answers_on_each_address() {
        let port = fake_daemon().await;
        let (service, _, _tmp) = service(
            FakeRunner::new().ok("tailscale status --json", &loopback_tailnet("127.0.0.1")),
        );

        let info = service.self_info(port).await;
        assert!(!info.hostname.is_empty());
        assert_eq!(info.port, port);
        assert_eq!(
            info.addresses,
            [SelfAddress {
                provider: ProviderKind::Tailscale,
                address: "127.0.0.1".into(),
                url: format!("http://127.0.0.1:{port}"),
                reachable: true,
            }]
        );

        // Nothing listens on the next port we ask about.
        let closed = {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            listener.local_addr().unwrap().port()
        };
        let info = service.self_info(closed).await;
        assert!(!info.addresses[0].reachable);
    }

    #[tokio::test]
    async fn scans_are_shared_for_a_moment() {
        let (service, runner, _tmp) =
            service(FakeRunner::new().ok("tailscale status --json", &loopback_tailnet(ELSEWHERE)));
        service.providers().await;
        let after_first = runner.calls.lock().unwrap().len();
        service.providers().await;
        service.peers(false, None).await.unwrap();
        assert_eq!(runner.calls.lock().unwrap().len(), after_first);
    }

    #[tokio::test]
    async fn probe_rejects_bad_input() {
        let (service, _, _tmp) = service(FakeRunner::new());
        let request = |addresses: Vec<String>, port| ProbeRequest { addresses, port };

        let bad_address = service
            .probe(request(vec!["http://evil/".into()], None))
            .await;
        assert!(matches!(bad_address, Err(Error::Invalid(_))));

        let bad_port = service
            .probe(request(vec!["127.0.0.1".into()], Some(0)))
            .await;
        assert!(matches!(bad_port, Err(Error::Invalid(_))));

        let too_many = service
            .probe(request(vec!["127.0.0.1".into(); MAX_ADDRESSES + 1], None))
            .await;
        assert!(matches!(too_many, Err(Error::Invalid(_))));

        assert!(service.peers(true, Some(0)).await.is_err());
    }

    #[tokio::test]
    async fn probe_checks_supplied_addresses() {
        let port = fake_daemon().await;
        let (service, _, _tmp) = service(FakeRunner::new());
        let response = service
            .probe(ProbeRequest {
                addresses: vec!["127.0.0.1".into(), "[::1]".into()],
                port: Some(port),
            })
            .await
            .unwrap();
        assert!(response.results[0].workspace);
        assert_eq!(response.results[1].address, "::1");
        assert!(!response.results[1].workspace);
    }

    #[tokio::test]
    async fn every_provider_reports_under_its_own_kind_and_name() {
        let (service, runner, _tmp) = service(FakeRunner::new());
        for provider in &service.providers {
            let status = provider.scan(runner.as_ref()).await.status;
            assert_eq!(status.id, provider.kind());
            assert_eq!(status.name, provider.name());
        }
    }
}
