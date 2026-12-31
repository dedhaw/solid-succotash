//! Wire types for the `statusline` feature (`/api/statusline`): the output
//! of the user's own Claude Code status line command, as text and as parsed
//! pieces a client can draw as pills.
//!
//! The TypeScript mirror is `apps/desktop/src/features/statusline/api.ts`.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Body of `POST /api/statusline`.
///
/// There is deliberately no command here: the daemon only ever runs the
/// command the user's Claude Code settings name.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct StatusLineRequest {
    /// Absolute path of a worktree of a registered repository. The command
    /// runs in it and is told it is the session's working directory.
    pub worktree: String,
    /// The Claude Code session the status line is for, if the client knows it.
    #[serde(default)]
    pub session_id: Option<String>,
    /// The model in use, if the client knows it.
    #[serde(default)]
    pub model: Option<Model>,
    /// Width to tell the command it has (`COLUMNS`). Defaults to 120.
    #[serde(default)]
    pub columns: Option<u16>,
    /// More of Claude Code's status line input, if the client knows it
    /// (`cost`, `context_window`, `rate_limits`, ...). Merged into the JSON
    /// the command reads; it cannot change which directory or command runs.
    #[serde(default)]
    pub extra: Option<Map<String, Value>>,
}

/// A model as Claude Code describes it to a status line.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Model {
    /// Such as `claude-opus-5-5`.
    #[serde(default)]
    pub id: Option<String>,
    /// Such as `Opus`.
    #[serde(default)]
    pub display_name: Option<String>,
}

/// Which settings file named the command that ran.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    /// The organization's `managed-settings.json`.
    Managed,
    /// `.claude/settings.local.json` of the repository's main checkout.
    Local,
    /// `.claude/settings.json` in the worktree.
    Project,
    /// `settings.json` in the user's Claude Code configuration directory.
    User,
}

/// Why there is nothing, or less than expected, to show.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    /// No settings file names a status line command.
    NotConfigured,
    /// Settings turn the status line off (`disableAllHooks`, or
    /// `allowManagedHooksOnly` without a managed status line).
    Disabled,
    /// Claude Code has not been told to trust this repository, so it would
    /// not run the command either.
    Untrusted,
    /// The command did not finish in time and was stopped.
    TimedOut,
    /// The command could not be started, or exited with an error. Whatever
    /// it printed before that is still returned.
    Failed,
    /// The command ran and printed nothing.
    Empty,
}

/// `POST /api/statusline` response. Always a success when the worktree is
/// valid: a status line that cannot be shown is described by `reason`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StatusLine {
    /// `None` when the command ran, succeeded and printed something.
    pub reason: Option<Reason>,
    /// `reason` in words, for a tooltip or a log.
    pub message: Option<String>,
    /// Which settings file the command came from. `None` when nothing ran.
    pub source: Option<Source>,
    /// What the command printed, with escape sequences removed.
    pub text: String,
    /// What the command printed, untouched (escape sequences included).
    pub raw: String,
    /// The output parsed: one entry per non-blank line.
    pub lines: Vec<Line>,
    /// The command printed more than the daemon keeps; the rest was dropped.
    pub truncated: bool,
    /// `statusLine.refreshInterval` from the settings: how often, in seconds,
    /// the user wants the command re-run. `None` when unset.
    pub refresh_interval: Option<u64>,
}

/// One line of output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Line {
    /// The line without escape sequences, trimmed.
    pub text: String,
    /// The whole line as styled runs; joined, their text is `text`.
    pub spans: Vec<Span>,
    /// The line cut at separators (see `docs/features/statusline.md` for the
    /// rule). A line without separators is one segment equal to the line.
    pub segments: Vec<Segment>,
}

/// A piece of a line between separators.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Segment {
    pub text: String,
    pub spans: Vec<Span>,
}

/// A run of text in one style. Fields that are off are left out of the JSON.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Span {
    pub text: String,
    /// Text colour: one of the sixteen terminal colour names (`red`,
    /// `bright-black`, ...), which the client maps to its own palette, or
    /// `#rrggbb` for an exact colour. Absent for the default colour.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fg: Option<String>,
    /// Background colour, in the same form.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bg: Option<String>,
    #[serde(default, skip_serializing_if = "is_false")]
    pub bold: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub dim: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub italic: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub underline: bool,
    #[serde(default, skip_serializing_if = "is_false")]
    pub strike: bool,
    /// Foreground and background are swapped.
    #[serde(default, skip_serializing_if = "is_false")]
    pub inverse: bool,
    /// Target of a terminal hyperlink (OSC 8). Only `http` and `https`
    /// targets are passed on. It comes from a script's output: show it, do
    /// not open it without the user asking.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
}

fn is_false(value: &bool) -> bool {
    !*value
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_request_needs_only_the_worktree() {
        let request: StatusLineRequest = serde_json::from_str(r#"{ "worktree": "/w" }"#).unwrap();
        assert_eq!(
            request,
            StatusLineRequest {
                worktree: "/w".into(),
                ..Default::default()
            }
        );
    }

    #[test]
    fn a_plain_span_is_just_its_text() {
        let span = Span {
            text: "git".into(),
            ..Default::default()
        };
        assert_eq!(serde_json::to_string(&span).unwrap(), r#"{"text":"git"}"#);
        let styled = Span {
            text: "42%".into(),
            fg: Some("green".into()),
            bold: true,
            ..Default::default()
        };
        assert_eq!(
            serde_json::to_string(&styled).unwrap(),
            r#"{"text":"42%","fg":"green","bold":true}"#
        );
    }

    #[test]
    fn reasons_are_snake_case() {
        assert_eq!(
            serde_json::to_string(&Reason::NotConfigured).unwrap(),
            r#""not_configured""#
        );
    }
}
