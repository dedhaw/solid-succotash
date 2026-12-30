//! Turns bus events into user-facing notifications and keeps their history.
//!
//! Slot for the `notify` feature. Filled in by its feature pull request.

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
