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
pub mod data_lock;
pub mod error;
pub mod logging;
pub mod phone;
pub mod routes;
pub mod token_file;

use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::Arc;
use std::time::Duration;

use axum::{extract::Request, middleware, routing::get, Json, Router};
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
    app_with(core, Access::new(token))
}

/// Who may use a daemon, and what it can do for a phone.
pub struct Access {
    token: auth::Token,
    pairing: routes::pair::Pairing,
    phone: Option<phone::Phone>,
}

impl Access {
    /// One token for everybody, which is also the one a phone pairs for.
    pub fn new(token: Option<String>) -> Self {
        let token = auth::Token::new(token);
        Self {
            pairing: routes::pair::Pairing::new(token.clone()),
            token,
            phone: None,
        }
    }

    /// The daemon inside the desktop app: `token` is for the app's own
    /// windows, and a phone pairs for the token that `phone` keeps.
    pub fn embedded(token: String, phone: phone::Phone) -> Self {
        Self {
            token: auth::Token::new(Some(token)),
            pairing: phone.pairing(),
            phone: Some(phone),
        }
    }
}

/// [`app`], for a daemon that has more than one token to its name.
pub fn app_with(core: Arc<Core>, access: Access) -> Router {
    let Access {
        token,
        pairing,
        phone,
    } = access;
    let api = routes::router()
        .merge(routes::pair::router(pairing.clone()))
        .merge(routes::phone::router(phone))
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
        .layer(TraceLayer::new_for_http().make_span_with(
            // Without the query: a WebSocket has its token there.
            |request: &Request| {
                let path = request.uri().path();
                tracing::debug_span!("request", method = %request.method(), path)
            },
        ))
}

/// Serves the application on `listener` until the task is cancelled.
pub async fn serve(
    core: Arc<Core>,
    listener: TcpListener,
    token: Option<String>,
) -> std::io::Result<()> {
    serve_with(core, listener, Access::new(token)).await
}

/// [`serve`], for a daemon that has more than one token to its name.
pub async fn serve_with(
    core: Arc<Core>,
    listener: TcpListener,
    access: Access,
) -> std::io::Result<()> {
    let _awake = KeepAwake::start();
    axum::serve(listener, app_with(core, access)).await
}

/// Keeps the daemon answering when a task gets stuck in a blocking call.
///
/// Of the runtime's threads one at a time waits for the network. When it wakes
/// for a single task, a request on an idle connection say, it runs that task
/// itself and wakes no other thread. If the task then blocks, nobody waits for
/// the network any more: every request hangs, `/health` too, however many
/// threads are idle. A task handed in from outside wakes one of those, and
/// that one takes over the network before it sleeps again.
///
/// This limits the damage of such a call; it is no licence to make one:
/// `crates/core/src/blocking.rs` is for those.
struct KeepAwake(#[allow(dead_code, reason = "dropping it ends the thread")] mpsc::Sender<()>);

/// How long the daemon can go without answering because of one stuck task.
const WAKE_EVERY: Duration = Duration::from_secs(1);

impl KeepAwake {
    fn start() -> Self {
        let (alive, ended) = mpsc::channel::<()>();
        let runtime = tokio::runtime::Handle::current();
        let started = std::thread::Builder::new()
            .name("keep-awake".into())
            .spawn(move || {
                while ended.recv_timeout(WAKE_EVERY) == Err(RecvTimeoutError::Timeout) {
                    runtime.spawn(async {});
                }
            });
        if let Err(error) = started {
            tracing::warn!(%error, "could not start the thread that keeps the daemon awake");
        }
        Self(alive)
    }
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
