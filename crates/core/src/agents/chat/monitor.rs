//! Chats that were asked to monitor a pull request (`/monitor-pr`).
//!
//! From that message on the chat's [`PullStep`] is `monitoring`, until the
//! turn is over and no command of it waits for the pull request behind it.
//! Meanwhile [`keep_counts`] asks GitHub how the checks stand. What the
//! agent does rests on none of this: without `gh`, or with one that does not
//! answer, only the counts are missing.
//!
//! The message goes to the CLI as it was typed when the CLI has a command of
//! that name (the skill the app installed, or the person's own), else the
//! agent is sent what the skill says. See [`crate::agents::skills`].

use std::borrow::Cow;
use std::path::PathBuf;
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use tokio::sync::broadcast::{error::RecvError, Receiver};
use workspace_protocol::agents::{ChatItemBody, PullStep, PullStepChecks, PullStepKind};
use workspace_protocol::Event;

use super::housekeeping::Housekeeper;
use super::{pull_step, State, CONTINUE_MESSAGE, TOPIC};
use crate::agents::skills::{monitor_asked, monitor_instructions, MONITOR_PR};
use crate::agents::Worktrees;

/// How often the checks of one pull request are read.
const EVERY: Duration = Duration::from_secs(20);

/// What a chat monitors.
#[derive(Debug, Default)]
pub(super) struct Monitor {
    /// The pull request as `gh` is asked for it, a number or the address of
    /// its page. `None`: the one of the branch the chat's home has checked
    /// out.
    pull: Option<String>,
    /// The person named it, so what the agent's commands name does not count.
    asked: bool,
    number: Option<u64>,
    checks: Option<PullStepChecks>,
    /// When its checks were last asked for.
    read_at: Option<Instant>,
}

impl Monitor {
    /// From what was written after the command.
    fn of(arguments: &str) -> Self {
        match pull_step::named(arguments) {
            Some((number, pull)) => Self {
                pull: Some(pull),
                asked: true,
                number: Some(number),
                ..Self::default()
            },
            None => Self::default(),
        }
    }
}

impl State {
    /// `text` is said to the agent: a chat asked to monitor does so from here
    /// on, and any other message ends that, but for the one that goes on with
    /// a turn the daemon's end cut short.
    pub(super) fn monitor_from(&mut self, text: &str) {
        match monitor_asked(text) {
            Some(arguments) => self.monitor = Some(Monitor::of(arguments)),
            None if text == CONTINUE_MESSAGE => {}
            None => self.monitor = None,
        }
    }

    /// The same for a restored chat that was in a turn, from its transcript.
    pub(super) fn monitor_again(&mut self) {
        let asked = self.items.iter().rev().find_map(|item| match &item.body {
            ChatItemBody::User { text, .. } if text != CONTINUE_MESSAGE => Some(text.clone()),
            _ => None,
        });
        if let Some(text) = asked {
            self.monitor_from(&text);
        }
    }

    /// What the agent is sent for the message `text`.
    pub(super) fn sent_for<'a>(&self, text: &'a str) -> Cow<'a, str> {
        match monitor_asked(text) {
            Some(arguments) if !self.lists(MONITOR_PR) => monitor_instructions(arguments).into(),
            _ => text.into(),
        }
    }

    /// Whether the chat's CLI said that it has the command `name`.
    fn lists(&self, name: &str) -> bool {
        self.commands
            .get(&self.session.provider, &self.session.worktree)
            .iter()
            .any(|command| command.name == name)
    }

    /// A turn has ended. What it left waiting in the background is still part
    /// of monitoring, unless it failed or was interrupted.
    pub(super) fn monitored_turn_ended(&mut self, ok: bool) {
        if !self.turn_active && !(ok && pull_step::of_items(&self.items).is_some()) {
            self.monitor = None;
        }
    }

    /// What `ChatSession::pull_step` says now.
    pub(super) fn pull_step_now(&mut self) -> Option<PullStep> {
        if !self.session.running {
            return None;
        }
        let running = pull_step::of_items(&self.items);
        let Some(monitor) = &mut self.monitor else {
            return running;
        };
        if let (false, Some(number)) = (
            monitor.asked,
            running.as_ref().and_then(|running| running.number),
        ) {
            // The agent has found out which one it is.
            if monitor.number != Some(number) {
                monitor.checks = None;
                monitor.read_at = None;
            }
            monitor.pull = Some(number.to_string());
            monitor.number = Some(number);
        }
        match running {
            Some(step) if step.kind == PullStepKind::Merging => Some(step),
            // Between the end of a watch in the background and the turn it
            // wakes the agent for, nothing goes on.
            None if !self.turn_active => None,
            _ => Some(PullStep {
                kind: PullStepKind::Monitoring,
                number: monitor.number,
                checks: monitor.checks,
            }),
        }
    }

    fn monitors(&self) -> bool {
        let step = self.session.pull_step.as_ref();
        step.is_some_and(|step| step.kind == PullStepKind::Monitoring)
    }
}

/// Reads the checks of what chats monitor, for as long as the service lives.
/// While no chat does, it only waits for the next event.
pub(in crate::agents) async fn keep_counts(
    keeper: Weak<Housekeeper>,
    pulls: Arc<dyn Worktrees>,
    mut events: Receiver<Event>,
) {
    loop {
        let next = match keeper.upgrade() {
            Some(keeper) => keeper.read_checks(pulls.as_ref(), EVERY).await,
            None => return,
        };
        let news = async {
            loop {
                match events.recv().await {
                    Ok(event) if tells_of_monitoring(&event) => return true,
                    Ok(_) => {}
                    Err(RecvError::Lagged(_)) => return true,
                    Err(RecvError::Closed) => return false,
                }
            }
        };
        let go_on = match next {
            Some(next) => tokio::time::timeout(next, news).await.unwrap_or(true),
            None => news.await,
        };
        if !go_on {
            return;
        }
    }
}

fn tells_of_monitoring(event: &Event) -> bool {
    event.topic == TOPIC
        && event.kind == "session"
        && event.payload["pull_step"]["kind"] == "monitoring"
}

impl Housekeeper {
    /// Reads the checks of each monitored pull request that was not read for
    /// `every`. Returns how long until the next is due, `None` if no chat
    /// monitors. No chat is locked while `gh` runs.
    pub(super) async fn read_checks(
        &self,
        pulls: &dyn Worktrees,
        every: Duration,
    ) -> Option<Duration> {
        let mut due = Vec::new();
        let mut next: Option<Duration> = None;
        for entry in self.entries() {
            let mut state = entry.state.lock().unwrap();
            if !state.monitors() {
                continue;
            }
            let home = PathBuf::from(&state.session.home);
            let Some(monitor) = &mut state.monitor else {
                continue;
            };
            let left = monitor
                .read_at
                .map_or(Duration::ZERO, |at| every.saturating_sub(at.elapsed()));
            if left.is_zero() {
                let asked_at = Instant::now();
                monitor.read_at = Some(asked_at);
                let pull = monitor.pull.clone();
                drop(state);
                due.push((entry, home, pull, asked_at));
            }
            let left = if left.is_zero() { every } else { left };
            next = Some(next.map_or(left, |next| next.min(left)));
        }
        join_all(
            due.into_iter()
                .map(|(entry, home, pull, asked_at)| async move {
                    let read = pulls.pull_checks(&home, pull.as_deref()).await;
                    let mut state = entry.state.lock().unwrap();
                    // Unless it ended meanwhile, or is about another one by now.
                    let Some(monitor) = &mut state.monitor else {
                        return;
                    };
                    if monitor.read_at != Some(asked_at) {
                        return;
                    }
                    monitor.checks = read.and_then(|(_, checks)| checks);
                    if let (None, Some((number, _))) = (&monitor.pull, read) {
                        monitor.number = Some(number);
                    }
                    state.publish_session();
                }),
        )
        .await;
        next
    }
}
