//! `/api/notify`: notification history, settings, and a way for scripts and
//! cloud agents to raise a notification. See `docs/features/notifications.md`.

use axum::{
    extract::{rejection::JsonRejection, DefaultBodyLimit, Path, State},
    http::StatusCode,
    routing::{get, post},
    Json, Router,
};
use workspace_protocol::notify::{
    History, MarkedRead, NewNotification, Notification, Settings, SettingsPatch,
};

use crate::{error::ApiFailure, ApiResult, AppState};

/// Titles and bodies are length-limited by the service; this stops a caller
/// from making the daemon buffer far more than that first.
const BODY_LIMIT_BYTES: usize = 32 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(history).post(create).delete(clear))
        .route("/read", post(mark_all_read))
        .route("/{id}/read", post(mark_read))
        .route("/settings", get(settings).patch(update_settings))
        .route("/test", post(send_test))
        .layer(DefaultBodyLimit::max(BODY_LIMIT_BYTES))
}

/// Turns a body that is not the expected JSON into the daemon's usual error
/// shape instead of axum's plain-text one.
fn body<T>(parsed: Result<Json<T>, JsonRejection>) -> ApiResult<T> {
    match parsed {
        Ok(Json(value)) => Ok(value),
        Err(rejection) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            Err(ApiFailure::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "invalid",
                "request is too large",
            ))
        }
        Err(rejection) => Err(ApiFailure::invalid(rejection.body_text())),
    }
}

async fn history(State(core): State<AppState>) -> Json<History> {
    Json(core.notify.history())
}

async fn create(
    State(core): State<AppState>,
    parsed: Result<Json<NewNotification>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Notification>)> {
    let created = core.notify.create(body(parsed)?)?;
    Ok((StatusCode::CREATED, Json(created)))
}

async fn clear(State(core): State<AppState>) -> StatusCode {
    core.notify.clear();
    StatusCode::NO_CONTENT
}

async fn mark_all_read(State(core): State<AppState>) -> Json<MarkedRead> {
    Json(MarkedRead {
        marked: core.notify.mark_all_read(),
    })
}

async fn mark_read(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<Notification>> {
    Ok(Json(core.notify.mark_read(&id)?))
}

async fn settings(State(core): State<AppState>) -> Json<Settings> {
    Json(core.notify.settings())
}

async fn update_settings(
    State(core): State<AppState>,
    parsed: Result<Json<SettingsPatch>, JsonRejection>,
) -> ApiResult<Json<Settings>> {
    Ok(Json(core.notify.update_settings(body(parsed)?)?))
}

async fn send_test(State(core): State<AppState>) -> Json<Notification> {
    Json(core.notify.send_test())
}
