//! Tailscale, and Headscale (a self-hosted control server that uses the same
//! client), via `tailscale status --json`.

use std::collections::BTreeMap;

use async_trait::async_trait;
use serde::Deserialize;
use workspace_protocol::network::{Peer, ProviderKind, ProviderStatus};

use super::command::{first_line, run_first, CommandOutcome, CommandRunner};
use super::provider::{clean_addresses, sort_peers, MeshProvider, Scan};

const KIND: ProviderKind = ProviderKind::Tailscale;
const NAME: &str = "Tailscale";

/// On a Mac the App Store and standalone builds ship the command-line tool
/// inside the app bundle rather than on `PATH`.
/// An app started from the Finder has a minimal `PATH`, so the usual install
/// locations are tried too.
const PROGRAMS: &[&str] = &[
    "tailscale",
    "/opt/homebrew/bin/tailscale",
    "/usr/local/bin/tailscale",
    "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
];

/// Shared exit nodes sold through Tailscale show up as hundreds of peers.
/// They are not the user's machines.
const IGNORED_TAG: &str = "tag:mullvad-exit-node";

pub struct Tailscale;

#[async_trait]
impl MeshProvider for Tailscale {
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
#[serde(rename_all = "PascalCase")]
struct Status {
    #[serde(default)]
    backend_state: String,
    #[serde(default, rename = "Self")]
    this: Option<Node>,
    #[serde(default)]
    peer: Option<BTreeMap<String, Node>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct Node {
    #[serde(default)]
    host_name: String,
    #[serde(default, rename = "DNSName")]
    dns_name: String,
    #[serde(default, rename = "OS")]
    os: String,
    #[serde(default, rename = "TailscaleIPs")]
    tailscale_ips: Option<Vec<String>>,
    #[serde(default)]
    online: bool,
    #[serde(default)]
    tags: Option<Vec<String>>,
}

fn non_empty(text: &str) -> Option<String> {
    let text = text.trim().trim_end_matches('.');
    (!text.is_empty()).then(|| text.to_owned())
}

/// Turns the output of `tailscale status --json` into a [`Scan`]. When the
/// Tailscale service is not running the tool prints an error instead of
/// JSON; that becomes "installed, not running".
pub(crate) fn parse(stdout: &str, stderr: &str) -> Scan {
    let Ok(status) = serde_json::from_str::<Status>(stdout) else {
        let detail = first_line(stderr)
            .or_else(|| first_line(stdout))
            .unwrap_or_else(|| "Tailscale is not running.".into());
        return Scan::stopped(KIND, NAME, detail);
    };
    if status.backend_state != "Running" {
        let detail = match status.backend_state.as_str() {
            "Stopped" => "Tailscale is installed but disconnected.".to_owned(),
            "NeedsLogin" => "Tailscale needs you to log in.".to_owned(),
            "NeedsMachineAuth" => "This machine is waiting for approval on the tailnet.".to_owned(),
            "" => "Tailscale is not running.".to_owned(),
            other => format!("Tailscale is not connected ({other})."),
        };
        return Scan::stopped(KIND, NAME, detail);
    }

    let this = status.this;
    let mut peers: Vec<Peer> = status
        .peer
        .unwrap_or_default()
        .into_values()
        .filter(|node| {
            !node
                .tags
                .as_deref()
                .unwrap_or_default()
                .iter()
                .any(|tag| tag == IGNORED_TAG)
        })
        .filter_map(|node| {
            let addresses = clean_addresses(node.tailscale_ips.unwrap_or_default());
            let dns_name = non_empty(&node.dns_name);
            let name = non_empty(&node.host_name).or_else(|| {
                dns_name
                    .as_deref()
                    .and_then(|dns| dns.split('.').next())
                    .map(str::to_owned)
            })?;
            Some(Peer {
                provider: KIND,
                name,
                dns_name,
                addresses,
                online: node.online,
                os: non_empty(&node.os),
                workspace: None,
            })
        })
        .collect();
    sort_peers(&mut peers);

    Scan {
        status: ProviderStatus {
            id: KIND,
            name: NAME.into(),
            installed: true,
            running: true,
            detail: None,
            self_name: this.as_ref().and_then(|node| non_empty(&node.host_name)),
            self_addresses: clean_addresses(
                this.and_then(|node| node.tailscale_ips).unwrap_or_default(),
            ),
        },
        peers,
    }
}

#[cfg(test)]
mod tests {
    use super::super::command::fake::FakeRunner;
    use super::*;

    const RUNNING: &str = include_str!("fixtures/tailscale_running.json");
    const STOPPED: &str = include_str!("fixtures/tailscale_stopped.json");

    #[tokio::test]
    async fn lists_this_machine_and_its_peers() {
        let runner = FakeRunner::new().ok("tailscale status --json", RUNNING);
        let scan = Tailscale.scan(&runner).await;

        assert!(scan.status.installed && scan.status.running);
        assert_eq!(scan.status.detail, None);
        assert_eq!(scan.status.self_name.as_deref(), Some("studio-mac"));
        assert_eq!(
            scan.status.self_addresses,
            ["100.64.10.1", "fd7a:115c:a1e0::a01"]
        );

        // Online peers first, then by name; the shared exit node is left out.
        let names: Vec<_> = scan.peers.iter().map(|p| p.name.as_str()).collect();
        assert_eq!(names, ["build-box", "pocket-phone", "old-laptop"]);

        let build = &scan.peers[0];
        assert_eq!(build.provider, ProviderKind::Tailscale);
        assert_eq!(build.addresses, ["100.64.10.2", "fd7a:115c:a1e0::a02"]);
        assert_eq!(
            build.dns_name.as_deref(),
            Some("build-box.example-net.ts.net")
        );
        assert_eq!(build.os.as_deref(), Some("linux"));
        assert!(build.online);
        assert_eq!(build.workspace, None);

        assert!(!scan.peers[2].online);
    }

    #[tokio::test]
    async fn disconnected_is_installed_but_not_running() {
        let runner = FakeRunner::new().ok("tailscale status --json", STOPPED);
        let scan = Tailscale.scan(&runner).await;
        assert!(scan.status.installed);
        assert!(!scan.status.running);
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("Tailscale is installed but disconnected.")
        );
        // Addresses and peers of a disconnected tailnet are not usable.
        assert!(scan.status.self_addresses.is_empty());
        assert!(scan.peers.is_empty());
    }

    #[tokio::test]
    async fn a_stopped_service_is_installed_but_not_running() {
        let runner = FakeRunner::new().fails(
            "tailscale status --json",
            "failed to connect to local Tailscale service; is Tailscale running?\n",
        );
        let scan = Tailscale.scan(&runner).await;
        assert!(scan.status.installed);
        assert!(!scan.status.running);
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("failed to connect to local Tailscale service; is Tailscale running?")
        );
    }

    #[tokio::test]
    async fn missing_cli_is_not_installed() {
        let runner = FakeRunner::new();
        let scan = Tailscale.scan(&runner).await;
        assert!(!scan.status.installed);
        assert!(!scan.status.running);
        assert_eq!(scan.status.detail, None);
        assert!(scan.peers.is_empty());
        // The PATH name and every known install location were tried.
        assert_eq!(runner.calls.lock().unwrap().len(), PROGRAMS.len());
    }

    #[tokio::test]
    async fn falls_back_to_the_mac_app_bundle() {
        let runner = FakeRunner::new().ok(
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale status --json",
            RUNNING,
        );
        assert!(Tailscale.scan(&runner).await.status.running);
    }

    #[tokio::test]
    async fn a_timeout_is_reported_as_the_reason() {
        let runner = FakeRunner::new().outcome(
            "tailscale status --json",
            CommandOutcome::Failed("did not answer in time".into()),
        );
        let scan = Tailscale.scan(&runner).await;
        assert!(scan.status.installed && !scan.status.running);
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("did not answer in time")
        );
    }

    #[test]
    fn needs_login_has_its_own_message() {
        let scan = parse(
            r#"{"BackendState":"NeedsLogin","Self":null,"Peer":null}"#,
            "",
        );
        assert_eq!(
            scan.status.detail.as_deref(),
            Some("Tailscale needs you to log in.")
        );
    }

    #[test]
    fn each_way_of_not_being_connected_says_what_to_do() {
        for (state, expected) in [
            (
                "NeedsMachineAuth",
                "This machine is waiting for approval on the tailnet.",
            ),
            ("", "Tailscale is not running."),
            ("Starting", "Tailscale is not connected (Starting)."),
        ] {
            let scan = parse(&format!(r#"{{"BackendState":"{state}"}}"#), "");
            assert!(scan.status.installed && !scan.status.running, "{state:?}");
            assert_eq!(scan.status.detail.as_deref(), Some(expected), "{state:?}");
        }
    }

    #[test]
    fn a_peer_with_no_host_name_goes_by_its_dns_name() {
        let scan = parse(
            r#"{"BackendState":"Running","Peer":{
                "k1":{"HostName":" ","DNSName":"phone.example.ts.net.","Online":true},
                "k2":{"TailscaleIPs":["100.64.0.9"],"Online":true}
            }}"#,
            "",
        );
        // One with neither name cannot be shown as anything, so it is left out.
        assert_eq!(scan.peers.len(), 1);
        assert_eq!(scan.peers[0].name, "phone");
        assert_eq!(
            scan.peers[0].dns_name.as_deref(),
            Some("phone.example.ts.net")
        );
        assert!(scan.peers[0].addresses.is_empty());
    }
}
