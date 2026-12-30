//! Agent providers (Claude Code, Codex, Gemini, opencode) and their sessions.
//!
//! Slot for the `agents` feature. Filled in by its feature pull request.

use std::sync::Arc;

use crate::{Context, Spawner};

pub struct Service {
    #[allow(dead_code)]
    ctx: Context,
    #[allow(dead_code)]
    spawner: Arc<dyn Spawner>,
}

impl Service {
    /// `spawner` starts agent processes in daemon-owned terminals.
    pub fn new(ctx: Context, spawner: Arc<dyn Spawner>) -> Self {
        Self { ctx, spawner }
    }
}
