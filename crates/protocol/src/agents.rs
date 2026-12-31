//! Wire types for the `agents` feature: coding-agent CLIs ("providers") and
//! the sessions started with them.
//!
//! Nothing here ever carries a credential. Sign-in state is a three-way flag
//! derived from the provider's own status command.

use serde::{Deserialize, Serialize};

/// Whether the user is signed in to a provider, as far as its own CLI says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthStatus {
    SignedIn,
    SignedOut,
    /// The CLI has no status command, is not installed, or did not answer.
    Unknown,
}

/// One entry of `GET /api/agents/providers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Provider {
    /// Stable id used in every other call, e.g. `claude`.
    pub id: String,
    /// Human name, e.g. `Claude Code`.
    pub name: String,
    pub installed: bool,
    /// First line of the CLI's version output. Null if unavailable.
    pub version: Option<String>,
    pub auth: AuthStatus,
    /// True when `POST /api/agents/providers/{id}/login` can start a sign-in.
    pub can_login: bool,
    /// True when `POST /api/agents/providers/{id}/logout` can start a sign-out.
    #[serde(default)]
    pub can_logout: bool,
    /// False for providers the user defined in `agents/providers.toml`.
    pub builtin: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Running,
    /// Exited with code 0.
    Finished,
    /// Exited with another code, or was killed (`exit_code` null).
    Failed,
}

/// One agent session. `GET /api/agents/sessions` returns an array of these.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    /// Provider id.
    pub provider: String,
    /// Absolute path of the worktree the agent runs in, on the daemon's machine.
    pub worktree: String,
    /// The terminal the agent runs in; see the `terminal` feature.
    pub terminal_id: String,
    pub title: String,
    pub status: SessionStatus,
    /// Null while running, and when the process was killed.
    pub exit_code: Option<i32>,
    /// Milliseconds since the Unix epoch.
    pub started_at_ms: u64,
}

/// Body of `POST /api/agents/sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartSession {
    pub provider: String,
    pub worktree: String,
    /// Initial prompt handed to the agent. Omit to start it idle.
    #[serde(default)]
    pub prompt: Option<String>,
    /// Shown in lists and on the terminal tab. Defaults to the prompt's first
    /// line, or the provider's name.
    #[serde(default)]
    pub title: Option<String>,
}

/// Response of `POST /api/agents/providers/{id}/login` and `.../logout`: the
/// terminal in which the provider's own sign-in or sign-out command is running.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginStarted {
    pub terminal_id: String,
}

/// Payload of the `agents`/`started` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionStarted {
    pub id: String,
    pub provider: String,
    pub worktree: String,
    pub terminal_id: String,
}

/// Payload of the `agents`/`finished` event. Published for failures too:
/// `exit_code` tells them apart (0 is success, null means killed).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionFinished {
    pub id: String,
    pub provider: String,
    pub worktree: String,
    pub exit_code: Option<i32>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_serialises_in_the_documented_shape() {
        let session = Session {
            id: "s1".into(),
            provider: "claude".into(),
            worktree: "/repo/wt".into(),
            terminal_id: "t1".into(),
            title: "Fix the bug".into(),
            status: SessionStatus::Running,
            exit_code: None,
            started_at_ms: 7,
        };
        assert_eq!(
            serde_json::to_value(&session).unwrap(),
            serde_json::json!({
                "id": "s1",
                "provider": "claude",
                "worktree": "/repo/wt",
                "terminal_id": "t1",
                "title": "Fix the bug",
                "status": "running",
                "exit_code": null,
                "started_at_ms": 7,
            })
        );
    }

    #[test]
    fn a_provider_from_a_daemon_without_sign_out_cannot_sign_out() {
        let provider: Provider = serde_json::from_str(
            r#"{ "id": "claude", "name": "Claude Code", "installed": true,
                 "version": null, "auth": "unknown", "can_login": true, "builtin": true }"#,
        )
        .unwrap();
        assert!(!provider.can_logout);
    }

    #[test]
    fn start_session_needs_only_provider_and_worktree() {
        let body: StartSession =
            serde_json::from_str(r#"{ "provider": "codex", "worktree": "/w" }"#).unwrap();
        assert_eq!(body.prompt, None);
        assert_eq!(body.title, None);
    }

    #[test]
    fn auth_status_uses_snake_case() {
        assert_eq!(
            serde_json::to_string(&AuthStatus::SignedOut).unwrap(),
            r#""signed_out""#
        );
    }
}
