//! Wire types for the `lsp` feature: language servers for the editor.
//!
//! The TypeScript mirror is `packages/ui/src/features/lsp/api.ts`.
//! The API itself is described in `docs/features/lsp.md`.

use serde::{Deserialize, Serialize};

/// `GET /api/lsp/servers` query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServersQuery {
    /// The absolute path of a worktree on the daemon's machine.
    pub root: String,
}

/// `GET /api/lsp/servers`: what could run for a worktree, and whether it may.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Servers {
    /// Id of the registered repository the worktree belongs to.
    pub repo: String,
    /// True once the user said that language servers may run in this
    /// repository. Until then none is started.
    pub approved: bool,
    pub servers: Vec<ServerInfo>,
}

/// One language server the daemon knows how to start.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ServerInfo {
    /// What a client names it by in `GET /api/lsp/ws`: `rust`, `typescript`.
    pub id: String,
    /// The name of the program that was found (`rust-analyzer`), to show.
    /// `None` when the machine has none for this language.
    pub program: Option<String>,
    /// A command that installs one, to show when `program` is `None`.
    pub install: String,
}

/// Body of `POST /api/lsp/approve`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Approve {
    /// A worktree of the repository the answer is for.
    pub root: String,
    /// False takes the approval back. Servers that run are not stopped by it.
    pub approved: bool,
}

/// `GET /api/lsp/ws` query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Connect {
    pub root: String,
    /// A [`ServerInfo::id`].
    pub server: String,
}

/// Payload of the `lsp` / `changed` event: the answer for a repository changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Changed {
    pub repo: String,
    pub approved: bool,
}
