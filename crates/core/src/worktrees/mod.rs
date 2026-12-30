//! Git worktrees: list, create, remove, and which agent is attached to each.
//!
//! Slot for the `worktrees` feature. Filled in by its feature pull request.

use crate::Context;

pub struct Service {
    #[allow(dead_code)]
    ctx: Context,
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        Self { ctx }
    }
}
