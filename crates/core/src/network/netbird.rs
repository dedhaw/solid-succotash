//! NetBird, via `netbird status --json`.

use async_trait::async_trait;
use serde::Deserialize;
use workspace_protocol::network::{Peer, ProviderKind, ProviderStatus};

use super::command::{first_line, run_first, CommandOutcome, CommandRunner};
use super::provider::{clean_addresses, sort_peers, MeshProvider, Scan};

const KIND: ProviderKind = ProviderKind::Netbird;
const NAME: &str = "NetBird";
const PROGRAMS: &[&str] = &[
    "netbird",
    "/opt/homebrew/bin/netbird",
    "/usr/local/bin/netbird",
    "/usr/bin/netbird",
];

pub struct NetBird;

#[async_trait]
impl MeshProvider for NetBird {
    fn kind(&self) -> ProviderKind {
        KIND
    }

    fn name(&self) -> &'static str {
        NAME
    }

    async fn scan(&self, runner: &dyn CommandRunner) -> Scan {
        match run_first(runner, PROGRAMS, &["status", "--json"]).await {
            CommandOutcome::NotInstalled => Scan::not_installed(KIND, NAME),
            CommandOutcome::Failed(message) => Scan::stopped(KIND, NAME, message),
            CommandOutcome::Finished { stdout, stderr, .. } => parse(&stdout, &stderr),
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Status {
    #[serde(default)]
    netbird_ip: String,
    #[serde(default)]
    fqdn: String,
    #[serde(default)]
    management: Option<Link>,
    #[serde(default)]
    peers: Option<Peers>,
}

#[derive(Deserialize)]
struct Link {
    #[serde(default)]
    connected: bool,
}

#[derive(Deserialize)]
struct Peers {
    #[serde(default)]
    details: Option<Vec<Detail>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Detail {
    #[serde(default)]
    fqdn: String,
    #[serde(default)]
    netbird_ip: String,
    #[serde(default)]
    status: String,
}

fn short_name(fqdn: &str) -> Option<String> {
    let label = fqdn.trim().split('.').next().unwrap_or_default();
    (!label.is_empty()).then(|| label.to_owned())
}

fn full_name(fqdn: &str) -> Option<String> {
    let fqdn = fqdn.trim().trim_end_matches('.');
    (!fqdn.is_empty()).then(|| fqdn.to_owned())
}

/// Turns the output of `netbird status --json` into a [`Scan`]. When the
/// NetBird service is down or logged out the tool prints plain text instead
/// of JSON; that becomes "installed, not running".
pub(crate) fn parse(stdout: &str, stderr: &str) -> Scan {
    let Ok(status) = serde_json::from_str::<Status>(stdout) else {
        let detail = first_line(stderr)
            .or_else(|| first_line(stdout))
            .unwrap_or_else(|| "The NetBird service is not running.".into());
        return Scan::stopped(KIND, NAME, detail);
    };
    let self_addresses = clean_addresses([&status.netbird_ip]);
    if self_addresses.is_empty() {
        return Scan::stopped(KIND, NAME, "NetBird is installed but not connected.");
    }

    let mut peers: Vec<Peer> = status
        .peers
        .and_then(|peers| peers.details)
        .unwrap_or_default()
        .into_iter()
        .filter_map(|detail| {
            let addresses = clean_addresses([&detail.netbird_ip]);
            let name = short_name(&detail.fqdn).or_else(|| addresses.first().cloned())?;
            Some(Peer {
                provider: KIND,
                name,
                dns_name: full_name(&detail.fqdn),
                addresses,
                online: detail.status.eq_ignore_ascii_case("connected"),
                os: None,
                workspace: None,
            })
        })
        .collect();
    sort_peers(&mut peers);

    let management_up = status.management.is_none_or(|link| link.connected);
    Scan {
        status: ProviderStatus {
            id: KIND,
            name: NAME.into(),
            installed: true,
            running: true,
            detail: (!management_up)
                .then(|| "NetBird cannot reach its management server right now.".to_owned()),
            self_name: short_name(&status.fqdn),
            self_addresses,
        },
        peers,
    }
}

#[cfg(test)]
mod tests {
    use super::super::command::fake::FakeRunner;
    use super::*;

    const RUNNING: &str = include_str!("fixtures/netbird_running.json");

    #[tokio::test]
    async fn lists_this_machine_and_its_peers() {
        let runner = FakeRunner::new().ok("netbird status --json", RUNNING);
        let scan = NetBird.scan(&runner).await;

        assert!(scan.status.installed && scan.status.running);
        assert_eq!(scan.status.detail, None);
        assert_eq!(scan.status.self_name.as_deref(), Some("studio-mac"));
        // The address is reported with its network size, which is dropped.
        assert_eq!(scan.status.self_addresses, ["100.92.10.1"]);

        let names: Vec<_> = scan.peers.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["build-box", "spare-pi"]);
        let build = &scan.peers[0];
        assert_eq!(build.provider, ProviderKind::Netbird);
        assert!(build.online);
        assert_eq!(build.addresses, ["100.92.10.2"]);
        assert_eq!(
            build.dns_name.as_deref(),
            Some("build-box.example.selfhosted")
        );
        assert_eq!(build.os, None);
        assert!(!scan.peers[1].online);
    }

    #[tokio::test]
    async fn a_stopped_service_is_installed_but_not_running() {
        let runner = FakeRunner::new().fails(
            "netbird status --json",
            "Error: status failed: failed to connect to daemon error: context deadline exceeded\n",
        );
        let scan = NetBird.scan(&runner).await;
        assert!(scan.status.installed);
        assert!(!scan.status.running);
        assert!(scan
            .status
            .detail
            .as_deref()
            .unwrap()
            .contains("failed to connect to daemon"));
        assert!(scan.peers.is_empty());
    }

    #[tokio::test]
    async fn logged_out_prints_text_and_is_not_running() {
        let runner = FakeRunner::new().ok(
            "netbird status --json",
            "Daemon status: NeedsLogin\n\nRun UP command to log in with SSO\n",
        );
        let scan = NetBird.scan(&runner).await;
        assert!(scan.status.installed && !scan.status.running);
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("Daemon status: NeedsLogin")
        );
    }

    #[tokio::test]
    async fn missing_cli_is_not_installed() {
        let scan = NetBird.scan(&FakeRunner::new()).await;
        assert!(!scan.status.installed && !scan.status.running);
        assert_eq!(scan.status.detail, None);
    }

    #[test]
    fn json_without_an_address_is_not_connected() {
        let scan = parse(
            r#"{"netbirdIp":"","peers":{"total":0,"connected":0,"details":null}}"#,
            "",
        );
        assert!(scan.status.installed && !scan.status.running);
    }
}
