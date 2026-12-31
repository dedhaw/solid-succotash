//! `/api/search`: text search over a worktree's files. Documented in
//! `docs/features/search.md`.
//!
//! - `GET /?root=&q=&case=&regex=`: the lines that match, capped

use axum::{
    extract::{rejection::QueryRejection, Query, State},
    http::StatusCode,
    routing::get,
    Json, Router,
};
use workspace_core::Error;
use workspace_protocol::search::{Results, SearchQuery};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new().route("/", get(search))
}

/// The messages from `core::search` are written to be shown to the user as
/// they are, so they go out without the generic "invalid request:" prefix.
fn fail(error: Error) -> ApiFailure {
    match error {
        Error::Invalid(message) => ApiFailure::invalid(message),
        Error::NotFound(message) => ApiFailure::new(StatusCode::NOT_FOUND, "not_found", message),
        other => other.into(),
    }
}

async fn search(
    State(core): State<AppState>,
    extracted: Result<Query<SearchQuery>, QueryRejection>,
) -> ApiResult<Json<Results>> {
    // A missing or malformed parameter answers with the same JSON error shape
    // as everything else, instead of axum's plain-text rejection.
    let Query(query) = extracted.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok(Json(core.search.search(query).await.map_err(fail)?))
}
