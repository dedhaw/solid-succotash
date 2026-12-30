//! `/api/models`. Slot for the `models` feature, filled in by its pull request.

use axum::Router;

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
}
