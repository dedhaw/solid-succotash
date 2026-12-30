//! `/api/fs`. Slot for the `fs` feature, filled in by its pull request.

use axum::Router;

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
}
