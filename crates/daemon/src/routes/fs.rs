//! `/api/fs`: the editor's file access. Documented in `docs/features/editor.md`.
//!
//! - `GET    /tree?root=&path=&show_ignored=`: one directory level
//! - `GET    /files?root=`: every file under the root that git does not ignore
//! - `GET    /file?root=&path=`: read a text file
//! - `GET    /image?root=&path=`: the bytes of an image file
//! - `PUT    /file`: write a file (`409 conflict` if it changed on disk)
//! - `DELETE /file?root=&path=`: delete a file or folder
//! - `POST   /create`: new empty file or folder
//! - `POST   /rename`: rename or move
//! - `POST   /add?root=&path=&replace=`: add a file to the worktree (raw bytes in
//!   the body; `409 exists` if the name is taken and `replace` is not set)
//! - `POST   /drop?name=`: keep a dropped or pasted file (raw bytes in the
//!   body) and answer with its path on this machine

use axum::{
    body::Bytes,
    extract::{
        rejection::{BytesRejection, JsonRejection, QueryRejection},
        DefaultBodyLimit, Query, State,
    },
    http::{
        header::{CACHE_CONTROL, CONTENT_SECURITY_POLICY, CONTENT_TYPE, X_CONTENT_TYPE_OPTIONS},
        HeaderName, StatusCode,
    },
    routing::{get, post},
    Json, Router,
};
use workspace_core::{
    fs::{AddOutcome, WriteOutcome, MAX_DROP_BYTES, MAX_FILE_BYTES},
    Error,
};
use workspace_protocol::fs::{
    AddQuery, CreateRequest, Dropped, Entry, FileContent, FileList, FileStat, FilesQuery,
    ListQuery, Listing, PathQuery, RenameRequest, WriteRequest,
};

use crate::{error::ApiFailure, ApiResult, AppState};

/// JSON escaping can make a file several times larger on the wire, so the
/// body limit is well above the file cap; core enforces the real limit.
const MAX_BODY_BYTES: usize = MAX_FILE_BYTES as usize * 6 + 64 * 1024;

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/tree", get(tree))
        .route("/files", get(files))
        .route("/file", get(read).put(write).delete(delete))
        .route("/image", get(image))
        .route("/create", post(create))
        .route("/rename", post(rename))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        // After the layer above, so that these routes keep their own limit.
        .route(
            "/add",
            post(add).layer(DefaultBodyLimit::max(MAX_DROP_BYTES)),
        )
        .route(
            "/drop",
            post(drop_file).layer(DefaultBodyLimit::max(MAX_DROP_BYTES)),
        )
}

/// Missing or malformed parameters answer with the same JSON error shape as
/// everything else, instead of axum's plain-text rejection.
fn query<T>(extracted: Result<Query<T>, QueryRejection>) -> ApiResult<T> {
    extracted
        .map(|Query(value)| value)
        .map_err(|rejection| ApiFailure::invalid(rejection.body_text()))
}

fn body<T>(extracted: Result<Json<T>, JsonRejection>) -> ApiResult<T> {
    extracted
        .map(|Json(value)| value)
        .map_err(|rejection| ApiFailure::invalid(rejection.body_text()))
}

/// The messages from `core::fs` are written to be shown to the user as they
/// are, so they go out without the generic "invalid request:" prefix.
fn fail(error: Error) -> ApiFailure {
    match error {
        Error::Invalid(message) => ApiFailure::invalid(message),
        Error::NotFound(message) => ApiFailure::new(StatusCode::NOT_FOUND, "not_found", message),
        other => other.into(),
    }
}

async fn tree(
    State(core): State<AppState>,
    extracted: Result<Query<ListQuery>, QueryRejection>,
) -> ApiResult<Json<Listing>> {
    let query = query(extracted)?;
    Ok(Json(core.fs.list(query).await.map_err(fail)?))
}

async fn files(
    State(core): State<AppState>,
    extracted: Result<Query<FilesQuery>, QueryRejection>,
) -> ApiResult<Json<FileList>> {
    let query = query(extracted)?;
    Ok(Json(core.fs.files(query.root).await.map_err(fail)?))
}

async fn read(
    State(core): State<AppState>,
    extracted: Result<Query<PathQuery>, QueryRejection>,
) -> ApiResult<Json<FileContent>> {
    let query = query(extracted)?;
    Ok(Json(
        core.fs.read(query.root, query.path).await.map_err(fail)?,
    ))
}

/// An image, to be drawn in an `<img>`. The headers keep it an image: the
/// type is not guessed from the bytes, and an SVG opened as a page of its own
/// runs no script and loads nothing.
async fn image(
    State(core): State<AppState>,
    extracted: Result<Query<PathQuery>, QueryRejection>,
) -> ApiResult<([(HeaderName, &'static str); 4], Bytes)> {
    let query = query(extracted)?;
    let file = core.fs.image(query.root, query.path).await.map_err(fail)?;
    Ok((
        [
            (CONTENT_TYPE, file.media_type),
            (X_CONTENT_TYPE_OPTIONS, "nosniff"),
            (
                CONTENT_SECURITY_POLICY,
                "sandbox; default-src 'none'; style-src 'unsafe-inline'",
            ),
            (CACHE_CONTROL, "no-store"),
        ],
        Bytes::from(file.bytes),
    ))
}

async fn write(
    State(core): State<AppState>,
    extracted: Result<Json<WriteRequest>, JsonRejection>,
) -> ApiResult<Json<FileStat>> {
    let request = body(extracted)?;
    let path = request.path.clone();
    match core.fs.write(request).await.map_err(fail)? {
        WriteOutcome::Saved(stat) => Ok(Json(stat)),
        WriteOutcome::Conflict { modified_ms } => Err(ApiFailure::new(
            StatusCode::CONFLICT,
            "conflict",
            match modified_ms {
                Some(_) => format!("{path} changed on disk since it was opened"),
                None => format!("{path} was deleted on disk since it was opened"),
            },
        )),
    }
}

async fn delete(
    State(core): State<AppState>,
    extracted: Result<Query<PathQuery>, QueryRejection>,
) -> ApiResult<StatusCode> {
    let query = query(extracted)?;
    core.fs.delete(query.root, query.path).await.map_err(fail)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn create(
    State(core): State<AppState>,
    extracted: Result<Json<CreateRequest>, JsonRejection>,
) -> ApiResult<Json<Entry>> {
    let request = body(extracted)?;
    Ok(Json(core.fs.create(request).await.map_err(fail)?))
}

async fn rename(
    State(core): State<AppState>,
    extracted: Result<Json<RenameRequest>, JsonRejection>,
) -> ApiResult<Json<Entry>> {
    let request = body(extracted)?;
    Ok(Json(core.fs.rename(request).await.map_err(fail)?))
}

async fn add(
    State(core): State<AppState>,
    extracted: Result<Query<AddQuery>, QueryRejection>,
    body: Result<Bytes, BytesRejection>,
) -> ApiResult<Json<FileStat>> {
    let query = query(extracted)?;
    let path = query.path.clone();
    match core.fs.add(query, raw(body)?).await.map_err(fail)? {
        AddOutcome::Added(stat) => Ok(Json(stat)),
        AddOutcome::Exists => Err(ApiFailure::new(
            StatusCode::CONFLICT,
            "exists",
            format!("{path} already exists"),
        )),
    }
}

/// The bytes of a file sent as the whole body.
fn raw(body: Result<Bytes, BytesRejection>) -> ApiResult<Vec<u8>> {
    body.map(|bytes| bytes.to_vec()).map_err(|rejection| {
        if rejection.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ApiFailure::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "too_large",
                format!(
                    "the file is too large: the limit is {} MB",
                    MAX_DROP_BYTES / (1024 * 1024)
                ),
            )
        } else {
            ApiFailure::invalid("the file could not be read")
        }
    })
}

#[derive(Debug, serde::Deserialize)]
struct DropQuery {
    /// The file's name where it came from. Only its last component is used.
    #[serde(default)]
    name: String,
}

async fn drop_file(
    State(core): State<AppState>,
    extracted: Result<Query<DropQuery>, QueryRejection>,
    body: Result<Bytes, BytesRejection>,
) -> ApiResult<Json<Dropped>> {
    let query = query(extracted)?;
    Ok(Json(
        core.fs
            .save_drop(query.name, raw(body)?)
            .await
            .map_err(fail)?,
    ))
}
