//! One router per feature, mounted at `/api/<feature>`.
//!
//! A feature pull request edits only its own file here. Handlers take
//! `State<AppState>` and return `ApiResult<Json<T>>`.

pub mod agents;
pub mod changes;
pub mod events;
pub mod fs;
pub mod lsp;
pub mod models;
pub mod network;
pub mod notify;
pub mod pair;
pub mod phone;
pub mod relay;
pub mod search;
pub mod statusline;
pub mod terminal;
pub mod worktrees;

use axum::{routing::get, Router};

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/events", get(events::stream))
        .nest("/worktrees", worktrees::router())
        .nest("/workspaces", worktrees::workspaces())
        .nest("/terminal", terminal::router())
        .nest("/agents", agents::router())
        .nest("/fs", fs::router())
        .nest("/lsp", lsp::router())
        .nest("/network", network::router())
        .nest("/notify", notify::router())
        .nest("/models", models::router())
        .nest("/relay", relay::router())
        .nest("/search", search::router())
        .nest("/changes", changes::router())
        .nest("/statusline", statusline::router())
}
