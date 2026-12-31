//! `/api/statusline`: the user's Claude Code status line for a worktree.
//! Documented in `docs/features/statusline.md`.
//!
//! | Method | Path | |
//! |---|---|---|
//! | `POST` | `/` | run the configured command (`StatusLineRequest`) and return its output (`StatusLine`) |
//!
//! The command comes from the user's Claude Code settings, never from the
//! request. A status line that is not configured, not trusted, slow or
//! failing is still `200`, with `reason` set.

use axum::{
    extract::{rejection::JsonRejection, State},
    routing::post,
    Json, Router,
};
use workspace_protocol::statusline::{StatusLine, StatusLineRequest};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new().route("/", post(run))
}

async fn run(
    State(core): State<AppState>,
    request: Result<Json<StatusLineRequest>, JsonRejection>,
) -> ApiResult<Json<StatusLine>> {
    // A body that does not parse is the caller's mistake, reported in the
    // same JSON shape as every other error.
    let Json(request) = request.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok(Json(core.statusline.run(request).await?))
}
