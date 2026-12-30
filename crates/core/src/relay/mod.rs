//! Client side of the relay: lets cloud agents reach this daemon with no open port.
//!
//! Slot for the `relay` feature. Filled in by its feature pull request.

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
