use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        State,
    },
    response::Response,
};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use tokio::sync::broadcast::error::RecvError;
use tokio::time::{interval, MissedTickBehavior};
use workspace_protocol::Event;

use crate::AppState;

/// How often each client hears from the daemon when nothing happens. A client
/// takes a stream that has been silent for a few of these for dead
/// (`SILENT_CHECKS` in `lib/events.ts`), so do not make it longer.
const HEARTBEAT: Duration = Duration::from_secs(5);

/// Something the daemon says to one client about its connection, not about
/// anything on the bus.
fn to_client(topic: &str, kind: &str, payload: serde_json::Value) -> Event {
    let ts_ms = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0);
    Event {
        topic: topic.into(),
        kind: kind.into(),
        payload,
        ts_ms,
    }
}

/// What a client is sent in place of the events it was too slow to get:
/// `connection` / `lagged` with `{ missed }`, the number of events dropped.
fn lagged(missed: u64) -> Event {
    let payload = serde_json::json!({ "missed": missed });
    to_client("connection", "lagged", payload)
}

/// `GET /api/events`: every bus event as one JSON text frame.
pub async fn stream(State(core): State<AppState>, upgrade: WebSocketUpgrade) -> Response {
    upgrade.on_upgrade(move |socket| forward(core, socket))
}

async fn forward(core: AppState, mut socket: WebSocket) {
    let mut events = core.ctx.events.subscribe();
    // The first one goes out at once: from then on the client knows that this
    // daemon sends them, and what silence means.
    let mut heartbeat = interval(HEARTBEAT);
    heartbeat.set_missed_tick_behavior(MissedTickBehavior::Delay);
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
            // A connection that died without being closed (the machine slept, the
            // network changed) looks open to a browser. Silence tells it.
            _ = heartbeat.tick() => {
                let beat = to_client("heartbeat", "beat", serde_json::json!({}));
                let Ok(json) = serde_json::to_string(&beat) else { continue };
                if socket.send(Message::Text(json.into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => break,
                Some(Ok(_)) => {}
            },
        }
    }
}
