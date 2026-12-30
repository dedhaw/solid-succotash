//! `/api/terminal`: terminals owned by the daemon.
//!
//! - `GET /`: list.
//! - `POST /`: create (body: `CreateTerminal`, every field optional).
//! - `DELETE /{id}`: kill and remove.
//! - `POST /{id}/resize`: body `{ cols, rows }`.
//! - `GET /{id}/ws`: WebSocket. The daemon sends the scrollback, then live
//!   output, as binary frames, and one text frame `{ "type": "exit",
//!   "exit_code" }` when the process ends. The client sends input as binary
//!   frames and `{ "type": "resize", "cols", "rows" }` as a text frame.
//!
//! Full description: `docs/features/terminal.md`.

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::StatusCode,
    response::Response,
    routing::{delete, get, post},
    Json, Router,
};
use tokio::sync::broadcast::error::RecvError;
use workspace_core::terminal::{Attachment, Output};
use workspace_protocol::terminal::{
    ClientMessage, CreateTerminal, ResizeTerminal, ServerMessage, TerminalInfo,
};

use crate::{ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list).post(create))
        .route("/{id}", delete(remove))
        .route("/{id}/resize", post(resize))
        .route("/{id}/ws", get(attach))
}

async fn list(State(core): State<AppState>) -> Json<Vec<TerminalInfo>> {
    Json(core.terminal.list())
}

async fn create(
    State(core): State<AppState>,
    Json(request): Json<CreateTerminal>,
) -> ApiResult<(StatusCode, Json<TerminalInfo>)> {
    Ok((StatusCode::CREATED, Json(core.terminal.create(request)?)))
}

async fn remove(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.terminal.remove(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn resize(
    State(core): State<AppState>,
    Path(id): Path<String>,
    Json(size): Json<ResizeTerminal>,
) -> ApiResult<StatusCode> {
    core.terminal.resize(&id, size.cols, size.rows)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn attach(
    State(core): State<AppState>,
    Path(id): Path<String>,
    upgrade: WebSocketUpgrade,
) -> ApiResult<Response> {
    // Attach before upgrading: an unknown id is a plain 404, and nothing the
    // terminal prints while the upgrade completes is lost.
    let attachment = core.terminal.attach(&id)?;
    Ok(upgrade.on_upgrade(move |socket| stream(core, id, attachment, socket)))
}

fn exit_frame(exit_code: Option<i32>) -> Message {
    let json = serde_json::to_string(&ServerMessage::Exit { exit_code })
        .expect("a server message always serialises");
    Message::Text(json.into())
}

async fn stream(core: AppState, id: String, attachment: Attachment, mut socket: WebSocket) {
    let Attachment {
        scrollback,
        exit,
        mut output,
    } = attachment;

    if !scrollback.is_empty()
        && socket
            .send(Message::Binary(scrollback.into()))
            .await
            .is_err()
    {
        return;
    }
    if let Some(exit_code) = exit {
        if socket.send(exit_frame(exit_code)).await.is_err() {
            return;
        }
    }

    loop {
        tokio::select! {
            chunk = output.recv() => {
                let frame = match chunk {
                    Ok(Output::Data(bytes)) => Message::Binary(bytes.to_vec().into()),
                    Ok(Output::Exited(exit_code)) => exit_frame(exit_code),
                    // A client too slow to keep up misses some output rather
                    // than holding everyone else back.
                    Err(RecvError::Lagged(_)) => continue,
                    // The terminal was removed.
                    Err(RecvError::Closed) => break,
                };
                if socket.send(frame).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Binary(bytes))) => {
                    if core.terminal.write(&id, &bytes).is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Text(text))) => {
                    // Unknown or malformed messages are ignored, so newer
                    // clients can talk to an older daemon.
                    if let Ok(ClientMessage::Resize { cols, rows }) = serde_json::from_str(&text) {
                        let _ = core.terminal.resize(&id, cols, rows);
                    }
                }
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
}
