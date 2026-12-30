//! `/api/network`: mesh VPN providers, the machines on them, and which of
//! those run Workspace.
//!
//! - `GET  /providers`: every known mesh VPN and its state on this machine.
//! - `GET  /peers?probe=true&port=7433`: machines on the mesh; with `probe`,
//!   whether each online one runs Workspace.
//! - `POST /probe`: ask specific addresses whether they run Workspace.
//! - `GET  /self`: how another device can reach this daemon.

use axum::{
    extract::{Query, State},
    http::{header::HOST, uri::Authority, HeaderMap},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use workspace_protocol::network::{
    PeersResponse, ProbeRequest, ProbeResponse, ProviderStatus, SelfInfo, DEFAULT_DAEMON_PORT,
};

use crate::{ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/providers", get(providers))
        .route("/peers", get(peers))
        .route("/probe", post(probe))
        .route("/self", get(this_machine))
}

async fn providers(State(core): State<AppState>) -> Json<Vec<ProviderStatus>> {
    Json(core.network.providers().await)
}

#[derive(Deserialize)]
struct PeersQuery {
    #[serde(default)]
    probe: bool,
    port: Option<u16>,
}

async fn peers(
    State(core): State<AppState>,
    Query(query): Query<PeersQuery>,
) -> ApiResult<Json<PeersResponse>> {
    Ok(Json(core.network.peers(query.probe, query.port).await?))
}

async fn probe(
    State(core): State<AppState>,
    Json(request): Json<ProbeRequest>,
) -> ApiResult<Json<ProbeResponse>> {
    Ok(Json(core.network.probe(request).await?))
}

/// The daemon does not know which port it was started on, but the client
/// does: it is in the `Host` header of the request it just made.
async fn this_machine(State(core): State<AppState>, headers: HeaderMap) -> Json<SelfInfo> {
    Json(core.network.self_info(port_from_host(&headers)).await)
}

fn port_from_host(headers: &HeaderMap) -> u16 {
    headers
        .get(HOST)
        .and_then(|value| value.to_str().ok())
        .and_then(|host| host.parse::<Authority>().ok())
        .and_then(|authority| authority.port_u16())
        .filter(|port| *port != 0)
        .unwrap_or(DEFAULT_DAEMON_PORT)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn host(value: &str) -> HeaderMap {
        let mut headers = HeaderMap::new();
        headers.insert(HOST, value.parse().unwrap());
        headers
    }

    #[test]
    fn reads_the_port_the_client_used() {
        assert_eq!(port_from_host(&host("100.64.0.2:9000")), 9000);
        assert_eq!(port_from_host(&host("[fd7a::1]:8123")), 8123);
        assert_eq!(port_from_host(&host("box.example.ts.net:7433")), 7433);
    }

    #[test]
    fn falls_back_to_the_default_port() {
        assert_eq!(port_from_host(&HeaderMap::new()), DEFAULT_DAEMON_PORT);
        assert_eq!(port_from_host(&host("box.example")), DEFAULT_DAEMON_PORT);
        assert_eq!(port_from_host(&host("not a host")), DEFAULT_DAEMON_PORT);
    }
}
