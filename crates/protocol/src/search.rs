//! Wire types for the `search` feature: text search over a worktree's files.
//!
//! The TypeScript mirror is `apps/desktop/src/features/search/api.ts`.

use serde::{Deserialize, Serialize};

/// `GET /api/search` query.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SearchQuery {
    /// The absolute path of a worktree on the daemon's machine.
    pub root: String,
    /// The text to look for. Empty finds nothing.
    #[serde(default)]
    pub q: String,
    /// Match upper and lower case exactly. Off by default.
    #[serde(default)]
    pub case: bool,
    /// Read `q` as a regular expression instead of literal text.
    #[serde(default)]
    pub regex: bool,
}

/// One line that matches.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Match {
    /// Relative to the root, `/`-separated.
    pub path: String,
    /// The line's number, from 1.
    pub line: u64,
    /// Where the first match on the line starts, in characters, from 1.
    pub column: u64,
    /// The line without its indentation, shortened around the match when it
    /// is long (an `…` marks each end that was cut).
    pub text: String,
}

/// `GET /api/search` response: at most one match per line, files in name order.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Results {
    pub matches: Vec<Match>,
    /// True when the search stopped early (at the match cap or out of time),
    /// so there may be more matches than these.
    pub truncated: bool,
}
