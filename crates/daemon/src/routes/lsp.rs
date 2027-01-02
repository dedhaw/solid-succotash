//! `/api/lsp`: language servers for the editor. Documented in
//! `docs/features/lsp.md`.
//!
//! - `GET /servers?root=`: which servers the machine has for a worktree, and
//!   whether the user said they may run in its repository.
//! - `POST /approve`: body `{ root, approved }`, the user's answer.
//! - `GET /ws?root=&server=`: WebSocket. Starts the server and carries its
//!   JSON-RPC messages, one per text frame, without the protocol's headers.
//!   The server ends when the socket closes, and the socket closes when the
//!   server ends.

use axum::{
    extract::{
        rejection::{JsonRejection, QueryRejection},
        ws::{Message, WebSocket, WebSocketUpgrade},
        Query, State,
    },
    http::StatusCode,
    response::Response,
    routing::{get, post},
    Json, Router,
};
use workspace_core::lsp::{Refused, Session};
use workspace_protocol::lsp::{Approve, Connect, Servers, ServersQuery};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/servers", get(servers))
        .route("/approve", post(approve))
        .route("/ws", get(connect))
}

/// A missing or malformed parameter answers with the same JSON error shape as
/// everything else, instead of axum's plain-text rejection.
fn query<T>(extracted: Result<Query<T>, QueryRejection>) -> Result<T, ApiFailure> {
    match extracted {
        Ok(Query(query)) => Ok(query),
        Err(rejection) => Err(ApiFailure::invalid(rejection.body_text())),
    }
}

async fn servers(
    State(core): State<AppState>,
    extracted: Result<Query<ServersQuery>, QueryRejection>,
) -> ApiResult<Json<Servers>> {
    let ServersQuery { root } = query(extracted)?;
    Ok(Json(core.lsp.servers(&root).await?))
}

async fn approve(
    State(core): State<AppState>,
    body: Result<Json<Approve>, JsonRejection>,
) -> ApiResult<Json<Servers>> {
    let Json(Approve { root, approved }) =
        body.map_err(|rejection| ApiFailure::invalid(rejection.body_text()))?;
    Ok(Json(core.lsp.approve(&root, approved).await?))
}

fn refused(refused: Refused) -> ApiFailure {
    match refused {
        Refused::NotApproved => ApiFailure::new(
            StatusCode::FORBIDDEN,
            "not_approved",
            "language servers have not been allowed to run in this repository",
        ),
        // The message is the command that installs one.
        Refused::NotInstalled(install) => {
            ApiFailure::new(StatusCode::NOT_FOUND, "not_installed", install)
        }
        Refused::TooMany => ApiFailure::new(
            StatusCode::TOO_MANY_REQUESTS,
            "too_many",
            "too many language servers are running",
        ),
        Refused::Failed(error) => error.into(),
    }
}

async fn connect(
    State(core): State<AppState>,
    extracted: Result<Query<Connect>, QueryRejection>,
    upgrade: WebSocketUpgrade,
) -> ApiResult<Response> {
    let Connect { root, server } = query(extracted)?;
    // Started before upgrading, so that a refusal is a plain answer.
    let session = core.lsp.start(&root, &server).await.map_err(refused)?;
    Ok(upgrade.on_upgrade(move |socket| carry(session, socket)))
}

/// Messages both ways until either side ends. Dropping the session ends the
/// server.
async fn carry(mut session: Session, mut socket: WebSocket) {
    loop {
        tokio::select! {
            message = session.recv() => match message {
                Some(message) => {
                    if socket.send(Message::Text(message.into())).await.is_err() {
                        break;
                    }
                }
                // The server ended.
                None => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    if session.send(text.as_str()).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
}
