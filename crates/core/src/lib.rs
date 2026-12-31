//! Domain logic for Workspace.
//!
//! Each feature is a module exposing a `Service`. [`Core`] owns one of each.
//! A feature pull request edits only its own module; this file and
//! `context.rs`, `error.rs`, `events.rs` are shared and should not need edits.

pub mod context;
pub mod error;
pub mod events;
mod path;

pub mod agents;
pub mod changes;
pub mod fs;
pub mod models;
pub mod network;
pub mod notify;
pub mod relay;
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
        Ok(Self {
            changes: Arc::new(changes::Service::new(ctx.clone(), worktrees.clone())),
            statusline: Arc::new(statusline::Service::new(ctx.clone(), worktrees.clone())),
            worktrees,
            agents: Arc::new(agents::Service::new(ctx.clone(), spawner)),
            fs: Arc::new(fs::Service::new(ctx.clone())),
            network: Arc::new(network::Service::new(ctx.clone())),
            notify: Arc::new(notify::Service::new(ctx.clone())),
            models: Arc::new(models::Service::new(ctx.clone())),
            relay: Arc::new(relay::Service::new(ctx.clone())),
            terminal,
            ctx,
        })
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
}
