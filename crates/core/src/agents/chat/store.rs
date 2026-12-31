//! Chat sessions on disk: one file per chat under `data_dir/agents/chats/`.
//!
//! A file holds what is needed to list the chat again after the daemon
//! restarts and to carry it on: the session, the provider's own session id and
//! the transcript. It is the user's conversation and nothing else: no line
//! from the CLI is kept whole and no credential is in it.
//!
//! Writing is write-through. A change to the transcript marks the chat dirty,
//! and the service writes every dirty chat a moment later, so a stream of text
//! is a few writes, not one per piece. A change to the session itself (a turn
//! began or ended, a request is waiting) is written at once: those decide what
//! happens to the chat after a restart. A chat that could not be written is
//! tried again, after longer and longer waits, until it is.

use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, MutexGuard};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tokio::sync::Notify;
use workspace_protocol::agents::{ChatItem, ChatSession, ChatStatus};

use super::fork::Lineage;
use crate::{Error, Result};

/// Version of the file's shape. A file with another version is skipped.
const VERSION: u32 = 1;
/// How long after its first failure a chat is written again. Each failure
/// after that doubles the wait, up to [`LONGEST_RETRY`].
const FIRST_RETRY: Duration = Duration::from_secs(1);
const LONGEST_RETRY: Duration = Duration::from_secs(60);
/// Threads that read the saved chats at the start, at most.
const MOST_READERS: usize = 8;

/// One chat as it is kept on disk.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(super) struct Saved {
    pub version: u32,
    /// The provider's display name, for messages when it is gone.
    pub provider_name: String,
    /// The provider CLI's own id for the conversation: what it is resumed by.
    #[serde(default)]
    pub provider_session: Option<String>,
    /// `running` says whether the agent's process was alive, and `status`
    /// whether it was in the middle of a turn.
    pub session: ChatSession,
    /// The provider's CLI would not pick the conversation up again, so the
    /// chat is not started again.
    #[serde(default)]
    pub resume_refused: bool,
    /// Status when no turn is running.
    pub resting: ChatStatus,
    /// Number of the first item in `items`.
    pub first_item: u64,
    pub next_item: u64,
    pub items: Vec<ChatItem>,
    /// What the app still has to tell the agent with its next message: to
    /// make a worktree for the work, or that the work was given one.
    #[serde(default)]
    pub note: Option<String>,
    /// The shell commands the person ran that the agent is told of with its
    /// next message.
    #[serde(default)]
    pub untold: super::shell::Untold,
    /// What it takes to copy the chat, and to be a copy.
    #[serde(default)]
    pub lineage: Lineage,
    /// See `State::workflow_dirs`.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub workflow_dirs: BTreeMap<String, String>,
    /// When a person last had the chat open, in milliseconds since the Unix
    /// epoch. Kept to the hour.
    #[serde(default)]
    pub opened_at_ms: u64,
    /// How often the chat has gone on by itself after a usage limit since a
    /// person last wrote.
    #[serde(default)]
    pub limit_tries: u32,
}

impl Saved {
    pub fn new(
        provider_name: String,
        provider_session: Option<String>,
        session: ChatSession,
        resting: ChatStatus,
        first_item: u64,
        next_item: u64,
        items: Vec<ChatItem>,
    ) -> Self {
        Self {
            version: VERSION,
            provider_name,
            provider_session,
            session,
            resume_refused: false,
            resting,
            first_item,
            next_item,
            items,
            note: None,
            untold: super::shell::Untold::default(),
            lineage: Lineage::default(),
            workflow_dirs: BTreeMap::new(),
            opened_at_ms: 0,
            limit_tries: 0,
        }
    }
}

/// When a chat that could not be written is tried again.
struct Retry {
    wait: Duration,
    due: Instant,
}

pub(super) struct Store {
    dir: PathBuf,
    dirty: Mutex<HashSet<String>>,
    /// The chats that were dirty and are being written.
    busy: Mutex<HashSet<String>>,
    /// The chats whose last write failed.
    failed: Mutex<HashMap<String, Retry>>,
    /// Tells [`Store::retry_due`] that `failed` has changed.
    rescheduled: Notify,
    /// [`FIRST_RETRY`], except in tests.
    pub(super) first_retry: Duration,
    /// Held by whoever writes the dirty chats, from the copy of the first to
    /// the last file, so that an older copy never lands after a newer one.
    saving: Mutex<()>,
    /// Held while a file is written or deleted, so that a copy of a chat never
    /// lands after its removal. Never held while waiting for a chat.
    writing: Mutex<()>,
    /// Once set, only the last copy of each chat is written: the daemon is
    /// going away, and what happens to the agents from here on is not the
    /// chats' story.
    frozen: AtomicBool,
    closed: AtomicBool,
    /// Wakes the task that writes dirty chats.
    wake: Notify,
    /// Set when a dirty chat should not wait to be written.
    urgent: AtomicBool,
    /// Ends the wait of the writing task.
    hurry: Notify,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            dirty: Mutex::new(HashSet::new()),
            busy: Mutex::new(HashSet::new()),
            saving: Mutex::new(()),
            failed: Mutex::new(HashMap::new()),
            rescheduled: Notify::new(),
            first_retry: FIRST_RETRY,
            writing: Mutex::new(()),
            frozen: AtomicBool::new(false),
            closed: AtomicBool::new(false),
            wake: Notify::new(),
            urgent: AtomicBool::new(false),
            hurry: Notify::new(),
        }
    }

    /// The chat changed and should be written soon.
    pub fn mark(&self, id: &str) {
        let mut dirty = self.dirty.lock().unwrap();
        if dirty.contains(id) {
            return;
        }
        let first = dirty.is_empty();
        dirty.insert(id.to_string());
        if first {
            self.wake.notify_one();
        }
    }

    /// The chat changed in a way that should be on disk at once.
    pub fn mark_now(&self, id: &str) {
        self.dirty.lock().unwrap().insert(id.to_string());
        self.urgent.store(true, Ordering::SeqCst);
        self.wake.notify_one();
        self.hurry.notify_one();
    }

    /// Resolves after `delay`, or sooner if a chat was marked with
    /// [`Store::mark_now`].
    pub async fn settle(&self, delay: Duration) {
        if !self.urgent.swap(false, Ordering::SeqCst) {
            tokio::select! {
                _ = tokio::time::sleep(delay) => {}
                _ = self.hurry.notified() => {}
            }
        }
        self.urgent.store(false, Ordering::SeqCst);
    }

    /// The changed chats, for whoever writes them now. Each counts as unsaved
    /// until [`Store::taken_care_of`].
    pub fn take_dirty(&self) -> HashSet<String> {
        let mut dirty = self.dirty.lock().unwrap();
        self.busy.lock().unwrap().extend(dirty.iter().cloned());
        std::mem::take(&mut *dirty)
    }

    /// The chat was written, or could not be and is tried again, or is gone.
    pub fn taken_care_of(&self, id: &str) {
        self.busy.lock().unwrap().remove(id);
    }

    /// True if the chat has a change that is not known to be on disk.
    pub fn unsaved(&self, id: &str) -> bool {
        // In the order a chat goes through them.
        self.dirty.lock().unwrap().contains(id)
            || self.busy.lock().unwrap().contains(id)
            || self.failed.lock().unwrap().contains_key(id)
    }

    /// The chat could not be written at `now`: it is tried again later. True
    /// if its write before this one had not failed.
    pub fn write_failed(&self, id: &str, now: Instant) -> bool {
        let mut failed = self.failed.lock().unwrap();
        let before = failed.get(id).map(|retry| retry.wait);
        let wait = before.map_or(self.first_retry, |wait| (wait * 2).min(LONGEST_RETRY));
        let due = now + wait;
        failed.insert(id.to_string(), Retry { wait, due });
        self.rescheduled.notify_one();
        before.is_none()
    }

    /// The chat was written, or is gone: there is nothing to try again. True
    /// if its last write had failed.
    pub fn forget_failure(&self, id: &str) -> bool {
        self.failed.lock().unwrap().remove(id).is_some()
    }

    /// The chats to try again: those whose wait is over at `now`, or with
    /// `None` all of them.
    pub fn retries(&self, now: Option<Instant>) -> Vec<String> {
        let failed = self.failed.lock().unwrap();
        let due = failed
            .iter()
            .filter(|(_, retry)| now.is_none_or(|now| retry.due <= now));
        due.map(|(id, _)| id.clone()).collect()
    }

    /// Resolves when a chat that could not be written is to be tried again.
    pub async fn retry_due(&self) {
        loop {
            let next = self.failed.lock().unwrap().values().map(|it| it.due).min();
            let Some(next) = next else {
                self.rescheduled.notified().await;
                continue;
            };
            tokio::select! {
                _ = tokio::time::sleep_until(next.into()) => return,
                _ = self.rescheduled.notified() => {}
            }
        }
    }

    pub fn saving(&self) -> MutexGuard<'_, ()> {
        self.saving.lock().unwrap()
    }

    pub fn writing(&self) -> MutexGuard<'_, ()> {
        self.writing.lock().unwrap()
    }

    pub fn frozen(&self) -> bool {
        self.frozen.load(Ordering::SeqCst)
    }

    pub fn freeze(&self) {
        self.frozen.store(true, Ordering::SeqCst);
    }

    /// The service is gone; the writing task should end.
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.wake.notify_one();
        self.hurry.notify_one();
    }

    pub fn closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Resolves when a chat has been marked (or the store closed).
    pub async fn woken(&self) {
        self.wake.notified().await;
    }

    fn path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    /// Writes to a temporary file and renames it, so a crash never leaves a
    /// half-written chat.
    pub fn write(&self, saved: &Saved) -> Result<()> {
        if !is_file_name(&saved.session.id) {
            return Err(Error::other("the chat's id cannot name a file"));
        }
        std::fs::create_dir_all(&self.dir)?;
        let path = self.path(&saved.session.id);
        let temporary = path.with_extension("json.tmp");
        let bytes = serde_json::to_vec(saved).map_err(Error::other)?;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            // A conversation is the user's own: not for other accounts.
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(&bytes)?;
        drop(file);
        std::fs::rename(&temporary, &path)?;
        Ok(())
    }

    pub fn delete(&self, id: &str) {
        self.forget_failure(id);
        if !is_file_name(id) {
            return;
        }
        let path = self.path(id);
        for path in [path.with_extension("json.tmp"), path] {
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    tracing::warn!(%error, chat = id, "could not delete a saved chat")
                }
            }
        }
    }

    /// Every chat that can be read, oldest first, and whether that is every
    /// chat there is. One that cannot be read is logged and skipped; its file
    /// is left alone.
    pub fn load_all(&self) -> (Vec<Saved>, bool) {
        let entries = match std::fs::read_dir(&self.dir) {
            Ok(entries) => entries,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return (Vec::new(), true)
            }
            Err(error) => {
                tracing::warn!(%error, "could not read the saved chats");
                return (Vec::new(), false);
            }
        };
        let mut paths = Vec::new();
        let mut complete = true;
        for entry in entries {
            let Ok(entry) = entry else {
                complete = false;
                continue;
            };
            let path = entry.path();
            if path.extension().and_then(|extension| extension.to_str()) == Some("json") {
                paths.push(path);
            }
        }
        let mut chats = Vec::with_capacity(paths.len());
        for (path, loaded) in load_each(&paths) {
            match loaded {
                Ok(saved) => chats.push(saved),
                // Only the file's name and what is wrong with its shape: never
                // its content.
                Err(error) => {
                    complete = false;
                    tracing::warn!(
                        file = %path.display(),
                        %error,
                        "skipped a saved chat that could not be read"
                    );
                }
            }
        }
        chats.sort_by(|a, b| {
            (a.session.started_at_ms, &a.session.id).cmp(&(b.session.started_at_ms, &b.session.id))
        });
        (chats, complete)
    }
}

/// Reads the files on several threads, in no particular order. Nothing else
/// happens until every chat is back, and each file is a whole transcript.
fn load_each(paths: &[PathBuf]) -> Vec<(&Path, Result<Saved>)> {
    let threads = std::thread::available_parallelism()
        .map_or(1, |cores| cores.get())
        .min(MOST_READERS)
        .min(paths.len());
    if threads < 2 {
        return paths.iter().map(|path| (&**path, load(path))).collect();
    }
    let next = AtomicUsize::new(0);
    // Each takes the next file when it is done with one: sizes differ a lot.
    let read = || {
        let mut loaded = Vec::new();
        while let Some(path) = paths.get(next.fetch_add(1, Ordering::Relaxed)) {
            loaded.push((&**path, load(path)));
        }
        loaded
    };
    std::thread::scope(|scope| {
        // A thread that cannot be had is done without: this one reads them all.
        let others: Vec<_> = (1..threads)
            .filter_map(|_| {
                std::thread::Builder::new()
                    .name("chat-load".into())
                    .spawn_scoped(scope, read)
                    .ok()
            })
            .collect();
        let mut loaded = read();
        for other in others {
            match other.join() {
                Ok(more) => loaded.extend(more),
                Err(panic) => std::panic::resume_unwind(panic),
            }
        }
        loaded
    })
}

fn load(path: &Path) -> Result<Saved> {
    let bytes = std::fs::read(path)?;
    let saved: Saved = serde_json::from_slice(&bytes).map_err(Error::other)?;
    if saved.version != VERSION {
        return Err(Error::other(format!(
            "version {} is not one this build reads",
            saved.version
        )));
    }
    let named = path.file_stem().and_then(|stem| stem.to_str());
    if named != Some(saved.session.id.as_str()) || !is_file_name(&saved.session.id) {
        return Err(Error::other("the file is not named after its chat"));
    }
    Ok(saved)
}

/// True if `id` is safe as a file name: ours are UUIDs.
fn is_file_name(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}
