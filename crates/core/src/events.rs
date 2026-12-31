use std::time::{SystemTime, UNIX_EPOCH};

use serde::Serialize;
use tokio::sync::broadcast;
use workspace_protocol::Event;

/// In-process publish/subscribe. Every service publishes here; the daemon
/// forwards everything to clients over the events WebSocket.
#[derive(Clone)]
pub struct EventBus {
    tx: broadcast::Sender<Event>,
}

impl EventBus {
    pub fn new() -> Self {
        let (tx, _) = broadcast::channel(1024);
        Self { tx }
    }

    /// Publishes an event. Never fails: with no subscribers the event is dropped.
    pub fn publish(&self, topic: &str, kind: &str, payload: impl Serialize) {
        let payload = serde_json::to_value(payload).unwrap_or(serde_json::Value::Null);
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let _ = self.tx.send(Event {
            topic: topic.to_string(),
            kind: kind.to_string(),
            payload,
            ts_ms,
        });
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.tx.subscribe()
    }
}

impl Default for EventBus {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn subscribers_receive_published_events() {
        let bus = EventBus::new();
        let mut rx = bus.subscribe();
        bus.publish("agents", "finished", serde_json::json!({ "id": "a1" }));
        let event = rx.recv().await.unwrap();
        assert_eq!(event.topic, "agents");
        assert_eq!(event.kind, "finished");
        assert_eq!(event.payload["id"], "a1");
        assert!(event.ts_ms > 0);
    }

    #[test]
    fn publishing_without_subscribers_does_not_panic() {
        EventBus::new().publish("x", "y", ());
    }

    #[tokio::test]
    async fn every_clone_of_a_bus_is_the_same_bus() {
        let bus = EventBus::default();
        let mut rx = bus.clone().subscribe();
        bus.clone().publish("fs", "changed", ());
        assert_eq!(rx.recv().await.unwrap().topic, "fs");
        assert!(rx.try_recv().is_err(), "published once, received once");
    }
}
