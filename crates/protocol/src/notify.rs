//! Wire types for the `notify` feature (`/api/notify`).
//!
//! The TypeScript mirror is `apps/desktop/src/features/notifications/types.ts`.

use serde::{Deserialize, Serialize};

/// How a notification is presented: neutral, good news, or a failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    #[default]
    Info,
    Success,
    Error,
}

/// One entry in the notification history.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Notification {
    pub id: String,
    pub title: String,
    /// May be empty.
    pub body: String,
    pub level: Level,
    /// What raised it: `agents`, `terminal`, `external` or `test`.
    pub source: String,
    /// Id of the agent's provider, for one that `agents` raised.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider: Option<String>,
    /// Milliseconds since the Unix epoch.
    pub ts_ms: u64,
    pub read: bool,
}

/// Payload of the `notify` / `notification` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NotificationEvent {
    pub id: String,
    pub title: String,
    pub body: String,
    pub level: Level,
    pub source: String,
}

impl From<&Notification> for NotificationEvent {
    fn from(n: &Notification) -> Self {
        Self {
            id: n.id.clone(),
            title: n.title.clone(),
            body: n.body.clone(),
            level: n.level,
            source: n.source.clone(),
        }
    }
}

/// Payload of the `notify` / `history` event: the history changed without a
/// new announcement (marked read, cleared, or an entry recorded quietly).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct HistoryEvent {
    /// How many notifications are unread now.
    pub unread: usize,
}

/// Body of `GET /api/notify`: newest first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct History {
    pub notifications: Vec<Notification>,
    pub unread: usize,
}

/// Body of `POST /api/notify`: a notification raised from outside the daemon
/// (a script, a cloud agent).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct NewNotification {
    pub title: String,
    #[serde(default)]
    pub body: String,
    #[serde(default)]
    pub level: Level,
}

/// When a terminal that is not an agent session raises a notification.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TerminalRule {
    /// Never.
    #[default]
    Off,
    /// Only when the process exits with a non-zero code.
    Failures,
    /// Whenever the process exits by itself.
    All,
}

/// Which sources notify. Persisted by the daemon, so it is shared by every
/// device connected to it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Notify when an agent session finishes.
    pub agents: bool,
    pub terminals: TerminalRule,
    /// Clients play a sound with the native notification.
    pub sound: bool,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            agents: true,
            terminals: TerminalRule::Off,
            sound: true,
        }
    }
}

/// Body of `PATCH /api/notify/settings`: only the fields to change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct SettingsPatch {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agents: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminals: Option<TerminalRule>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sound: Option<bool>,
}

/// Body of `POST /api/notify/read`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct MarkedRead {
    pub marked: usize,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levels_and_rules_are_lowercase_on_the_wire() {
        assert_eq!(
            serde_json::to_string(&Level::Success).unwrap(),
            "\"success\""
        );
        assert_eq!(
            serde_json::to_string(&TerminalRule::Failures).unwrap(),
            "\"failures\""
        );
    }

    #[test]
    fn new_notification_needs_only_a_title() {
        let new: NewNotification = serde_json::from_str(r#"{"title":"Done"}"#).unwrap();
        assert_eq!(new.body, "");
        assert_eq!(new.level, Level::Info);
    }

    #[test]
    fn settings_missing_fields_fall_back_to_defaults() {
        let settings: Settings = serde_json::from_str(r#"{"sound":false}"#).unwrap();
        assert_eq!(
            settings,
            Settings {
                sound: false,
                ..Settings::default()
            }
        );
    }

    #[test]
    fn the_history_event_carries_the_unread_count() {
        let value = serde_json::to_value(HistoryEvent { unread: 3 }).unwrap();
        assert_eq!(value, serde_json::json!({ "unread": 3 }));
    }

    #[test]
    fn the_event_payload_has_exactly_the_contract_fields() {
        let notification = Notification {
            id: "n1".into(),
            title: "t".into(),
            body: "b".into(),
            level: Level::Error,
            source: "agents".into(),
            provider: Some("claude".into()),
            ts_ms: 1,
            read: false,
        };
        let value = serde_json::to_value(NotificationEvent::from(&notification)).unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "id": "n1", "title": "t", "body": "b", "level": "error", "source": "agents"
            })
        );
    }
}
