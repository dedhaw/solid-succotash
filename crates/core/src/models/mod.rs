//! User-configured local models (for example speech-to-text) per task.
//!
//! Slot for the `models` feature. Filled in by its feature pull request.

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
