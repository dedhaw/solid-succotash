//! `/api/relay`: connect this daemon to a relay server so that clients with
//! no VPN can reach it. See `docs/features/relay.md`.
//!
//! - `GET  /api/relay/status`: [`RelayStatus`]
//! - `POST /api/relay/connect`: body [`ConnectRequest`], returns [`RelayStatus`]
//! - `POST /api/relay/disconnect`: returns [`RelayStatus`]

use axum::{
    body::Bytes,
    extract::State,
    http::{header::HOST, HeaderMap},
    routing::{get, post},
    Json, Router,
};
use workspace_protocol::relay::{ConnectRequest, RelayStatus};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/status", get(status))
        .route("/connect", post(connect))
        .route("/disconnect", post(disconnect))
}

async fn status(State(core): State<AppState>) -> Json<RelayStatus> {
    Json(core.relay.status())
}

async fn connect(
    State(core): State<AppState>,
    headers: HeaderMap,
    body: Bytes,
) -> ApiResult<Json<RelayStatus>> {
    // An empty body means "reconnect with the saved settings".
    let request: ConnectRequest = if body.iter().all(u8::is_ascii_whitespace) {
        ConnectRequest::default()
    } else {
        serde_json::from_slice(&body)
            .map_err(|error| ApiFailure::invalid(format!("invalid JSON body: {error}")))?
    };

    // The daemon does not know which port it was started on, but the caller
    // reached it somewhere: unless told otherwise, that is where forwarded
    // requests are replayed.
    let local_url = match request
        .local_url
        .as_deref()
        .map(str::trim)
        .filter(|url| !url.is_empty())
    {
        Some(url) => url.to_string(),
        None => {
            let host = headers
                .get(HOST)
                .and_then(|value| value.to_str().ok())
                .filter(|host| !host.is_empty())
                .ok_or_else(|| {
                    ApiFailure::invalid("local_url is required when the request has no Host header")
                })?;
            format!("http://{host}")
        }
    };

    Ok(Json(core.relay.connect(request, &local_url).await?))
}

async fn disconnect(State(core): State<AppState>) -> Json<RelayStatus> {
    Json(core.relay.disconnect())
}
