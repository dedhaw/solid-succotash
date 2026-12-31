//! `/api/agents`: agent providers and sessions. See `docs/features/agents.md`.

use axum::{
    extract::{rejection::JsonRejection, Path, State},
    http::StatusCode,
    routing::{delete, get, post},
    Json, Router,
};
use workspace_protocol::agents::{LoginStarted, Provider, Session, StartSession};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/providers", get(providers))
        .route("/providers/{id}/login", post(login))
        .route("/providers/{id}/logout", post(logout))
        .route("/sessions", get(sessions).post(start))
        .route("/sessions/{id}", delete(forget))
}

async fn providers(State(core): State<AppState>) -> Json<Vec<Provider>> {
    Json(core.agents.providers().await)
}

async fn login(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<LoginStarted>> {
    Ok(Json(core.agents.login(&id).await?))
}

async fn logout(
    State(core): State<AppState>,
    Path(id): Path<String>,
) -> ApiResult<Json<LoginStarted>> {
    Ok(Json(core.agents.logout(&id).await?))
}

async fn sessions(State(core): State<AppState>) -> Json<Vec<Session>> {
    Json(core.agents.sessions().await)
}

async fn start(
    State(core): State<AppState>,
    body: Result<Json<StartSession>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<Session>)> {
    // Answer a malformed body in the same JSON error shape as everything else.
    let Json(request) = body.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok((StatusCode::CREATED, Json(core.agents.start(request).await?)))
}

async fn forget(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.agents.forget(&id).await?;
    Ok(StatusCode::NO_CONTENT)
}
