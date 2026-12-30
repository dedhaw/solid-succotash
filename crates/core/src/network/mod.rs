//! Mesh VPN discovery (Tailscale, ZeroTier, NetBird) and pairing with remote daemons.
//!
//! Slot for the `network` feature. Filled in by its feature pull request.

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
