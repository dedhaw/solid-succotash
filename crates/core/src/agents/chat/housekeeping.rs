//! Keeping chats from piling up: agents that have sat idle for a while are
//! shut down ("asleep"), chats nobody has used for long are deleted if a
//! person asked for that, and the settings that say so.
//!
//! A chat that is asleep is as it was, except that it has no process: the
//! next message starts its agent again on the same conversation, as for any
//! ended chat ([`super::revive`]). Nothing is said in its transcript, its
//! status and the time of its last change stay, and [`ChatSession::asleep`]
//! tells clients that it did not end.
//!
//! Deleting is for good, so it is never done unless it was switched on. Then
//! a chat goes only if it has no process and neither something happened in it
//! nor a person had it open for the time that was set. Only the windows know
//! what is open in a tab: each says so every few minutes
//! ([`Service::chats_open`]), and nothing is deleted unless one has been
//! saying so for a while. A tab left open over a long holiday is so counted
//! before anything goes.

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex as StdMutex, Weak};
use std::time::Duration;

use tokio::sync::broadcast::{error::RecvError, Receiver};
use tokio::sync::Notify;
use workspace_protocol::agents::{
    ChatCleanup, ChatItemBody, ChatRemoved, ChatSession, ChatSettings, ChatSettingsPatch,
    ToolStatus,
};
use workspace_protocol::Event;

use super::awake::Awake;
use super::store::Store;
use super::{images, now_ms, Entry, Launcher, Service, State, TOPIC};
use crate::{Error, EventBus, Result};

/// The longest time between two looks at the chats.
const LOOK_EVERY: Duration = Duration::from_secs(30);
/// The longest idle time that can be set: a year.
const MAX_SLEEP_AFTER_SECS: u64 = 366 * 24 * 60 * 60;

const MINUTE_MS: u64 = 60 * 1000;
const HOUR_MS: u64 = 60 * MINUTE_MS;
const DAY_MS: u64 = 24 * HOUR_MS;
/// A window says every five minutes which chats it has open. One that has
/// not for this long is closed, or its machine slept.
const WINDOW_GONE_MS: u64 = 12 * MINUTE_MS;
/// How long windows must have been saying so before a chat is deleted: time
/// for every window to have said it.
const WINDOWS_SETTLED_MS: u64 = 10 * MINUTE_MS;
/// The longest time that can be set: ten years.
const MAX_DELETE_UNUSED_DAYS: u32 = 3660;

/// What is known of the windows, for the deleting of unused chats.
#[derive(Default)]
struct Windows {
    /// Since when, without a break, windows say which chats are open, and
    /// when one last did.
    heard: Option<(u64, u64)>,
    /// When unused chats were last deleted (or none was found to delete).
    cleaned_ms: Option<u64>,
}

/// What looks after the chats while nobody does.
pub(super) struct Housekeeper {
    sessions: Arc<StdMutex<Vec<Arc<Entry>>>>,
    pub(super) launcher: Arc<Launcher>,
    pub(super) store: Arc<Store>,
    events: EventBus,
    images: images::Folder,
    windows: StdMutex<Windows>,
    settings: StdMutex<ChatSettings>,
    settings_file: PathBuf,
    /// The settings changed: look again now.
    changed: Arc<Notify>,
    /// Keeps the machine from going to sleep while an agent works.
    pub(super) awake: Awake,
}

impl Housekeeper {
    pub fn new(
        sessions: Arc<StdMutex<Vec<Arc<Entry>>>>,
        launcher: Arc<Launcher>,
        store: Arc<Store>,
        events: EventBus,
        images: images::Folder,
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
            store,
            events,
            images,
            windows: StdMutex::default(),
            settings: StdMutex::new(settings),
            settings_file,
            changed: Arc::new(Notify::new()),
            awake: Awake::default(),
        }
    }

    pub(super) fn entries(&self) -> Vec<Arc<Entry>> {
        self.sessions.lock().unwrap().clone()
    }

    /// The settings as clients see them: what the machine cannot do is not
    /// in them.
    fn told_settings(&self) -> ChatSettings {
        let kept = self.settings.lock().unwrap().clone();
        let possible = Awake::possible();
        ChatSettings {
            keep_awake: possible.then(|| kept.keep_awake.unwrap_or(false)),
            awake_now: possible.then(|| self.awake.holds()),
            ..kept
        }
    }

    /// Keeps the machine awake if that is set and an agent works, else lets
    /// it sleep. Tells clients when that changed.
    fn keep_awake(&self) {
        let wanted = || {
            let on = self.settings.lock().unwrap().keep_awake == Some(true);
            on && self
                .entries()
                .iter()
                .any(|entry| entry.state.lock().unwrap().works())
        };
        if self.awake.hold_if(wanted) {
            self.events.publish(TOPIC, "settings", self.told_settings());
        }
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

    /// Takes the chat, which has no process, off the list and off the disk.
    pub fn forget(&self, entry: &Entry) {
        let removed = {
            let mut sessions = self.sessions.lock().unwrap();
            let before = sessions.len();
            sessions.retain(|other| other.id != entry.id);
            sessions.len() != before
        };
        {
            // After any write of it that was under way.
            let _writing = self.store.writing();
            self.store.delete(&entry.id);
        }
        if removed {
            let id = entry.id.clone();
            self.events.publish(TOPIC, "removed", ChatRemoved { id });
            self.forget_images(entry);
        }
    }

    /// Removes the pictures of a chat that is not listed any more, less
    /// those another chat shows too.
    fn forget_images(&self, gone: &Entry) {
        let of = |entry: &Entry| -> HashSet<String> {
            let state = entry.state.lock().unwrap();
            images::paths(&state.items).map(str::to_string).collect()
        };
        let gone = of(gone);
        if gone.is_empty() {
            return;
        }
        let shown = self.entries().iter().flat_map(|entry| of(entry)).collect();
        self.images.forget(&gone, &shown);
    }

    /// Deletes the chats nobody has used for as long as the settings say, if
    /// they say so, at most once a day and only while windows say which chats
    /// are open. Returns how many went.
    fn delete_unused(&self, now: u64) -> usize {
        let days = self.settings.lock().unwrap().delete_unused_days;
        if days == 0 {
            return 0;
        }
        {
            let mut windows = self.windows.lock().unwrap();
            let settled = windows.heard.is_some_and(|(since, last)| {
                now.saturating_sub(last) <= WINDOW_GONE_MS
                    && now.saturating_sub(since) >= WINDOWS_SETTLED_MS
            });
            let done = windows
                .cleaned_ms
                .is_some_and(|cleaned| now.saturating_sub(cleaned) < DAY_MS);
            if !settled || done {
                return 0;
            }
            windows.cleaned_ms = Some(now);
        }
        let mut deleted = 0;
        for entry in self.entries() {
            {
                let mut state = entry.state.lock().unwrap();
                if !state.unused_for(days, now) {
                    continue;
                }
                // From here on a message is refused: it cannot start an agent
                // for a chat that is on its way out.
                state.removed = true;
            }
            self.forget(&entry);
            deleted += 1;
        }
        if deleted > 0 {
            tracing::info!(deleted, days, "deleted chats nobody has used for so long");
        }
        deleted
    }
}

/// Looks after the chats for as long as the service lives.
pub(super) async fn keep_house(keeper: Weak<Housekeeper>) {
    loop {
        let (pause, changed) = match keeper.upgrade() {
            Some(keeper) => {
                keeper.put_idle_to_sleep(now_ms());
                keeper.continue_after_limits(now_ms());
                keeper.delete_unused(now_ms());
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

/// Keeps the machine awake while agents work, for as long as the service
/// lives. Looks when `events` say that a chat or the settings changed, and now
/// and then in case that was missed.
pub(super) async fn stay_awake(keeper: Weak<Housekeeper>, mut events: Receiver<Event>) {
    loop {
        match keeper.upgrade() {
            Some(keeper) => keeper.keep_awake(),
            None => return,
        }
        let news = async {
            loop {
                match events.recv().await {
                    Ok(event) => {
                        let kinds = ["session", "removed", "settings"];
                        if event.topic == TOPIC && kinds.contains(&event.kind.as_str()) {
                            return true;
                        }
                    }
                    Err(RecvError::Lagged(_)) => return true,
                    Err(RecvError::Closed) => return false,
                }
            }
        };
        if tokio::time::timeout(LOOK_EVERY, news).await == Ok(false) {
            return;
        }
    }
}

impl State {
    /// The agent is in a turn, which includes waiting for a person's answer,
    /// or one of its sub-agents still is.
    fn works(&self) -> bool {
        let mut subagents = self.session.subagents.iter();
        self.session.running
            && (self.turn_active || subagents.any(|it| it.status == ToolStatus::Running))
    }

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
    pub(super) fn something_runs(&self) -> bool {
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

    /// A person has the chat open. Written down once an hour at most: it is
    /// compared with days.
    pub(super) fn opened(&mut self, now: u64) {
        if now.saturating_sub(self.last_use_ms()) >= HOUR_MS {
            self.opened_ms = now;
            self.store.mark(&self.session.id);
        }
    }

    /// When something last happened in the chat or a person had it open.
    fn last_use_ms(&self) -> u64 {
        self.session.updated_at_ms.max(self.opened_ms)
    }

    /// It has no process, neither an agent nor a command the person runs,
    /// waits for nobody, and was not used for `days`.
    fn unused_for(&self, days: u32, now: u64) -> bool {
        days > 0
            && !self.session.running
            && !self.turn_active
            && !self.command_runs()
            && !self.removed
            && !self.waits_for_reset()
            && self.session.pending.is_empty()
            && self.session.questions.is_empty()
            && now.saturating_sub(self.last_use_ms()) >= u64::from(days) * DAY_MS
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
        self.keeper.told_settings()
    }

    /// Changes the settings named in `patch`, keeps them and announces them.
    pub fn update_settings(&self, patch: ChatSettingsPatch) -> Result<ChatSettings> {
        {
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
            if let Some(days) = patch.delete_unused_days {
                if days > MAX_DELETE_UNUSED_DAYS {
                    return Err(Error::Invalid(format!(
                        "delete_unused_days must be at most {MAX_DELETE_UNUSED_DAYS} (0: never)"
                    )));
                }
                next.delete_unused_days = days;
            }
            if let Some(on) = patch.keep_awake {
                if !Awake::possible() {
                    return Err(Error::Invalid(
                        "keep_awake: this machine cannot be kept awake".into(),
                    ));
                }
                next.keep_awake = Some(on);
            }
            // Kept before they count: what is on disk is what is done.
            write_json(&self.keeper.settings_file, &next)?;
            *settings = next;
        }
        if patch.delete_unused_days.is_some() {
            // Not only tomorrow.
            self.keeper.windows.lock().unwrap().cleaned_ms = None;
        }
        // First, so that the answer says how it is from now on.
        self.keeper.keep_awake();
        let next = self.settings();
        self.ctx.events.publish(TOPIC, "settings", &next);
        self.keeper.changed.notify_one();
        Ok(next)
    }

    /// A person is writing to this chat: it does not go to sleep now.
    pub fn typing(&self, id: &str) -> Result<()> {
        self.entry(id)?.state.lock().unwrap().active_ms = now_ms();
        Ok(())
    }

    /// A window has these chats open in its tabs, at `now`: they are in use.
    /// Ids that are no chat's are ignored.
    pub fn chats_open(&self, ids: &[String], now: u64) {
        for entry in self.keeper.entries() {
            if ids.contains(&entry.id) {
                entry.state.lock().unwrap().opened(now);
            }
        }
        let mut windows = self.keeper.windows.lock().unwrap();
        windows.heard = Some(match windows.heard {
            Some((since, last)) if now.saturating_sub(last) <= WINDOW_GONE_MS => (since, now),
            _ => (now, now),
        });
    }

    /// The chats that could go: what deleting those unused for `days` would
    /// delete at `now`, and those whose worktree is gone. Deletes nothing.
    pub fn cleanup(&self, days: u32, now: u64) -> ChatCleanup {
        let mut found = ChatCleanup::default();
        for entry in self.keeper.entries() {
            let state = entry.state.lock().unwrap();
            if state.unused_for(days, now) {
                found.unused.push(entry.id.clone());
            }
            if state.command_runs() {
                found.running_commands.push(entry.id.clone());
            }
            if !state.session.running && lost_its_worktree(&state.session) {
                found.worktree_gone.push(entry.id.clone());
            }
        }
        found
    }

    /// Deletes the chats nobody has used for long enough at `now`, if the
    /// settings say so, as the service does by itself once a day. Returns how
    /// many went.
    pub fn delete_unused(&self, now: u64) -> usize {
        self.keeper.delete_unused(now)
    }

    /// Shuts down every agent that has been idle for long enough at `now`
    /// (milliseconds since the Unix epoch), as the service does by itself
    /// now and then. Returns how many were asked to leave.
    pub fn put_idle_to_sleep(&self, now: u64) -> usize {
        self.keeper.put_idle_to_sleep(now)
    }
}

/// The worktree the chat worked in is gone. One whose work moved into another
/// worktree that is still there has lost nothing; one that is only listed with
/// the repository's main worktree since then has.
fn lost_its_worktree(session: &ChatSession) -> bool {
    let is_dir = |path: &str| Path::new(path).is_dir();
    let moved = session.spawned.contains(&session.home) && is_dir(&session.home);
    !is_dir(&session.worktree) && !moved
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
