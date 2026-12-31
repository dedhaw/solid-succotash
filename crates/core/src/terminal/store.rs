//! What terminals leave on disk, so they can come back after the daemon
//! restarts.
//!
//! Each terminal has two files in `data_dir/terminal/`:
//!
//! - `<id>.json`: what it is ([`Meta`]): title, directory, place in the list,
//!   whether it is the user's shell, and how it ended if it has.
//! - `<id>.log`: its scrollback, as raw bytes.
//!
//! What a terminal was running (program, arguments, environment) is never
//! written: a restored terminal either gets a fresh shell or stays ended, so
//! nothing here could start a command again, and no environment value (which
//! may be a secret) reaches the disk. The scrollback is whatever was on screen,
//! so the files are readable by the owner only.
//!
//! Output is saved a moment after it arrives (`debounce`), by a thread of this
//! module: the thread that reads a pty only sets a flag. Starting, ending and
//! removing a terminal are written at once.
//!
//! Once [`Store::freeze`] has been called nothing is written any more. The
//! daemon freezes the store before it goes away, because its going away kills
//! every process: recording those as "ended" would leave nothing to restore.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex, Weak};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use super::{lock, State};

/// What is kept about one terminal besides its output.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Meta {
    pub id: String,
    pub title: String,
    pub cwd: String,
    /// True for the user's own shell: a terminal started without a program.
    pub shell: bool,
    /// Creation order, for a stable list.
    pub seq: u64,
    /// Whether the process had ended when this was written.
    #[serde(default)]
    pub ended: bool,
    /// Its exit code; null while running and when it was killed.
    #[serde(default)]
    pub exit_code: Option<i32>,
}

/// A terminal as read back from disk.
pub(super) struct Saved {
    pub meta: Meta,
    pub scrollback: Vec<u8>,
}

/// A terminal the store writes: what does not change, and where to read the
/// rest.
struct Tracked {
    meta: Meta,
    state: Arc<Mutex<State>>,
    /// Set when output arrived that has not been written yet.
    dirty: Arc<AtomicBool>,
}

struct Inner {
    frozen: bool,
    tracked: HashMap<String, Tracked>,
}

pub(super) struct Store {
    dir: PathBuf,
    /// Held across every file write and removal, so a save that is under way
    /// can never bring back a terminal that is being removed.
    inner: Mutex<Inner>,
    /// Wakes the saving thread. `None` when there is no thread and pending
    /// output is written only by [`Store::flush`].
    wake: Option<Mutex<mpsc::Sender<()>>>,
}

/// True for an id that is safe to use as a file name.
pub(super) fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_')
}

impl Store {
    /// Opens the store in `dir` and reads what was saved there, in list order.
    ///
    /// With a `debounce`, pending output is written that long after it
    /// arrives. Without one, only [`Store::flush`] writes it.
    pub(super) fn open(dir: PathBuf, debounce: Option<Duration>) -> (Arc<Self>, Vec<Saved>) {
        let saved = load(&dir);
        let (wake, woken) = match debounce {
            Some(_) => {
                let (wake, woken) = mpsc::channel();
                (Some(Mutex::new(wake)), Some(woken))
            }
            None => (None, None),
        };
        let store = Arc::new(Self {
            dir,
            inner: Mutex::new(Inner {
                frozen: false,
                tracked: HashMap::new(),
            }),
            wake,
        });
        if let (Some(debounce), Some(woken)) = (debounce, woken) {
            let weak = Arc::downgrade(&store);
            let started = std::thread::Builder::new()
                .name("terminal-save".into())
                .spawn(move || save_when_woken(&weak, &woken, debounce));
            if let Err(error) = started {
                tracing::warn!(%error, "terminal output will only be saved when terminals end");
            }
        }
        (store, saved)
    }

    /// Starts keeping a terminal, and writes what it is now.
    pub(super) fn track(&self, meta: Meta, state: Arc<Mutex<State>>, dirty: Arc<AtomicBool>) {
        let mut inner = lock(&self.inner);
        if inner.frozen {
            return;
        }
        let tracked = Tracked { meta, state, dirty };
        self.write(&tracked);
        inner.tracked.insert(tracked.meta.id.clone(), tracked);
    }

    /// Starts keeping a terminal that was just read back from disk, without
    /// writing it again.
    pub(super) fn keep(&self, meta: Meta, state: Arc<Mutex<State>>, dirty: Arc<AtomicBool>) {
        let mut inner = lock(&self.inner);
        if !inner.frozen {
            inner
                .tracked
                .insert(meta.id.clone(), Tracked { meta, state, dirty });
        }
    }

    /// Wakes the saving thread: a terminal has output that is not written
    /// yet. The terminal's reader calls this for the first piece of output
    /// since the last save, after setting the terminal's `dirty` flag under
    /// the lock that guards its output.
    pub(super) fn wake(&self) {
        if let Some(wake) = &self.wake {
            // Fails only when the saving thread is gone.
            let _ = lock(wake).send(());
        }
    }

    /// Writes one terminal now: its process just ended.
    pub(super) fn save(&self, id: &str) {
        let inner = lock(&self.inner);
        if inner.frozen {
            return;
        }
        if let Some(tracked) = inner.tracked.get(id) {
            self.write(tracked);
        }
    }

    /// Writes every terminal that has unwritten output.
    pub(super) fn flush(&self) {
        let inner = lock(&self.inner);
        if inner.frozen {
            return;
        }
        for tracked in inner.tracked.values() {
            if tracked.dirty.load(Ordering::Acquire) {
                self.write(tracked);
            }
        }
    }

    /// Stops keeping a terminal and deletes its files.
    pub(super) fn forget(&self, id: &str) {
        let mut inner = lock(&self.inner);
        if inner.frozen {
            return;
        }
        inner.tracked.remove(id);
        for path in [self.meta_path(id), self.log_path(id)] {
            match std::fs::remove_file(&path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => {
                    tracing::warn!(path = %path.display(), %error, "could not delete a saved terminal");
                }
            }
        }
    }

    /// Writes what is pending, then never writes again.
    pub(super) fn freeze(&self) {
        let mut inner = lock(&self.inner);
        if inner.frozen {
            return;
        }
        for tracked in inner.tracked.values() {
            if tracked.dirty.load(Ordering::Acquire) {
                self.write(tracked);
            }
        }
        inner.frozen = true;
        inner.tracked.clear();
    }

    fn meta_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.json"))
    }

    fn log_path(&self, id: &str) -> PathBuf {
        self.dir.join(format!("{id}.log"))
    }

    /// Writes a terminal's output and then what it is. Called with `inner`
    /// locked.
    fn write(&self, tracked: &Tracked) {
        let (scrollback, exit) = {
            let state = lock(&tracked.state);
            // Cleared under the lock the reader sets it under, together with
            // taking the copy: the flag is clear exactly when everything the
            // terminal has shown is in the copy. Output that arrives after
            // this sets it again.
            tracked.dirty.store(false, Ordering::Release);
            (state.scrollback.to_vec(), state.exit)
        };
        let meta = Meta {
            ended: exit.is_some(),
            exit_code: exit.flatten(),
            ..tracked.meta.clone()
        };
        let id = &meta.id;
        let written = prepare_dir(&self.dir)
            .and_then(|()| write_private(&self.log_path(id), &scrollback))
            .and_then(|()| {
                let json = serde_json::to_vec_pretty(&meta).map_err(std::io::Error::other)?;
                write_private(&self.meta_path(id), &json)
            });
        if let Err(error) = written {
            tracing::warn!(terminal = %id, %error, "could not save a terminal");
        }
    }
}

/// The saving thread: after output arrived, waits `debounce` for more of it
/// and writes everything pending in one go. Ends when the store is gone.
fn save_when_woken(store: &Weak<Store>, woken: &mpsc::Receiver<()>, debounce: Duration) {
    while woken.recv().is_ok() {
        std::thread::sleep(debounce);
        // One save covers every wake-up that arrived meanwhile.
        while woken.try_recv().is_ok() {}
        match store.upgrade() {
            Some(store) => store.flush(),
            None => break,
        }
    }
}

fn prepare_dir(dir: &Path) -> std::io::Result<()> {
    if dir.is_dir() {
        return Ok(());
    }
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

/// Writes to a temporary file and renames it, so a crash never leaves half a
/// file. The file is readable by its owner only.
fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;

    let mut temporary = path.as_os_str().to_owned();
    temporary.push(".tmp");
    let temporary = PathBuf::from(temporary);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&temporary)?;
    file.write_all(bytes)?;
    drop(file);
    std::fs::rename(&temporary, path)
}

/// Every terminal saved in `dir`, in list order. Whatever cannot be read is
/// reported in the log and left out: one bad file never costs the others, and
/// never stops the daemon from starting.
fn load(dir: &Path) -> Vec<Saved> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            tracing::warn!(dir = %dir.display(), %error, "cannot read saved terminals; starting with none");
            return Vec::new();
        }
    };
    let mut saved = Vec::new();
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|ext| ext.to_str()) != Some("json") {
            continue;
        }
        match load_one(&path) {
            Ok(terminal) => saved.push(terminal),
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "ignoring a saved terminal that cannot be read");
            }
        }
    }
    saved.sort_by(|a, b| (a.meta.seq, &a.meta.id).cmp(&(b.meta.seq, &b.meta.id)));
    saved
}

fn load_one(path: &Path) -> Result<Saved, String> {
    let bytes = std::fs::read(path).map_err(|error| error.to_string())?;
    let meta: Meta = serde_json::from_slice(&bytes).map_err(|error| error.to_string())?;
    // The id names files, so it has to be the one this file is named after.
    let stem = path.file_stem().and_then(|stem| stem.to_str());
    if !valid_id(&meta.id) || stem != Some(meta.id.as_str()) {
        return Err(format!("unexpected terminal id {:?}", meta.id));
    }
    let scrollback = match std::fs::read(path.with_extension("log")) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(format!("its output cannot be read: {error}")),
    };
    Ok(Saved { meta, scrollback })
}
