//! The account's usage limits of a provider whose chats do not tell them, but
//! whose CLI has a command that does ([`ChatAdapter::limits_args`]).
//!
//! The command is run after a turn, once for all chats that had one, and not
//! again for a while: it starts the whole CLI. What it prints is read for
//! the limits and dropped. It is not logged, also not when it cannot be read.

use std::sync::Weak;
use std::time::Duration;

use tokio::sync::broadcast::{error::RecvError, Receiver};
use workspace_protocol::Event;

use super::housekeeping::Housekeeper;
use super::{Update, TOPIC};
use crate::agents::runner::Limits;

/// The shortest time between two runs.
const LOOK_EVERY: Duration = Duration::from_secs(5 * 60);
/// How often to look for a turn that ended, in case its event was missed.
const MISSED: Duration = Duration::from_secs(30);
const COMMAND: Limits = Limits {
    time: Duration::from_secs(20),
    bytes: 256 * 1024,
};

/// Keeps the limits up to date for as long as the service lives.
pub(super) async fn keep_limits(keeper: Weak<Housekeeper>, mut events: Receiver<Event>) {
    loop {
        let ran = match keeper.upgrade() {
            Some(keeper) => keeper.read_limits().await,
            None => return,
        };
        if ran {
            tokio::time::sleep(LOOK_EVERY).await;
            continue;
        }
        let news = async {
            loop {
                match events.recv().await {
                    Ok(event) if event.topic == TOPIC && event.kind == "session" => return true,
                    Ok(_) => {}
                    Err(RecvError::Lagged(_)) => return true,
                    Err(RecvError::Closed) => return false,
                }
            }
        };
        if tokio::time::timeout(MISSED, news).await == Ok(false) {
            return;
        }
    }
}

impl Housekeeper {
    /// Runs the command of each provider of which a turn has ended since the
    /// last time. True if there was one.
    pub(super) async fn read_limits(&self) -> bool {
        let mut ran = false;
        for (id, adapter) in &self.launcher.adapters {
            let Some(args) = adapter.limits_args() else {
                continue;
            };
            // Only these are told: news in a chat counts as something that
            // happened in it, and puts off its sleep.
            let mut ended = self.entries();
            ended.retain(|entry| {
                let mut state = entry.state.lock().unwrap();
                state.session.provider == *id
                    && (state.turn_ended.take()).is_some_and(|error| adapter.limits_after(&error))
            });
            if ended.is_empty() {
                continue;
            }
            let Some(program) = self.launcher.limits_program(id) else {
                continue;
            };
            ran = true;
            let place = &self.launcher.agents_dir;
            let runner = &self.launcher.runner;
            let Some(output) = runner.stdout(&program, &args, place, COMMAND).await else {
                tracing::debug!(provider = %id, "the usage limits could not be read");
                continue;
            };
            for entry in ended {
                let mut state = entry.state.lock().unwrap();
                if state.removed {
                    // Meanwhile. Word of it now would bring it back in the lists.
                    continue;
                }
                let limits = adapter.limits(&output, state.session.model.as_deref());
                if !limits.is_empty() {
                    state.apply(Update::Limits(limits));
                    state.publish_session();
                }
            }
        }
        ran
    }
}
