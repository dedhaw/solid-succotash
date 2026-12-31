//! What an agent's process had started, for when it dies and cannot tell.
//!
//! An agent that is stopped or interrupted ends its commands itself. One that
//! crashes leaves them, and the system hands them to nobody in particular: a
//! dead process's children cannot be asked for. So they are looked up while
//! it works.

use std::time::Duration;

use crate::terminal::family::{self, Member};

/// How often a working agent is looked at. A command it started less than
/// this before it died is not known, and stays.
const LOOK_EVERY: Duration = Duration::from_secs(1);
/// How long a command gets to leave after a hang-up before it is killed.
const GRACE: Duration = Duration::from_millis(250);

pub(super) struct Leftovers {
    agent: Option<i32>,
    seen: Vec<Member>,
}

impl Leftovers {
    pub(super) fn of(agent: Option<u32>) -> Self {
        Self {
            agent: agent.and_then(|pid| i32::try_from(pid).ok()),
            seen: Vec::new(),
        }
    }

    /// Looks every second while `at_work` says so, and never returns.
    ///
    /// Only the last look counts: what the agent let go of since then (a
    /// server it detached on purpose) is not its own any more.
    pub(super) async fn watch(&mut self, at_work: impl Fn() -> bool) {
        let Some(agent) = self.agent else {
            return std::future::pending().await;
        };
        loop {
            tokio::time::sleep(LOOK_EVERY).await;
            if at_work() {
                let look = tokio::task::spawn_blocking(move || family::descendants(agent));
                self.seen = look.await.unwrap_or_default();
            }
        }
    }

    /// Ends what is still there of what was seen, and what that started
    /// since.
    pub(super) async fn end(self) {
        if self.seen.is_empty() {
            return;
        }
        let end = move || {
            let mut all = self.seen;
            let since: Vec<_> = all.iter().flat_map(Member::descendants).collect();
            all.extend(since);
            family::end(&all, GRACE);
        };
        let _ = tokio::task::spawn_blocking(end).await;
    }
}
