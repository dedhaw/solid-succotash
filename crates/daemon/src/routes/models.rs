//! `/api/models`: local models the user runs themselves, per task.
//!
//! - `GET  /api/models/config`: the configuration.
//! - `PUT  /api/models/config`: replace it (validated).
//! - `POST /api/models/transcribe[?language=en]`: raw audio in the body, with
//!   its `Content-Type`; answers `{ text, backend, duration_ms }`.
//! - `POST /api/models/test`: run a built-in sample through a backend.

use axum::{
    body::Bytes,
    extract::{
        rejection::{BytesRejection, JsonRejection},
        DefaultBodyLimit, Query, State,
    },
    http::{header::CONTENT_TYPE, HeaderMap, StatusCode},
    routing::{get, post},
    Json, Router,
};
use serde::Deserialize;
use workspace_core::models::{ModelError, MAX_AUDIO_BYTES};
use workspace_protocol::models::{ModelsConfig, TestRequest, TestResult, Transcript};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/config", get(get_config).put(put_config))
        .route(
            "/transcribe",
            // Audio is far larger than the default 2 MB body limit.
            post(transcribe).layer(DefaultBodyLimit::max(MAX_AUDIO_BYTES)),
        )
        .route("/test", post(test))
}

/// Maps a model failure to a status and the stable `code` clients switch on.
fn failure(error: ModelError) -> ApiFailure {
    let status = match &error {
        ModelError::Core(_) => {
            let ModelError::Core(inner) = error else {
                unreachable!()
            };
            return inner.into();
        }
        ModelError::NotConfigured(_) => StatusCode::CONFLICT,
        ModelError::UnknownBackend(_) => StatusCode::NOT_FOUND,
        ModelError::Invalid(_) => StatusCode::BAD_REQUEST,
        ModelError::TooLarge { .. } => StatusCode::PAYLOAD_TOO_LARGE,
        ModelError::Timeout { .. } => StatusCode::GATEWAY_TIMEOUT,
        ModelError::ProgramNotFound(_)
        | ModelError::CommandFailed { .. }
        | ModelError::Http { .. }
        | ModelError::Unreachable { .. }
        | ModelError::ApiKeyMissing(_)
        | ModelError::Backend(_) => StatusCode::BAD_GATEWAY,
    };
    ApiFailure::new(status, error.code(), error.to_string())
}

/// Turns a body that is not the expected JSON into the daemon's usual error
/// shape instead of axum's plain-text one.
fn body<T>(parsed: Result<Json<T>, JsonRejection>) -> ApiResult<T> {
    match parsed {
        Ok(Json(value)) => Ok(value),
        Err(rejection) if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE => {
            Err(ApiFailure::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                "request is too large",
            ))
        }
        Err(rejection) => Err(ApiFailure::invalid(rejection.body_text())),
    }
}

async fn get_config(State(core): State<AppState>) -> ApiResult<Json<ModelsConfig>> {
    Ok(Json(core.models.config().await?))
}

async fn put_config(
    State(core): State<AppState>,
    parsed: Result<Json<ModelsConfig>, JsonRejection>,
) -> ApiResult<Json<ModelsConfig>> {
    Ok(Json(core.models.set_config(body(parsed)?).await?))
}

#[derive(Debug, Deserialize)]
struct TranscribeQuery {
    language: Option<String>,
}

async fn transcribe(
    State(core): State<AppState>,
    Query(query): Query<TranscribeQuery>,
    headers: HeaderMap,
    body: Result<Bytes, BytesRejection>,
) -> ApiResult<Json<Transcript>> {
    let audio = body.map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiFailure::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                format!("the audio is too large: the limit is {MAX_AUDIO_BYTES} bytes"),
            )
        } else {
            ApiFailure::invalid("the audio could not be read")
        }
    })?;
    let mime = headers
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or("");
    let transcript = core
        .models
        .transcribe(&audio, mime, query.language.as_deref())
        .await
        .map_err(failure)?;
    Ok(Json(transcript))
}

async fn test(
    State(core): State<AppState>,
    parsed: Result<Json<TestRequest>, JsonRejection>,
) -> ApiResult<Json<TestResult>> {
    let request = body(parsed)?;
    Ok(Json(core.models.test(request).await.map_err(failure)?))
}
