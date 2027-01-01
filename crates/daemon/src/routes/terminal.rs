//! `/api/terminal`: terminals owned by the daemon.
//!
//! - `GET /`: list.
//! - `POST /`: create (body: `CreateTerminal`, every field optional).
//! - `DELETE /{id}`: kill and remove.
//! - `POST /{id}/kill`: end the process, keep the terminal and its scrollback.
//! - `POST /{id}/clear`: forget the output, for every client.
//! - `POST /{id}/resize`: body `{ cols, rows }`.
//! - `GET /{id}/ws`: WebSocket. The daemon sends the scrollback, then live
//!   output, as binary frames, and one text frame `{ "type": "exit",
//!   "exit_code" }` when the process ends. A client that falls too far behind
//!   gets `{ "type": "reset" }` and the scrollback again instead of a gap.
//!   The client sends input as binary frames and `{ "type": "resize", "cols",
//!   "rows" }` as a text frame.
//!
//! Full description: `docs/features/terminal.md`.

use axum::{
    extract::{
        rejection::JsonRejection,
        ws::{Message, WebSocket, WebSocketUpgrade},
        Path, State,
    },
    http::StatusCode,
    response::Response,
    routing::{delete, get, post},
    Json, Router,
};
use workspace_core::terminal::{Attachment, Output};
use workspace_protocol::terminal::{
    ClientMessage, CreateTerminal, ResizeTerminal, ServerMessage, TerminalInfo,
};

use crate::{error::ApiFailure, ApiResult, AppState};

pub fn router() -> Router<AppState> {
    Router::new()
        .route("/", get(list).post(create))
        .route("/{id}", delete(remove))
        .route("/{id}/kill", post(kill))
        .route("/{id}/clear", post(clear))
        .route("/{id}/resize", post(resize))
        .route("/{id}/ws", get(attach))
}

async fn list(State(core): State<AppState>) -> Json<Vec<TerminalInfo>> {
    Json(core.terminal.list())
}

/// A malformed body gets the same JSON error shape as everything else.
fn body<T>(body: Result<Json<T>, JsonRejection>) -> Result<T, ApiFailure> {
    match body {
        Ok(Json(value)) => Ok(value),
        Err(rejection) => Err(ApiFailure::invalid(rejection.body_text())),
    }
}

async fn create(
    State(core): State<AppState>,
    request: Result<Json<CreateTerminal>, JsonRejection>,
) -> ApiResult<(StatusCode, Json<TerminalInfo>)> {
    let request = body(request)?;
    Ok((StatusCode::CREATED, Json(core.terminal.create(request)?)))
}

async fn remove(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.terminal.remove(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Ends the process but keeps the terminal listed, so what it printed can
/// still be read. Answers at once; `terminal` / `exited` follows.
async fn kill(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.terminal.kill(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

/// Attached clients are told to start over from what is left.
async fn clear(State(core): State<AppState>, Path(id): Path<String>) -> ApiResult<StatusCode> {
    core.terminal.clear(&id)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn resize(
    State(core): State<AppState>,
    Path(id): Path<String>,
    size: Result<Json<ResizeTerminal>, JsonRejection>,
) -> ApiResult<StatusCode> {
    let size = body(size)?;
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

fn text_frame(message: ServerMessage) -> Message {
    let json = serde_json::to_string(&message).expect("a server message always serialises");
    Message::Text(json.into())
}

fn exit_frame(exit_code: Option<i32>) -> Message {
    text_frame(ServerMessage::Exit { exit_code })
}

async fn stream(core: AppState, id: String, attachment: Attachment, mut socket: WebSocket) {
    let Attachment {
        process,
        scrollback,
        exit,
        mut output,
    } = attachment;

    let attached = text_frame(ServerMessage::Attached { process });
    if socket.send(attached).await.is_err() {
        return;
    }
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
            // Everything printed since the previous frame, as one frame. While
            // a send is waiting on a slow client nothing queues up for it: the
            // next `recv` hands over whatever has accumulated by then.
            update = output.recv() => {
                let frame = match update {
                    Some(Output::Data(bytes)) => Message::Binary(bytes.into()),
                    // This client fell further behind than the scrollback
                    // reaches, or the terminal was cleared. Tell it to start over from the scrollback, so
                    // it never shows output with a hole in it.
                    Some(Output::Reset(bytes)) => {
                        if socket.send(text_frame(ServerMessage::Reset)).await.is_err() {
                            break;
                        }
                        Message::Binary(bytes.into())
                    }
                    Some(Output::Exited(exit_code)) => exit_frame(exit_code),
                    // The terminal was removed.
                    None => break,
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
