//! Pseudo-terminals owned by the daemon.
//!
//! Slot for the `terminal` feature. Filled in by its feature pull request,
//! which must keep the [`Spawner`] implementation.

use async_trait::async_trait;

use crate::{Context, Error, Result, SpawnRequest, Spawner};

pub struct Service {
    #[allow(dead_code)]
    ctx: Context,
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        Self { ctx }
    }
}

#[async_trait]
impl Spawner for Service {
    async fn spawn(&self, _request: SpawnRequest) -> Result<String> {
        Err(Error::NotImplemented("terminal"))
    }
}
