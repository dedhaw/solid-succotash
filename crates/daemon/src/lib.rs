//! The Workspace daemon as a library, so the desktop app can embed it and
//! tests can drive it without a socket.
//!
//! API shape:
//! - `GET /health`: unauthenticated liveness check.
//! - `POST /pair/claim`: trades a one-time code for the token (`routes::pair`).
//! - `GET /api/events`: WebSocket stream of every [`workspace_protocol::Event`].
//! - `/api/<feature>/...`: one router per feature, in `routes/<feature>.rs`.
//!
//! Everything under `/api` requires the token, as
//! `Authorization: Bearer <token>` or `?token=<token>` (for WebSockets, which
//! cannot set headers from a browser).

pub mod auth;
pub mod error;
pub mod logging;
pub mod routes;
pub mod token_file;

use std::sync::Arc;

use axum::{middleware, routing::get, Json, Router};
use tokio::net::TcpListener;
use tower_http::{cors::CorsLayer, trace::TraceLayer};
use workspace_core::Core;
use workspace_protocol::Health;

pub use error::ApiResult;

/// State shared by every route.
pub type AppState = Arc<Core>;

/// Builds the full HTTP application. `token: None` disables authentication and
/// is for tests only: not even loopback is safe without a token, because any
/// web page the user visits can send requests there.
pub fn app(core: Arc<Core>, token: Option<String>) -> Router {
    let token = auth::Token::new(token);
    let pairing = routes::pair::Pairing::new(token.clone());
    let api = routes::router()
        .merge(routes::pair::router(pairing.clone()))
        // Declared before the auth layer so unknown paths also require the
        // token: an unauthenticated caller cannot probe which routes exist.
        .fallback(not_found)
        .layer(middleware::from_fn_with_state(token, auth::require_token))
        .with_state(core);

    Router::new()
        .route("/health", get(health))
        .nest("/api", api)
        .merge(routes::pair::public(pairing))
        // Authentication is by bearer token, never by cookie, so allowing any
        // origin does not let a web page act with the user's credentials. This
        // relies on there being a token.
        .layer(CorsLayer::permissive())
        .layer(TraceLayer::new_for_http())
}

/// Serves the application on `listener` until the task is cancelled.
pub async fn serve(
    core: Arc<Core>,
    listener: TcpListener,
    token: Option<String>,
) -> std::io::Result<()> {
    axum::serve(listener, app(core, token)).await
}

async fn not_found() -> error::ApiFailure {
    error::ApiFailure::new(
        axum::http::StatusCode::NOT_FOUND,
        "not_found",
        "no such route",
    )
}

async fn health() -> Json<Health> {
    Json(Health {
        name: "workspaced".into(),
        version: env!("CARGO_PKG_VERSION").into(),
    })
}
