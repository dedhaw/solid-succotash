use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Something that happened in the daemon, broadcast to every connected client
/// on `GET /api/events` (WebSocket).
///
/// `topic` is the feature that published it (`"terminal"`, `"agents"`, ...);
/// `kind` is what happened (`"exited"`, `"finished"`, ...). The contract for
/// each topic is listed in `docs/architecture.md`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Event {
    pub topic: String,
    pub kind: String,
    pub payload: Value,
    /// Milliseconds since the Unix epoch.
    pub ts_ms: u64,
}

/// Body of `GET /health`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Health {
    pub name: String,
    pub version: String,
}

/// Body of every non-2xx response from the daemon.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ApiError {
    /// Stable machine-readable code: `not_found`, `invalid`, `unauthorized`,
    /// `not_implemented`, `internal`.
    pub code: String,
    pub message: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn event_round_trips_through_json() {
        let event = Event {
            topic: "terminal".into(),
            kind: "exited".into(),
            payload: serde_json::json!({ "id": "t1", "exit_code": 0 }),
            ts_ms: 42,
        };
        let json = serde_json::to_string(&event).unwrap();
        assert_eq!(serde_json::from_str::<Event>(&json).unwrap(), event);
    }
}
