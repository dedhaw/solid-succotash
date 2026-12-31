//! Turns bus events into user-facing notifications and keeps their history.
//!
//! The service listens to the event bus. When an agent finishes (and, if the
//! user asked for it, when a plain terminal exits) it records a
//! [`Notification`] and publishes it as `notify` / `notification`, which every
//! connected client turns into a native notification and a toast. Scripts and
//! cloud agents can raise their own through [`Service::create`].
//!
//! Any other change to the history (marking read, clearing, an entry recorded
//! without being announced) is published as `notify` / `history`, so every
//! window and device can reload its list and unread count.
//!
//! State lives in `data_dir/notify/`: `settings.json` and `history.json`.

mod store;
#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde_json::Value;
use tokio::sync::broadcast::error::RecvError;
use workspace_protocol::notify::{
    History, HistoryEvent, Level, NewNotification, Notification, NotificationEvent, Settings,
    SettingsPatch, TerminalRule,
};
use workspace_protocol::Event;

use crate::{Context, Error, Result};

/// How many notifications are kept; the oldest are dropped first.
pub const HISTORY_LIMIT: usize = 300;
/// Longest accepted title, in characters.
pub const TITLE_MAX: usize = 200;
/// Longest accepted body, in characters.
pub const BODY_MAX: usize = 2000;

pub const SOURCE_AGENTS: &str = "agents";
pub const SOURCE_TERMINAL: &str = "terminal";
pub const SOURCE_EXTERNAL: &str = "external";
pub const SOURCE_TEST: &str = "test";

/// How long a terminal's exit is held back before it may notify. An agent's
/// process can end before its `agents` / `started` event (which carries the
/// terminal id) has been published; waiting lets that event arrive so the
/// agent's terminal does not notify a second time.
const TERMINAL_GRACE: Duration = Duration::from_millis(400);

/// Upper bound on remembered terminal ids and titles, in case exits are never
/// reported for them.
const TRACKED_TERMINALS_MAX: usize = 4096;

/// What a notification is about: the source and, for an agent, its provider.
struct Origin {
    source: &'static str,
    provider: Option<String>,
}

impl From<&'static str> for Origin {
    fn from(source: &'static str) -> Self {
        Self {
            source,
            provider: None,
        }
    }
}

pub struct Service {
    inner: Arc<Inner>,
}

struct Inner {
    ctx: Context,
    store: store::Store,
    grace: Duration,
    /// The daemon is going away: events raise nothing any more.
    quiet: AtomicBool,
    state: Mutex<State>,
}

struct State {
    settings: Settings,
    /// Oldest first.
    history: VecDeque<Notification>,
    /// Terminals that belong to agent sessions: their exit is reported by the
    /// `agents` / `finished` notification instead.
    agent_terminals: HashSet<String>,
    terminal_titles: HashMap<String, String>,
}

impl Service {
    /// Loads saved state and starts listening to the event bus. Call from
    /// inside a Tokio runtime; without one the service still works but does
    /// not react to events.
    pub fn new(ctx: Context) -> Self {
        Self::with_grace(ctx, TERMINAL_GRACE)
    }

    fn with_grace(ctx: Context, grace: Duration) -> Self {
        let store = store::Store::new(ctx.data_dir.join("notify"));
        let mut history: VecDeque<Notification> = store.load_history().into();
        while history.len() > HISTORY_LIMIT {
            history.pop_front();
        }
        let inner = Arc::new(Inner {
            state: Mutex::new(State {
                settings: store.load_settings(),
                history,
                agent_terminals: HashSet::new(),
                terminal_titles: HashMap::new(),
            }),
            store,
            grace,
            quiet: AtomicBool::new(false),
            ctx,
        });

        // Subscribe before returning so nothing published after construction
        // is missed. The task holds only a weak reference: it ends when the
        // service is dropped or the bus closes.
        let mut events = inner.ctx.events.subscribe();
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                let weak = Arc::downgrade(&inner);
                runtime.spawn(async move {
                    loop {
                        match events.recv().await {
                            Ok(event) => {
                                let Some(inner) = weak.upgrade() else { break };
                                inner.handle(event);
                            }
                            Err(RecvError::Lagged(missed)) => {
                                tracing::warn!(missed, "notify: fell behind the event bus");
                            }
                            Err(RecvError::Closed) => break,
                        }
                    }
                });
            }
            Err(_) => tracing::warn!("notify: no Tokio runtime, events will not notify"),
        }

        Self { inner }
    }

    /// Raises nothing more by itself. Call it before the daemon goes away and
    /// takes its agents with it: they come back, so their end is no news.
    pub fn shutdown(&self) {
        self.inner.quiet.store(true, Ordering::Release);
    }

    /// Notifications, newest first, and how many are unread.
    pub fn history(&self) -> History {
        let state = self.inner.lock();
        History {
            notifications: state.history.iter().rev().cloned().collect(),
            unread: state.history.iter().filter(|n| !n.read).count(),
        }
    }

    /// Records and publishes a notification raised from outside the daemon.
    pub fn create(&self, new: NewNotification) -> Result<Notification> {
        let title = clean(&new.title, false);
        let body = clean(&new.body, true);
        if title.is_empty() {
            return Err(Error::Invalid("title must not be empty".into()));
        }
        if title.chars().count() > TITLE_MAX {
            return Err(Error::Invalid(format!(
                "title is longer than {TITLE_MAX} characters"
            )));
        }
        if body.chars().count() > BODY_MAX {
            return Err(Error::Invalid(format!(
                "body is longer than {BODY_MAX} characters"
            )));
        }
        Ok(self.inner.push(
            title,
            body,
            new.level,
            SOURCE_EXTERNAL.into(),
            now_ms(),
            true,
        ))
    }

    /// Sends a sample notification so the user can check delivery.
    pub fn send_test(&self) -> Notification {
        self.inner.push(
            "Test notification".into(),
            "Notifications from Workspace are working.".into(),
            Level::Info,
            SOURCE_TEST.into(),
            now_ms(),
            true,
        )
    }

    /// Marks one notification read. Like the other changes to the history,
    /// it publishes `notify` / `history` only if something changed.
    pub fn mark_read(&self, id: &str) -> Result<Notification> {
        let mut state = self.inner.lock();
        let entry = state
            .history
            .iter_mut()
            .find(|n| n.id == id)
            .ok_or_else(|| Error::NotFound(format!("notification {id}")))?;
        let changed = !entry.read;
        entry.read = true;
        let entry = entry.clone();
        if changed {
            self.inner.history_changed(&state);
        }
        Ok(entry)
    }

    /// Marks everything read. Returns how many notifications changed.
    pub fn mark_all_read(&self) -> usize {
        let mut state = self.inner.lock();
        let mut marked = 0;
        for entry in state.history.iter_mut().filter(|n| !n.read) {
            entry.read = true;
            marked += 1;
        }
        if marked > 0 {
            self.inner.history_changed(&state);
        }
        marked
    }

    /// Forgets the whole history.
    pub fn clear(&self) {
        let mut state = self.inner.lock();
        if !state.history.is_empty() {
            state.history.clear();
            self.inner.history_changed(&state);
        }
    }

    pub fn settings(&self) -> Settings {
        self.inner.lock().settings
    }

    /// Changes the given settings, saves them and tells every client with a
    /// `notify` / `settings` event. Nothing changes if saving fails.
    pub fn update_settings(&self, patch: SettingsPatch) -> Result<Settings> {
        let mut state = self.inner.lock();
        let mut next = state.settings;
        if let Some(agents) = patch.agents {
            next.agents = agents;
        }
        if let Some(terminals) = patch.terminals {
            next.terminals = terminals;
        }
        if let Some(sound) = patch.sound {
            next.sound = sound;
        }
        if next != state.settings {
            self.inner.store.save_settings(&next)?;
            state.settings = next;
            self.inner.ctx.events.publish("notify", "settings", next);
        }
        Ok(next)
    }
}

impl Inner {
    fn lock(&self) -> MutexGuard<'_, State> {
        // A panic while holding the lock leaves plain data behind; keep going.
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn save_history(&self, state: &State) {
        if let Err(error) = self.store.save_history(&state.history) {
            tracing::warn!(%error, "notify: could not save history");
        }
    }

    /// Saves the history after a change that is not a new announcement and
    /// tells every client, so their lists and unread counts follow.
    fn history_changed(&self, state: &State) {
        self.save_history(state);
        let unread = state.history.iter().filter(|n| !n.read).count();
        self.ctx
            .events
            .publish("notify", "history", HistoryEvent { unread });
    }

    /// Records a notification and trims the history. With `announce` it is
    /// published as `notify` / `notification`, which clients show as a toast
    /// and a system notification; without, only as a `notify` / `history`
    /// change, so it is listed but interrupts nobody.
    fn push(
        &self,
        title: String,
        body: String,
        level: Level,
        origin: Origin,
        ts_ms: u64,
        announce: bool,
    ) -> Notification {
        let notification = Notification {
            id: uuid::Uuid::new_v4().to_string(),
            title,
            body,
            level,
            source: origin.source.to_string(),
            provider: origin.provider,
            ts_ms,
            read: false,
        };
        {
            let mut state = self.lock();
            state.history.push_back(notification.clone());
            while state.history.len() > HISTORY_LIMIT {
                state.history.pop_front();
            }
            if announce {
                self.save_history(&state);
            } else {
                self.history_changed(&state);
            }
        }
        if announce {
            self.ctx.events.publish(
                "notify",
                "notification",
                NotificationEvent::from(&notification),
            );
        }
        notification
    }

    fn handle(self: &Arc<Self>, event: Event) {
        if self.quiet.load(Ordering::Acquire) {
            return;
        }
        let text = |key: &str| event.payload.get(key).and_then(Value::as_str);
        match (event.topic.as_str(), event.kind.as_str()) {
            ("agents", "started") => {
                if let Some(terminal) = text("terminal_id") {
                    let mut state = self.lock();
                    if state.agent_terminals.len() >= TRACKED_TERMINALS_MAX {
                        state.agent_terminals.clear();
                    }
                    state.agent_terminals.insert(terminal.to_string());
                }
            }
            ("agents", "finished") => {
                if !self.lock().settings.agents {
                    return;
                }
                let code = exit_code(&event.payload);
                let name = text("provider_name").filter(|name| !name.is_empty());
                let name = name.or(text("provider"));
                let crashed = event.payload.get("crashed").and_then(Value::as_bool);
                let crashed = crashed.unwrap_or(false);
                let (title, body, level) = agent_finished(name, text("worktree"), code, crashed);
                // Otherwise no exit code means the agent was stopped, which
                // the user did themselves: keep it in the history without
                // announcing.
                let announce = code.is_some() || crashed;
                let origin = Origin {
                    source: SOURCE_AGENTS,
                    provider: text("provider").map(str::to_string),
                };
                self.push(title, body, level, origin, event.ts_ms, announce);
            }
            ("terminal", "created") => {
                if let (Some(id), Some(title)) = (text("id"), text("title")) {
                    let mut state = self.lock();
                    if state.terminal_titles.len() >= TRACKED_TERMINALS_MAX {
                        state.terminal_titles.clear();
                    }
                    state
                        .terminal_titles
                        .insert(id.to_string(), title.to_string());
                }
            }
            ("terminal", "exited") => {
                let Some(id) = text("id").map(str::to_string) else {
                    return;
                };
                let code = exit_code(&event.payload);
                let ts_ms = event.ts_ms;
                // Wait for a late `agents` / `started` before deciding.
                let weak: Weak<Self> = Arc::downgrade(self);
                let grace = self.grace;
                tokio::spawn(async move {
                    tokio::time::sleep(grace).await;
                    if let Some(inner) = weak.upgrade() {
                        inner.terminal_exited(&id, code, ts_ms);
                    }
                });
            }
            _ => {}
        }
    }

    fn terminal_exited(&self, id: &str, code: Option<i64>, ts_ms: u64) {
        let (rule, is_agent, title) = {
            let mut state = self.lock();
            (
                state.settings.terminals,
                state.agent_terminals.remove(id),
                state.terminal_titles.remove(id),
            )
        };
        if is_agent {
            return;
        }
        // `None` means the terminal was killed, which the user did themselves.
        let Some(code) = code else { return };
        let wanted = match rule {
            TerminalRule::Off => false,
            TerminalRule::Failures => code != 0,
            TerminalRule::All => true,
        };
        if !wanted {
            return;
        }
        let name = title
            .map(|t| clean(&t, false))
            .filter(|t| !t.is_empty())
            .unwrap_or_else(|| "Terminal".to_string());
        let (title, level) = if code == 0 {
            (format!("{name} finished"), Level::Success)
        } else {
            (format!("{name} exited with code {code}"), Level::Error)
        };
        self.push(
            truncate(&title, TITLE_MAX),
            String::new(),
            level,
            SOURCE_TERMINAL.into(),
            ts_ms,
            true,
        );
    }
}

fn exit_code(payload: &Value) -> Option<i64> {
    payload.get("exit_code").and_then(Value::as_i64)
}

/// Title, body and level for an agent that finished.
fn agent_finished(
    provider: Option<&str>,
    worktree: Option<&str>,
    code: Option<i64>,
    crashed: bool,
) -> (String, String, Level) {
    let provider = provider.map(|p| clean(p, false)).unwrap_or_default();
    let provider = if provider.is_empty() {
        "Agent".to_string()
    } else {
        provider
    };
    let worktree = worktree.map(|w| clean(w, false)).unwrap_or_default();
    // The folder name is enough for the title; the full path goes in the body.
    let folder = Path::new(&worktree)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let place = if folder.is_empty() {
        String::new()
    } else {
        format!(" in {folder}")
    };
    let (title, detail, level) = match code {
        Some(0) => (format!("{provider} finished{place}"), None, Level::Success),
        Some(code) => (
            format!("{provider} failed{place}"),
            Some(format!("Exit code {code}")),
            Level::Error,
        ),
        None if crashed => (
            format!("{provider} ended unexpectedly{place}"),
            Some("It crashed, or was killed from outside the app".to_string()),
            Level::Error,
        ),
        None => (format!("{provider} stopped{place}"), None, Level::Info),
    };
    let body = match (detail, worktree.is_empty()) {
        (Some(detail), false) => format!("{detail}\n{worktree}"),
        (Some(detail), true) => detail,
        (None, _) => worktree,
    };
    (
        truncate(&title, TITLE_MAX),
        truncate(&body, BODY_MAX),
        level,
    )
}

/// Drops control characters and surrounding whitespace. Line breaks survive
/// only in multi-line text; in a single line they become spaces.
fn clean(text: &str, multiline: bool) -> String {
    let cleaned: String = text
        .chars()
        .filter_map(|c| match c {
            '\n' if multiline => Some('\n'),
            '\n' | '\t' | '\r' => Some(' '),
            c if c.is_control() => None,
            c => Some(c),
        })
        .collect();
    cleaned.trim().to_string()
}

/// Cuts `text` to at most `max` characters, ending with an ellipsis if cut.
fn truncate(text: &str, max: usize) -> String {
    if text.chars().count() <= max {
        return text.to_string();
    }
    let mut cut: String = text.chars().take(max.saturating_sub(1)).collect();
    cut.push('…');
    cut
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
