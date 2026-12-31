//! Keeping chats from piling up: agents that have sat idle for a while are
//! shut down ("asleep"), and the settings that say so.
//!
//! A chat that is asleep is as it was, except that it has no process: the
//! next message starts its agent again on the same conversation, as for any
//! ended chat ([`super::revive`]). Nothing is said in its transcript, its
//! status and the time of its last change stay, and [`ChatSession::asleep`]
//! tells clients that it did not end.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::Duration;

use tokio::sync::Notify;
use workspace_protocol::agents::{ChatItemBody, ChatSettings, ChatSettingsPatch, ToolStatus};

use super::{now_ms, Entry, Launcher, Service, State, TOPIC};
use crate::{Error, Result};

/// The longest time between two looks at the chats.
const LOOK_EVERY: Duration = Duration::from_secs(30);
/// The longest idle time that can be set: a year.
const MAX_SLEEP_AFTER_SECS: u64 = 366 * 24 * 60 * 60;

/// What looks after the chats while nobody does.
pub(super) struct Housekeeper {
    sessions: Arc<StdMutex<Vec<Arc<Entry>>>>,
    launcher: Arc<Launcher>,
    settings: StdMutex<ChatSettings>,
    settings_file: PathBuf,
    /// The settings changed: look again now.
    changed: Arc<Notify>,
}

impl Housekeeper {
    pub fn new(
        sessions: Arc<StdMutex<Vec<Arc<Entry>>>>,
        launcher: Arc<Launcher>,
        settings_file: PathBuf,
    ) -> Self {
        let settings = match std::fs::read(&settings_file) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(%error, "the chat settings could not be read; using the defaults");
                ChatSettings::default()
            }),
            Err(_) => ChatSettings::default(),
        };
        Self {
            sessions,
            launcher,
            settings: StdMutex::new(settings),
            settings_file,
            changed: Arc::new(Notify::new()),
        }
    }

    fn entries(&self) -> Vec<Arc<Entry>> {
        self.sessions.lock().unwrap().clone()
    }

    /// How long to wait before the next look: often enough that a short
    /// idle time is kept to.
    fn pause(&self) -> Duration {
        let after = self.settings.lock().unwrap().sleep_after_secs;
        match after {
            0 => LOOK_EVERY,
            after => Duration::from_secs(after / 2).clamp(Duration::from_secs(1), LOOK_EVERY),
        }
    }

    /// Shuts down every agent that, at `now` (milliseconds since the Unix
    /// epoch), has been idle for as long as the settings say. Does not wait
    /// for them. Returns how many.
    fn put_idle_to_sleep(&self, now: u64) -> usize {
        let after = self.settings.lock().unwrap().sleep_after_secs;
        if after == 0 {
            return 0;
        }
        self.entries()
            .iter()
            .filter(|entry| {
                let mut state = entry.state.lock().unwrap();
                let idle = now.saturating_sub(state.active_ms) >= after.saturating_mul(1000);
                let sleeps = idle && state.may_sleep(&self.launcher);
                if sleeps {
                    state.fall_asleep();
                }
                sleeps
            })
            .count()
    }
}

/// Looks after the chats for as long as the service lives.
pub(super) async fn keep_house(keeper: Weak<Housekeeper>) {
    loop {
        let (pause, changed) = match keeper.upgrade() {
            Some(keeper) => {
                keeper.put_idle_to_sleep(now_ms());
                (keeper.pause(), keeper.changed.clone())
            }
            None => return,
        };
        tokio::select! {
            _ = tokio::time::sleep(pause) => {}
            _ = changed.notified() => {}
        }
    }
}

impl State {
    /// True if ending the agent's process now loses nothing: it is between
    /// turns, nobody and nothing is waited for, nothing of its own runs on,
    /// and it can be started again as it was.
    fn may_sleep(&self, launcher: &Launcher) -> bool {
        let quiet = self.session.running
            && !self.stopping
            && self.stdin.is_some()
            && !self.turn_active
            && self.owed == 0
            && self.session.pending.is_empty()
            && self.session.questions.is_empty();
        quiet
            && !self.codec.has_work()
            && !self.something_runs()
            && !self.lineage.copies_an_open_end()
            && launcher.startable_again(self).is_ok()
    }

    /// A sub-agent or a command left in the background is still at work.
    fn something_runs(&self) -> bool {
        self.session
            .subagents
            .iter()
            .any(|summary| summary.status == ToolStatus::Running)
            || self.items.iter().any(|item| {
                matches!(
                    item.body,
                    ChatItemBody::Tool {
                        status: ToolStatus::Running,
                        ..
                    } | ChatItemBody::Subagent {
                        status: ToolStatus::Running,
                        ..
                    }
                )
            })
    }

    /// Asks the agent to leave. A message that comes before it has gone waits
    /// for that and then starts it again ([`Service::send`]).
    fn fall_asleep(&mut self) {
        self.falling_asleep = true;
        self.stopping = true;
        self.stdin = None;
        self.stop.notify_one();
    }

    /// The agent has gone, or never came back: the chat ended, or
    /// (`asleep`) only sleeps. One that cannot be started again has ended.
    pub(super) fn settle_down(&mut self, asleep: bool, launcher: &Launcher) {
        self.session.asleep = asleep;
        self.session.resumable = launcher.can_resume(self);
        self.session.asleep &= self.session.resumable;
    }
}

impl Service {
    pub fn settings(&self) -> ChatSettings {
        self.keeper.settings.lock().unwrap().clone()
    }

    /// Changes the settings named in `patch`, keeps them and announces them.
    pub fn update_settings(&self, patch: ChatSettingsPatch) -> Result<ChatSettings> {
        let next = {
            let mut settings = self.keeper.settings.lock().unwrap();
            let mut next = settings.clone();
            if let Some(after) = patch.sleep_after_secs {
                if after > MAX_SLEEP_AFTER_SECS {
                    return Err(Error::Invalid(format!(
                        "sleep_after_secs must be at most {MAX_SLEEP_AFTER_SECS} (0: never)"
                    )));
                }
                next.sleep_after_secs = after;
            }
            // Kept before they count: what is on disk is what is done.
            write_json(&self.keeper.settings_file, &next)?;
            *settings = next.clone();
            next
        };
        self.ctx.events.publish(TOPIC, "settings", &next);
        self.keeper.changed.notify_one();
        Ok(next)
    }

    /// A person is writing to this chat: it does not go to sleep now.
    pub fn typing(&self, id: &str) -> Result<()> {
        self.entry(id)?.state.lock().unwrap().active_ms = now_ms();
        Ok(())
    }

    /// Shuts down every agent that has been idle for long enough at `now`
    /// (milliseconds since the Unix epoch), as the service does by itself
    /// now and then. Returns how many were asked to leave.
    pub fn put_idle_to_sleep(&self, now: u64) -> usize {
        self.keeper.put_idle_to_sleep(now)
    }
}

/// Writes `value` to a temporary file and renames it, so a crash never
/// leaves half a file.
pub(super) fn write_json(path: &Path, value: &impl serde::Serialize) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = path.with_extension("json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec_pretty(value).map_err(Error::other)?,
    )?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}
