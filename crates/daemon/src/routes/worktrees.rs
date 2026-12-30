//! `/api/worktrees`. Slot for the `worktrees` feature, filled in by its pull request.

use axum::Router;

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
}
