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

    /// Starts a process in the terminal `id` again, after that terminal's
    /// process has ended: the terminal keeps its id, its place in the list and
    /// what it showed so far, and the new process prints below that. This is
    /// how a feature continues its work in a terminal that was restored as
    /// ended when the daemon started. If no terminal has this id, one is
    /// started under it. Fails if the terminal's process is still running.
    ///
    /// Not async, so that it can be used while services are being built.
    fn respawn(&self, id: &str, request: SpawnRequest) -> Result<()> {
        let _ = request;
        Err(crate::Error::other(format!(
            "this spawner cannot start terminal {id} again"
        )))
    }

    /// Ends the process of terminal `id`, if it still runs. Its end is
    /// published like any other.
    fn end(&self, id: &str) {
        let _ = id;
    }

    /// Whether the process of terminal `id` has ended, and with which exit
    /// code (`None` within: a signal, or a terminal nobody knows). `None`
    /// while it runs, or when this spawner cannot tell.
    fn ended(&self, id: &str) -> Option<Option<i32>> {
        let _ = id;
        None
    }

    /// When the terminal `id` last printed something or was typed into, in
    /// milliseconds since the Unix epoch. `None` when the terminal is not
    /// known or has done neither since it started.
    fn last_activity_ms(&self, id: &str) -> Option<u64> {
        let _ = id;
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A spawner that can only do what every spawner must.
    struct OnlySpawns;

    #[async_trait]
    impl Spawner for OnlySpawns {
        async fn spawn(&self, _request: SpawnRequest) -> Result<String> {
            Ok("t1".into())
        }
    }

    #[test]
    fn a_spawner_that_cannot_restart_terminals_says_so_and_knows_no_activity() {
        let request = SpawnRequest {
            cwd: "/".into(),
            program: "sh".into(),
            args: Vec::new(),
            env: Vec::new(),
            title: None,
        };
        // An error, not silence: the caller must not believe it was started.
        let error = OnlySpawns.respawn("t7", request).unwrap_err();
        assert!(error.to_string().contains("t7"), "{error}");
        assert_eq!(OnlySpawns.last_activity_ms("t7"), None);
    }
}
