//! Wire types for the `terminal` feature.
//!
//! The TypeScript mirror is `apps/desktop/src/features/terminal/types.ts`.
//! The API itself is described in `docs/features/terminal.md`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// One entry of `GET /api/terminal`, and the body returned by `POST /api/terminal`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalInfo {
    pub id: String,
    /// Shown in the terminal tab.
    pub title: String,
    /// Absolute directory the process was started in, on the daemon's machine.
    pub cwd: String,
    /// False once the process has ended. The terminal stays listed (with its
    /// scrollback) until it is removed.
    pub running: bool,
    /// The process's exit code. `None` while running, and `None` when the
    /// process was killed rather than exiting by itself.
    pub exit_code: Option<i32>,
    /// True for the user's own interactive shell (created without `program`),
    /// false for a command something started. Lets a client tell "the user
    /// left their shell" from "a command failed". Absent from daemons older
    /// than this field, which reads as false.
    #[serde(default)]
    pub shell: bool,
}

/// Body of `POST /api/terminal`. Every field is optional: `{}` opens the
/// user's default shell, as a login shell, in the daemon's default directory.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct CreateTerminal {
    /// Directory to start in. Defaults to the home directory of the user the
    /// daemon runs as.
    pub cwd: Option<String>,
    /// Program to run, looked up on `PATH` when it is not a path. Defaults to
    /// the user's shell, started as a login shell.
    pub program: Option<String>,
    /// Arguments for `program`, passed as they are (never through a shell).
    /// Only valid together with `program`.
    pub args: Vec<String>,
    /// Extra environment variables, on top of the daemon's own environment.
    pub env: BTreeMap<String, String>,
    /// Initial size in character cells. Defaults to 80 x 24.
    pub cols: Option<u16>,
    pub rows: Option<u16>,
    /// Tab title. Defaults to the program's name.
    pub title: Option<String>,
}

/// Body of `POST /api/terminal/{id}/resize`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct ResizeTerminal {
    pub cols: u16,
    pub rows: u16,
}

/// A text frame sent by a client on `GET /api/terminal/{id}/ws`.
/// (Binary frames from a client are raw input bytes.)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientMessage {
    Resize { cols: u16, rows: u16 },
}

/// A text frame sent by the daemon on `GET /api/terminal/{id}/ws`.
/// (Binary frames from the daemon are raw output bytes.)
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    /// The process ended. `exit_code` is `None` when it was killed.
    Exit { exit_code: Option<i32> },
    /// The client fell too far behind to be sent everything. The next binary
    /// frame is the whole current scrollback: clear the screen, then carry on
    /// from it.
    Reset,
}

/// Payload of the `terminal` / `created` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalCreated {
    pub id: String,
    pub title: String,
    pub cwd: String,
}

/// Payload of the `terminal` / `exited` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalExited {
    pub id: String,
    /// `None` (JSON `null`) when the process was killed.
    pub exit_code: Option<i32>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_empty_create_body_is_valid() {
        let request: CreateTerminal = serde_json::from_value(json!({})).unwrap();
        assert_eq!(request, CreateTerminal::default());
    }

    #[test]
    fn client_and_server_messages_are_tagged_by_type() {
        let resize: ClientMessage =
            serde_json::from_value(json!({ "type": "resize", "cols": 120, "rows": 40 })).unwrap();
        assert_eq!(
            resize,
            ClientMessage::Resize {
                cols: 120,
                rows: 40
            }
        );
        assert_eq!(
            serde_json::to_value(ServerMessage::Exit { exit_code: None }).unwrap(),
            json!({ "type": "exit", "exit_code": null })
        );
        assert_eq!(
            serde_json::to_value(ServerMessage::Reset).unwrap(),
            json!({ "type": "reset" })
        );
    }

    #[test]
    fn terminal_info_from_an_older_daemon_is_not_a_shell() {
        let info: TerminalInfo = serde_json::from_value(json!({
            "id": "t1", "title": "zsh", "cwd": "/", "running": true, "exit_code": null
        }))
        .unwrap();
        assert!(!info.shell);
    }

    #[test]
    fn exited_payload_keeps_a_null_exit_code() {
        let payload = TerminalExited {
            id: "t1".into(),
            exit_code: None,
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({ "id": "t1", "exit_code": null })
        );
    }
}
