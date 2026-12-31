//! `/api/changes`: what is uncommitted in a worktree, or everything its
//! branch changed. Documented in
//! `docs/features/changes.md`.
//!
//! | Method | Path | |
//! |---|---|---|
//! | `GET` | `/?worktree=[&against=branch]` | every file that differs from HEAD (or from where the branch began), with line counts (`Changes`) |
//! | `GET` | `/diff?worktree=&path=[&old_path=][&base=]` | the unified diff of one file (`FileDiff`) |
//!
//! `worktree` must be the root of a worktree of a registered repository;
//! anything else is `404 not_found`.

use axum::{
    extract::{rejection::QueryRejection, Query, State},
    routing::get,
    Json, Router,
};
use workspace_protocol::changes::{Changes, ChangesQuery, DiffQuery, FileDiff};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list))
        .route("/diff", get(diff))
}

/// Missing or malformed parameters answer with the same JSON error shape as
/// everything else, instead of axum's plain-text rejection.
fn query<T>(parsed: Result<Query<T>, QueryRejection>) -> ApiResult<T> {
    parsed
        .map(|Query(value)| value)
        .map_err(|rejection| ApiFailure::invalid(rejection.body_text()))
}

async fn list(
    State(core): State<AppState>,
    request: Result<Query<ChangesQuery>, QueryRejection>,
) -> ApiResult<Json<Changes>> {
    let request = query(request)?;
    Ok(Json(
        core.changes
            .list(&request.worktree, request.against)
            .await?,
    ))
}

async fn diff(
    State(core): State<AppState>,
    request: Result<Query<DiffQuery>, QueryRejection>,
) -> ApiResult<Json<FileDiff>> {
    let request = query(request)?;
    Ok(Json(
        core.changes
            .diff(
                &request.worktree,
                &request.path,
                request.old_path.as_deref(),
                request.base.as_deref(),
            )
            .await?,
    ))
}
