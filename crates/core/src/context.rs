use std::path::PathBuf;

use async_trait::async_trait;

use crate::{EventBus, Result};

/// Handed to every service when it is built.
#[derive(Clone)]
pub struct Context {
    pub events: EventBus,
    /// Directory for persisted state. Each service uses `data_dir/<feature>/`.
    pub data_dir: PathBuf,
}

/// A process to start inside a daemon-owned terminal.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SpawnRequest {
    pub cwd: PathBuf,
    pub program: String,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
    /// Shown in the terminal tab.
    pub title: Option<String>,
}

/// Starts processes in terminals. Implemented by `terminal::Service`.
///
/// This is how features that need a process (agents, logins) get one without
/// depending on the terminal module's internals. The returned string is the
/// terminal id; when the process ends the terminal feature publishes
/// `Event { topic: "terminal", kind: "exited", payload: { id, exit_code } }`.
#[async_trait]
pub trait Spawner: Send + Sync {
    async fn spawn(&self, request: SpawnRequest) -> Result<String>;
}
