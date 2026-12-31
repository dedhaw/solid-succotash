//! Domain logic for Workspace.
//!
//! Each feature is a module exposing a `Service`. [`Core`] owns one of each.
//! A feature pull request edits only its own module; this file and
//! `context.rs`, `error.rs`, `events.rs` are shared and should not need edits.

mod blocking;
pub mod context;
pub mod error;
pub mod events;
mod path;
mod process;
mod unseen;

pub mod agents;
pub mod changes;
pub mod fs;
pub mod models;
pub mod network;
pub mod notify;
pub mod relay;
pub mod search;
pub mod statusline;
pub mod terminal;
pub mod worktrees;

use std::path::PathBuf;
use std::sync::Arc;

pub use context::{Context, SpawnRequest, Spawner};
pub use error::{Error, Result};
pub use events::EventBus;

/// Everything the daemon knows how to do, one service per feature.
pub struct Core {
    pub ctx: Context,
    pub worktrees: Arc<worktrees::Service>,
    pub terminal: Arc<terminal::Service>,
    pub agents: Arc<agents::Service>,
    pub fs: Arc<fs::Service>,
    pub network: Arc<network::Service>,
    pub notify: Arc<notify::Service>,
    pub models: Arc<models::Service>,
    pub relay: Arc<relay::Service>,
    pub search: Arc<search::Service>,
    pub changes: Arc<changes::Service>,
    pub statusline: Arc<statusline::Service>,
}

impl Core {
    /// Builds every service. `data_dir` is where services persist their state
    /// (config files, session records); it is created if missing.
    ///
    /// Must be called from inside a Tokio runtime: services may spawn tasks.
    pub fn new(data_dir: impl Into<PathBuf>) -> Result<Self> {
        let data_dir = data_dir.into();
        std::fs::create_dir_all(&data_dir)?;
        let ctx = Context {
            events: EventBus::new(),
            data_dir,
        };
        let terminal = Arc::new(terminal::Service::new(ctx.clone()));
        let spawner: Arc<dyn Spawner> = terminal.clone();
        let worktrees = Arc::new(worktrees::Service::new(ctx.clone()));
        worktrees.attach_spawner(spawner.clone());
        let agents = Arc::new(agents::Service::new(ctx.clone(), spawner));
        // Where an agent is, is one of the user's workspaces.
        agents.attach_worktrees(worktrees.clone());
        Ok(Self {
            changes: Arc::new(changes::Service::new(ctx.clone(), worktrees.clone())),
            statusline: Arc::new(statusline::Service::new(ctx.clone(), worktrees.clone())),
            worktrees,
            agents,
            fs: Arc::new(fs::Service::new(ctx.clone())),
            network: Arc::new(network::Service::new(ctx.clone())),
            notify: Arc::new(notify::Service::new(ctx.clone())),
            models: Arc::new(models::Service::new(ctx.clone())),
            relay: Arc::new(relay::Service::new(ctx.clone())),
            search: Arc::new(search::Service::new(ctx.clone())),
            terminal,
            ctx,
        })
    }

    /// Call once, before the daemon goes away. Writes what is still pending
    /// and then stops saving: the processes the daemon owns die with it, and
    /// recording that as their having ended would leave nothing to bring back
    /// the next time it starts.
    pub fn shutdown(&self) {
        self.notify.shutdown();
        self.agents.shutdown();
        self.agents.chat.shutdown();
        self.terminal.shutdown();
    }

    /// Call after [`Core::shutdown`], before the process ends: waits for the
    /// agents of the chats to leave, for a few seconds at most, so that their
    /// commands end with them.
    pub async fn gone(&self) {
        self.agents.chat.gone().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn core_builds_and_creates_its_data_dir() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("nested/data");
        let core = Core::new(&dir).unwrap();
        assert!(dir.is_dir());
        assert_eq!(core.ctx.data_dir, dir);
    }

    #[tokio::test]
    async fn after_shutdown_what_was_running_is_there_at_the_next_start() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("data");
        let core = Core::new(&dir).unwrap();
        let mut events = core.ctx.events.subscribe();
        let created = core
            .terminal
            .create(workspace_protocol::terminal::CreateTerminal {
                cwd: Some(tmp.path().canonicalize().unwrap().to_string_lossy().into()),
                program: Some("/bin/sh".into()),
                args: vec!["-c".into(), "read line".into()],
                ..Default::default()
            })
            .unwrap();

        core.shutdown();
        drop(core);
        // Its process is killed; that is not what gets remembered.
        let exited = async {
            loop {
                let event = events.recv().await.unwrap();
                if event.kind == "exited" && event.payload["id"] == created.id {
                    return;
                }
            }
        };
        tokio::time::timeout(std::time::Duration::from_secs(20), exited)
            .await
            .expect("the process ends with the core");
        let saved: serde_json::Value = serde_json::from_slice(
            &std::fs::read(dir.join(format!("terminal/{}.json", created.id))).unwrap(),
        )
        .unwrap();
        assert_eq!(saved["ended"], false);

        let core = Core::new(&dir).unwrap();
        let listed = core.terminal.list();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, created.id);
        // A command, so it is shown as ended and not run again.
        assert!(!listed[0].running);
    }
}
