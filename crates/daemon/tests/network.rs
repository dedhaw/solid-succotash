//! Tests of `/api/network`. Mesh VPN tools are replaced by canned output and
//! every probe stays on the loopback interface.

use std::sync::Arc;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use workspace_core::network::{testing::FakeRunner, Service};
use workspace_core::Core;
use workspace_protocol::network::{
    PeersResponse, ProbeResponse, ProviderKind, ProviderStatus, SelfInfo,
};
use workspace_protocol::ApiError;

const TOKEN: &str = "secret";

/// A daemon whose network service sees the given canned command output.
fn app(runner: FakeRunner) -> (Router, Arc<Core>, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    let mut core = Core::new(tmp.path()).unwrap();
    core.network = Arc::new(Service::with_runner(core.ctx.clone(), Arc::new(runner)));
    let core = Arc::new(core);
    (
        workspace_daemon::app(core.clone(), Some(TOKEN.into())),
        core,
        tmp,
    )
}

/// A real daemon on a loopback port, to be found by probes. Returns its port.
async fn running_daemon() -> (u16, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(tmp.path()).unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    tokio::spawn(workspace_daemon::serve(
        core,
        listener,
        Some("other".into()),
    ));
    (port, tmp)
}

/// An address for this machine that none of the peers below shares.
const ELSEWHERE: &str = "100.64.0.1";

/// Tailscale output whose peers are on 127.0.0.1 and ::1, so probing stays on
/// the loopback interface. `own` is this machine's address.
fn loopback_tailnet(own: &str) -> String {
    json!({
        "BackendState": "Running",
        "Self": { "HostName": "here", "TailscaleIPs": [own], "Online": true },
        "Peer": {
            "k1": { "HostName": "runs-it", "TailscaleIPs": ["127.0.0.1"], "Online": true, "OS": "linux" },
            "k2": { "HostName": "does-not", "TailscaleIPs": ["::1"], "Online": true, "OS": "macOS" },
            "k3": { "HostName": "asleep", "TailscaleIPs": ["127.0.0.1"], "Online": false }
        }
    })
    .to_string()
}

fn get(uri: &str) -> Request<Body> {
    Request::get(uri)
        .header("authorization", format!("Bearer {TOKEN}"))
        .body(Body::empty())
        .unwrap()
}

fn post(uri: &str, body: Value) -> Request<Body> {
    Request::post(uri)
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn send<T: serde::de::DeserializeOwned>(
    app: &Router,
    request: Request<Body>,
) -> (StatusCode, T) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let parsed = serde_json::from_slice(&body)
        .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&body)));
    (status, parsed)
}

#[tokio::test]
async fn network_routes_require_the_token() {
    let (app, _core, _tmp) = app(FakeRunner::new());
    for uri in [
        "/api/network/providers",
        "/api/network/peers",
        "/api/network/self",
    ] {
        let request = Request::get(uri).body(Body::empty()).unwrap();
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
    }
    let request = Request::post("/api/network/probe")
        .header("content-type", "application/json")
        .body(Body::from(r#"{"addresses":["127.0.0.1"]}"#))
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn providers_reports_missing_and_running_tools() {
    let (app, _core, _tmp) = app(FakeRunner::new()
        .ok("tailscale status --json", &loopback_tailnet("127.0.0.1"))
        .fails("netbird status --json", "failed to connect to daemon"));

    let (status, providers): (_, Vec<ProviderStatus>) =
        send(&app, get("/api/network/providers")).await;
    assert_eq!(status, StatusCode::OK);

    let tailscale = &providers[0];
    assert_eq!(tailscale.id, ProviderKind::Tailscale);
    assert!(tailscale.installed && tailscale.running);
    assert_eq!(tailscale.self_addresses, ["127.0.0.1"]);

    let zerotier = &providers[1];
    assert_eq!(zerotier.id, ProviderKind::Zerotier);
    assert!(!zerotier.installed);

    let netbird = &providers[2];
    assert!(netbird.installed && !netbird.running);
    assert_eq!(
        netbird.detail.as_deref(),
        Some("failed to connect to daemon")
    );
}

#[tokio::test]
async fn provider_ids_are_lowercase_on_the_wire() {
    let (app, _core, _tmp) = app(FakeRunner::new());
    let (_, providers): (_, Value) = send(&app, get("/api/network/providers")).await;
    let ids: Vec<_> = providers
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["id"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(ids, ["tailscale", "zerotier", "netbird"]);
}

#[tokio::test]
async fn peers_are_listed_without_probing_by_default() {
    let (app, _core, _tmp) =
        app(FakeRunner::new().ok("tailscale status --json", &loopback_tailnet(ELSEWHERE)));
    let (status, response): (_, PeersResponse) = send(&app, get("/api/network/peers")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(response.providers.len(), 3);
    let names: Vec<_> = response.peers.iter().map(|p| p.name.as_str()).collect();
    assert_eq!(names, ["does-not", "runs-it", "asleep"]);
    assert!(response.peers.iter().all(|peer| peer.workspace.is_none()));
}

#[tokio::test]
async fn peers_with_probe_find_the_ones_running_workspace() {
    let (port, _daemon_tmp) = running_daemon().await;
    let (app, _core, _tmp) =
        app(FakeRunner::new().ok("tailscale status --json", &loopback_tailnet(ELSEWHERE)));

    let uri = format!("/api/network/peers?probe=true&port={port}");
    let (status, response): (_, PeersResponse) = send(&app, get(&uri)).await;
    assert_eq!(status, StatusCode::OK);

    let peer = |name: &str| response.peers.iter().find(|p| p.name == name).unwrap();
    let found = peer("runs-it").workspace.as_ref().unwrap();
    assert!(found.reachable && found.workspace);
    assert_eq!(found.url, format!("http://127.0.0.1:{port}"));
    assert_eq!(found.version.as_deref(), Some(env!("CARGO_PKG_VERSION")));

    // Nothing listens on IPv6 loopback at that port.
    assert!(!peer("does-not").workspace.as_ref().unwrap().workspace);
    // Offline peers are not probed.
    assert!(peer("asleep").workspace.is_none());
}

#[tokio::test]
async fn a_peer_with_this_machines_own_address_is_not_listed() {
    // Here this machine is 127.0.0.1, and so are two of its "peers".
    let (app, _core, _tmp) =
        app(FakeRunner::new().ok("tailscale status --json", &loopback_tailnet("127.0.0.1")));
    let (status, response): (_, PeersResponse) = send(&app, get("/api/network/peers")).await;
    assert_eq!(status, StatusCode::OK);
    let names: Vec<_> = response.peers.iter().map(|p| p.name.as_str()).collect();
    assert_eq!(names, ["does-not"]);
}

#[tokio::test]
async fn probe_checks_the_addresses_it_is_given() {
    let (port, _daemon_tmp) = running_daemon().await;
    let (app, _core, _tmp) = app(FakeRunner::new());

    let body = json!({ "addresses": ["127.0.0.1", "::1"], "port": port });
    let (status, response): (_, ProbeResponse) = send(&app, post("/api/network/probe", body)).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(response.results.len(), 2);
    assert!(response.results[0].workspace);
    assert!(!response.results[1].workspace);
}

#[tokio::test]
async fn probe_rejects_anything_that_is_not_an_address() {
    let (app, _core, _tmp) = app(FakeRunner::new());
    for body in [
        json!({ "addresses": ["http://127.0.0.1/admin"] }),
        json!({ "addresses": ["127.0.0.1:22"] }),
        json!({ "addresses": ["host/../../etc"] }),
        json!({ "addresses": ["127.0.0.1"], "port": 0 }),
        json!({ "addresses": vec!["127.0.0.1"; 65] }),
    ] {
        let (status, error): (_, ApiError) =
            send(&app, post("/api/network/probe", body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error.code, "invalid");
    }

    let (status, _): (_, ApiError) = send(&app, get("/api/network/peers?probe=true&port=0")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn self_uses_the_port_from_the_host_header() {
    let (port, _daemon_tmp) = running_daemon().await;
    let (app, _core, _tmp) =
        app(FakeRunner::new().ok("tailscale status --json", &loopback_tailnet("127.0.0.1")));

    let request = Request::get("/api/network/self")
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("host", format!("some-box.example:{port}"))
        .body(Body::empty())
        .unwrap();
    let (status, info): (_, SelfInfo) = send(&app, request).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!info.hostname.is_empty());
    assert_eq!(info.port, port);
    assert_eq!(info.addresses.len(), 1);
    assert_eq!(info.addresses[0].provider, ProviderKind::Tailscale);
    assert_eq!(info.addresses[0].url, format!("http://127.0.0.1:{port}"));
    // A daemon really is listening there, so the address is usable.
    assert!(info.addresses[0].reachable);
}

#[tokio::test]
async fn self_without_a_mesh_has_no_addresses() {
    let (app, _core, _tmp) = app(FakeRunner::new());
    let (status, info): (_, SelfInfo) = send(&app, get("/api/network/self")).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(info.port, 7433);
    assert!(info.addresses.is_empty());
}
