use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::Response,
};
use std::time::{SystemTime, UNIX_EPOCH};

use tokio::sync::broadcast::error::RecvError;
use workspace_protocol::Event;

use crate::AppState;

/// What a client is sent in place of the events it was too slow to get:
/// `connection` / `lagged` with `{ missed }`, the number of events dropped.
fn lagged(missed: u64) -> Event {
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    Event {
        topic: "connection".into(),
        kind: "lagged".into(),
        payload: serde_json::json!({ "missed": missed }),
        ts_ms,
    }
}

/// `GET /api/events`: every bus event as one JSON text frame.
pub async fn stream(State(core): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |socket| forward(core, socket))
}

async fn forward(core: AppState, mut socket: WebSocket) {
    let mut events = core.ctx.events.subscribe();
    loop {
        tokio::select! {
            event = events.recv() => match event {
                Ok(event) => {
                    let Ok(json) = serde_json::to_string(&event) else { continue };
                    if socket.send(Message::Text(json.into())).await.is_err() {
                        break;
                    }
                }
                // A slow client missed some events. It is told so, once for
                // the whole gap, so it can read again whatever it shows.
                Err(RecvError::Lagged(missed)) => {
                    let Ok(json) = serde_json::to_string(&lagged(missed)) else { continue };
                    if socket.send(Message::Text(json.into())).await.is_err() {
                        break;
                    }
                }
                Err(RecvError::Closed) => break,
            },
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
}
