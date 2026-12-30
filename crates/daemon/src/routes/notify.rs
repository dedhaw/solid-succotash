//! `/api/notify`. Slot for the `notify` feature, filled in by its pull request.

use axum::Router;

use crate::AppState;

pub fn router() -> Router<AppState> {
    Router::new()
}
