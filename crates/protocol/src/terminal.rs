//! Wire types for the `terminal` feature.
//!
//! The TypeScript mirror is `packages/ui/src/features/terminal/types.ts`.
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
    /// What runs in the terminal's foreground right now, as a few words
    /// (`npm run dev`): the program's name without its folder, then the plain
    /// words after it, three at most. Never the whole command line: the words
    /// stop at the first option, assignment, URL or address, because this is
    /// broadcast and shown (`docs/features/terminal.md`). Absent while the
    /// terminal's own process is in front (a shell waiting at its prompt, or
    /// the command the terminal was started for), once the process has ended,
    /// and where the daemon cannot tell (Windows, another user's process,
    /// older daemons).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    /// Absolute directory the foreground process is in now, which follows
    /// `cd`. After the process has ended, where it last was. Absent where the
    /// daemon cannot tell; `cwd` is then the best there is.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub live_cwd: Option<String>,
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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerMessage {
    /// Always the first frame. `process` names the process in the terminal: it
    /// is another one after the daemon or the terminal was restarted, so a
    /// client knows whether what was typed offline was meant for this one.
    Attached { process: String },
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

/// Payload of the `terminal` / `activity` event: `command` or `live_cwd` of a
/// running terminal changed. Both are the new values, as in [`TerminalInfo`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalActivity {
    pub id: String,
    /// `None` (JSON `null`): nothing but the terminal's own process runs.
    pub command: Option<String>,
    /// `None` (JSON `null`) when the daemon cannot tell.
    pub live_cwd: Option<String>,
}

/// Payload of the `terminal` / `status` event: the agent in a terminal says it
/// is doing something else now. What it says is in its `Session`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalStatus {
    pub id: String,
}

/// Payload of the `terminal` / `exited` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TerminalExited {
    pub id: String,
    /// `None` (JSON `null`) when the process was killed.
    pub exit_code: Option<i32>,
    /// A signal ended it and nobody asked for that here: it crashed, or was
    /// killed from outside. Left out when false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub crashed: bool,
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
        assert_eq!(info.command, None);
        assert_eq!(info.live_cwd, None);
    }

    #[test]
    fn terminal_info_leaves_out_what_it_cannot_tell() {
        let info = TerminalInfo {
            id: "t1".into(),
            title: "zsh".into(),
            cwd: "/".into(),
            running: true,
            exit_code: None,
            shell: true,
            command: None,
            live_cwd: None,
        };
        let value = serde_json::to_value(&info).unwrap();
        assert!(value.get("command").is_none());
        assert!(value.get("live_cwd").is_none());
        let busy = TerminalInfo {
            command: Some("npm run dev".into()),
            live_cwd: Some("/src".into()),
            ..info
        };
        assert_eq!(
            serde_json::to_value(busy).unwrap()["command"],
            json!("npm run dev")
        );
    }

    #[test]
    fn exited_payload_keeps_a_null_exit_code() {
        let payload = TerminalExited {
            id: "t1".into(),
            exit_code: None,
            crashed: false,
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({ "id": "t1", "exit_code": null })
        );
    }
}
