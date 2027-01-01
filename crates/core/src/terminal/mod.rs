//! Pseudo-terminals owned by the daemon.
//!
//! A terminal is a process attached to a pty. The daemon owns it, not a
//! window, so it keeps running when every client disconnects and any number of
//! clients (another window, a phone) can attach to the same one. Each terminal
//! keeps the most recent output so a client that attaches later sees what
//! happened before it arrived.
//!
//! Each terminal runs three plain threads, because pty I/O is blocking:
//! a reader (pty output into the scrollback), a writer (queued input into the
//! pty) and a waiter (owns the child, notices the exit, carries out kills).
//!
//! Attached clients do not get a queue each. A client remembers how far into
//! the terminal's output it has read and takes everything newer from the
//! scrollback whenever it is ready for more ([`LiveOutput`]). A burst of output
//! therefore reaches a client as a few large pieces, a slow client costs no
//! memory and holds nobody back, and a client that falls further behind than
//! the scrollback is told so instead of silently missing bytes.
//!
//! Other features start processes through [`Spawner`], which this service
//! implements. See `docs/features/terminal.md`.
//!
//! Terminals are saved under `data_dir/terminal/` ([`store`]) and come back
//! when the daemon starts again: the user's shells as new shells under the
//! same id with their old output above the new prompt, everything else as
//! ended with its output. A command is never started again by this service
//! itself; a feature that knows how to continue one (an agent session) does it
//! through [`Spawner::respawn`].

mod activity;
#[cfg(unix)]
pub(crate) mod family;
mod modes;
mod scrollback;
#[cfg(unix)]
pub(crate) mod signal;
mod status;
mod store;

/// Variables by which other terminals tell programs who they are.
const FOREIGN_TERMINAL_VARS: &[&str] = &[
    "TERM_PROGRAM",
    "TERM_PROGRAM_VERSION",
    "TERM_SESSION_ID",
    "ITERM_SESSION_ID",
    "ITERM_PROFILE",
    "LC_TERMINAL",
    "LC_TERMINAL_VERSION",
    "KITTY_WINDOW_ID",
    "KITTY_PID",
    "WEZTERM_PANE",
    "WEZTERM_EXECUTABLE",
    "GHOSTTY_RESOURCES_DIR",
    "GHOSTTY_BIN_DIR",
    "ALACRITTY_WINDOW_ID",
    "VSCODE_INJECTION",
    "VSCODE_GIT_IPC_HANDLE",
    "VTE_VERSION",
    "WT_SESSION",
];

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use tokio::sync::watch;
use workspace_protocol::agents::AgentReport;
use workspace_protocol::terminal::{
    CreateTerminal, TerminalActivity, TerminalCreated, TerminalExited, TerminalInfo, TerminalStatus,
};

use crate::blocking::blocking;
use crate::{Context, Error, EventBus, Result, SpawnRequest, Spawner};
use modes::Modes;
use scrollback::Scrollback;
use store::{Meta, Saved, Store};

/// Recent output kept per terminal for clients that attach later.
pub const SCROLLBACK_BYTES: usize = 256 * 1024;
/// Upper bound on terminals alive in one daemon, so a client in a loop cannot
/// exhaust ptys and processes.
pub const MAX_TERMINALS: usize = 256;

/// How long after output arrives it is written to disk. Short enough that a
/// crash loses next to nothing, long enough that a burst is one write.
const SAVE_DEBOUNCE: Duration = Duration::from_millis(500);
/// How often running terminals are asked what is in their foreground. A
/// command is reported once two samples in a row saw it, so what a prompt
/// runs for a moment (a git status) never shows.
const ACTIVITY_POLL: Duration = Duration::from_millis(500);

const DEFAULT_COLS: u16 = 80;
const DEFAULT_ROWS: u16 = 24;
const MAX_CELLS: u16 = 1000;
const MAX_TITLE_CHARS: usize = 120;
/// How often the waiter thread checks whether the process has ended.
const EXIT_POLL: Duration = Duration::from_millis(20);
/// After the process ends, how long to wait for the reader to drain the pty
/// before announcing the exit. Only reached when something else (a background
/// job) still holds the terminal open.
const DRAIN_TIMEOUT: Duration = Duration::from_millis(500);
/// How long a process gets to end after a hang-up before it is force-killed.
#[cfg(unix)]
const KILL_GRACE: Duration = Duration::from_millis(250);

/// Something a terminal emitted, as one attached client receives it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Output {
    /// Raw bytes written by the process: everything since this client's
    /// previous `Data` or `Reset`.
    Data(Vec<u8>),
    /// The client fell further behind than the scrollback reaches, so some
    /// output can no longer be given to it, or the terminal was cleared
    /// ([`Service::clear`]). These bytes are the whole current
    /// scrollback: the client should discard what it has shown and start again
    /// from them.
    Reset(Vec<u8>),
    /// The process ended; the code is `None` when it was killed.
    Exited(Option<i32>),
}

/// What a client gets when it attaches: everything needed to catch up, then
/// the live stream. Nothing is lost or duplicated between the two.
pub struct Attachment {
    /// Names the process in the terminal: another one after each start.
    pub process: String,
    /// Recent output from before the client attached.
    pub scrollback: Vec<u8>,
    /// `Some` if the process had already ended: `Some(None)` means killed.
    pub exit: Option<Option<i32>>,
    /// Live output from here on.
    pub output: LiveOutput,
}

/// One client's view of a terminal's output from the moment it attached.
pub struct LiveOutput {
    state: Arc<Mutex<State>>,
    changed: watch::Receiver<()>,
    /// Position in the terminal's output this client has been given up to.
    position: u64,
    /// How many times the terminal had been cleared by then.
    clears: u64,
    /// Whether this client has been told that the process ended.
    exit_seen: bool,
}

impl LiveOutput {
    /// Waits for the next thing to tell this client. Returns `None` once the
    /// terminal has been removed and everything it produced was delivered.
    ///
    /// All output produced since the previous call comes back as one piece, so
    /// a client that takes a while over each piece still keeps up with a
    /// burst. Safe to use in `tokio::select!`: nothing is lost if the future
    /// is dropped before it completes.
    pub async fn recv(&mut self) -> Option<Output> {
        loop {
            if let Some(output) = self.take() {
                return Some(output);
            }
            if self.changed.changed().await.is_err() {
                // The terminal is gone. Its last output and its exit may have
                // landed since the check above.
                return self.take();
            }
        }
    }

    fn take(&mut self) -> Option<Output> {
        let state = lock(&self.state);
        let end = state.scrollback.end();
        let clears = state.scrollback.clears();
        if clears != self.clears {
            self.clears = clears;
            self.position = end;
            return Some(Output::Reset(state.scrollback.replay()));
        }
        if end > self.position {
            let output = match state.scrollback.since(self.position) {
                Some(bytes) => Output::Data(bytes),
                None => Output::Reset(state.scrollback.replay()),
            };
            self.position = end;
            return Some(output);
        }
        match state.exit {
            Some(exit_code) if !self.exit_seen => {
                self.exit_seen = true;
                Some(Output::Exited(exit_code))
            }
            _ => None,
        }
    }
}

pub struct Service {
    ctx: Context,
    terminals: Arc<Mutex<HashMap<String, Terminal>>>,
    next_seq: AtomicU64,
    store: Arc<Store>,
}

/// What [`Service::with_options`] lets a caller change. Tests use it to not
/// depend on timing or on the developer's own shell.
#[derive(Debug, Clone)]
pub struct Options {
    /// How long after output arrives it is written to disk. With `None`
    /// nothing writes it in the background: call [`Service::flush`].
    pub save_debounce: Option<Duration>,
    /// Extra environment for the shells started in place of restored ones.
    pub restored_shell_env: Vec<(String, String)>,
    /// How often running terminals are asked what runs in them (`command`
    /// and `live_cwd` of [`TerminalInfo`]). With `None` nobody asks, and both
    /// stay as they were when the terminal started.
    pub activity_poll: Option<Duration>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            save_debounce: Some(SAVE_DEBOUNCE),
            restored_shell_env: Vec::new(),
            activity_poll: Some(ACTIVITY_POLL),
        }
    }
}

/// A terminal as the service holds it.
struct Terminal {
    shared: Arc<Shared>,
    /// `None` for a terminal restored as ended: it has output to show and no
    /// process ever started in this run of the daemon.
    process: Option<Process>,
}

/// The parts of a terminal's process the service acts on. Dropping it
/// (removal, or the service itself going away) closes the pty and makes the
/// waiter thread kill the process, so no process outlives the daemon's
/// interest in it.
struct Process {
    /// Shared so that it can be used without holding the lock on the list of
    /// terminals: every client needs that one, and asking a pty anything can
    /// wait for the process in it.
    master: Arc<Mutex<Box<dyn MasterPty + Send>>>,
    /// The process the terminal started, when the system gave it an id.
    pid: Option<i32>,
    input: Mutex<mpsc::Sender<Input>>,
    kill: Mutex<mpsc::Sender<()>>,
}

/// Something for the process to read.
enum Input {
    Typed(Vec<u8>),
    /// The answer to an agent that asks whether its reports are understood.
    Answer,
}

/// The parts of a terminal its threads share with the service.
struct Shared {
    id: String,
    /// See [`Attachment::process`].
    process: String,
    title: String,
    cwd: String,
    /// Creation order, for a stable list.
    seq: u64,
    /// True for the user's own shell: a terminal started without a program.
    shell: bool,
    state: Arc<Mutex<State>>,
    /// Signalled, after `state` changed, to wake attached clients.
    changed: watch::Sender<()>,
    events: EventBus,
    store: Arc<Store>,
    /// Set when output arrived that is not saved yet.
    dirty: Arc<AtomicBool>,
    /// When the process last printed something or was sent input, in
    /// milliseconds since the Unix epoch. 0: neither yet.
    active_at_ms: AtomicU64,
    /// True once the terminal was removed. `activity` is published under
    /// this lock, so none follows a removal.
    removed: Mutex<bool>,
    /// What runs in the terminal, as last sampled.
    activity: Mutex<Activity>,
    /// How often the agent in it is passed on and answered.
    pace: Mutex<status::Pace>,
    /// An answer to the agent is not written yet.
    answer_waits: AtomicBool,
}

/// What a terminal's process is doing, as the sampler last saw it.
#[derive(Debug, Default, Clone, PartialEq, Eq)]
struct Activity {
    /// Command line of the foreground job, when it is not the terminal's own
    /// process (a shell at its prompt).
    command: Option<String>,
    /// Folder the foreground process is in.
    live_cwd: Option<String>,
    /// The foreground process the last sample saw that was not the
    /// terminal's own: a command is only reported the second time running.
    seen: Option<i32>,
    /// The process `command` was read from. While that job is still in
    /// front and can no longer be read (the first program of a pipeline has
    /// ended, the rest runs on), the command stands.
    named: Option<i32>,
    /// A folder the last sample saw that is not `live_cwd` yet: it becomes
    /// that when the next sample sees it too, so a script that changes
    /// folder all the time is not reported at every step.
    moving: Option<String>,
}

struct State {
    scrollback: Scrollback,
    /// `Some` once the process has ended.
    exit: Option<Option<i32>>,
    /// What the agent in it last said it is doing.
    report: Option<AgentReport>,
}

/// A validated request to start a terminal.
struct Spec {
    cwd: Option<PathBuf>,
    program: Option<String>,
    args: Vec<String>,
    env: Vec<(String, String)>,
    cols: Option<u16>,
    rows: Option<u16>,
    title: Option<String>,
    /// Listen to what the program says it is doing.
    reports: bool,
}

/// The terminal a process is started as.
enum Place {
    /// A new terminal: a new id at the end of the list.
    New,
    /// A terminal that existed before: its id, its place in the list, and the
    /// output to show above what the new process prints.
    Again {
        id: String,
        seq: Option<u64>,
        scrollback: Vec<u8>,
    },
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic while holding one of these locks leaves data that is still
    // consistent (byte buffers, handles), so keep serving.
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Service {
    /// Brings back the terminals saved in `data_dir/terminal/`, then serves.
    pub fn new(ctx: Context) -> Self {
        Self::with_options(ctx, Options::default())
    }

    /// Like [`Service::new`], with some of its behaviour replaced.
    pub fn with_options(ctx: Context, options: Options) -> Self {
        let (store, saved) = Store::open(ctx.data_dir.join("terminal"), options.save_debounce);
        let service = Self {
            ctx,
            terminals: Arc::new(Mutex::new(HashMap::new())),
            next_seq: AtomicU64::new(0),
            store,
        };
        if let Some(every) = options.activity_poll {
            watch_activity(Arc::downgrade(&service.terminals), every);
        }
        for terminal in saved.into_iter().take(MAX_TERMINALS) {
            service.restore(terminal, &options.restored_shell_env);
        }
        service
    }

    /// Writes output that is not on disk yet.
    pub fn flush(&self) {
        self.store.flush();
    }

    /// Writes what is pending and then stops saving for good. Call it before
    /// the daemon goes away: its processes are killed then, and that must not
    /// be remembered as their having ended, or nothing would be restored.
    ///
    /// Then ends every command that runs and all it started, which takes at
    /// most twice `KILL_GRACE`. The system only hangs up on the command itself
    /// when the daemon goes: what an agent runs in a process group of its own
    /// would go on without it.
    pub fn shutdown(&self) {
        self.store.freeze();
        #[cfg(unix)]
        self.end_commands();
    }

    #[cfg(unix)]
    fn end_commands(&self) {
        let (commands, leaders): (Vec<i32>, Vec<_>) = lock(&self.terminals)
            .values()
            .filter(|terminal| !terminal.shared.shell)
            .filter(|terminal| lock(&terminal.shared.state).exit.is_none())
            .filter_map(|terminal| terminal.process.as_ref()?.pid)
            // One that ended just now has an id that can be another's.
            .filter_map(|pid| Some((pid, family::member(pid)?)))
            .unzip();
        let started: Vec<_> = commands
            .iter()
            .flat_map(|pid| family::descendants(*pid))
            .collect();
        for group in &commands {
            signal::send_to_group(*group, signal::Signal::HangUp);
        }
        family::wait_until_gone(&leaders, std::time::Instant::now() + KILL_GRACE);
        family::kill(&leaders);
        end_family(&started);
    }

    /// Starts a terminal and publishes `terminal` / `created`.
    pub fn create(&self, request: CreateTerminal) -> Result<TerminalInfo> {
        self.start(
            Spec {
                cwd: request.cwd.map(PathBuf::from),
                program: request.program,
                args: request.args,
                env: request.env.into_iter().collect(),
                cols: request.cols,
                rows: request.rows,
                title: request.title,
                reports: false,
            },
            Place::New,
        )
    }

    /// Brings one saved terminal back.
    ///
    /// The user's shell that was running gets a new shell under the same id,
    /// in the same directory (the home directory if that one is gone), with
    /// its old output above the new prompt. Everything else comes back ended:
    /// a shell that had ended, and any command, whether it had ended or was
    /// cut off by the daemon stopping. A command is never run again here.
    fn restore(&self, saved: Saved, shell_env: &[(String, String)]) {
        let Saved { meta, scrollback } = saved;
        // The number is read from a file: it can be anything, the largest too.
        self.next_seq
            .fetch_max(meta.seq.saturating_add(1), Ordering::Relaxed);
        if lock(&self.terminals).contains_key(&meta.id) {
            return;
        }
        let cut_off = !meta.ended;
        if meta.shell && cut_off {
            let cwd = PathBuf::from(&meta.cwd);
            // The line is left out above a shell that had shown nothing yet,
            // unless it has something to explain: why this is another folder.
            let (cwd, note, always) = if cwd.is_absolute() && cwd.is_dir() {
                (Some(cwd), "restored: new shell".to_string(), false)
            } else {
                (
                    None,
                    format!("restored: new shell (\"{}\" is gone)", meta.cwd),
                    true,
                )
            };
            let started = self.start(
                Spec {
                    cwd,
                    program: None,
                    args: Vec::new(),
                    env: shell_env.to_vec(),
                    cols: None,
                    rows: None,
                    title: Some(meta.title.clone()),
                    reports: false,
                },
                Place::Again {
                    id: meta.id.clone(),
                    seq: Some(meta.seq),
                    scrollback: with_note(scrollback.clone(), &note, always),
                },
            );
            match started {
                Ok(_) => return,
                Err(error) => {
                    tracing::warn!(terminal = %meta.id, %error, "could not restart a shell; restoring it as ended");
                }
            }
        }

        let mut seeded = Scrollback::new(SCROLLBACK_BYTES);
        seeded.push(&scrollback);
        if cut_off && !scrollback.is_empty() {
            seeded.push(&left_on(&scrollback));
        }
        let (changed, _) = watch::channel(());
        let shared = Arc::new(Shared {
            process: uuid::Uuid::new_v4().to_string(),
            id: meta.id.clone(),
            title: meta.title.clone(),
            cwd: meta.cwd.clone(),
            seq: meta.seq,
            shell: meta.shell,
            state: Arc::new(Mutex::new(State {
                scrollback: seeded,
                // Cut off counts as killed: no exit code.
                exit: Some(meta.exit_code.filter(|_| meta.ended)),
                report: None,
            })),
            changed,
            events: self.ctx.events.clone(),
            store: self.store.clone(),
            dirty: Arc::new(AtomicBool::new(false)),
            active_at_ms: AtomicU64::new(0),
            removed: Mutex::new(false),
            activity: Mutex::new(Activity::default()),
            pace: Mutex::default(),
            answer_waits: AtomicBool::new(false),
        });
        // Not written back: the files already say all of this, and a command
        // that was cut off stays "running" on disk until something (an agent
        // session) continues it or the user removes it.
        self.store
            .keep(shared.meta(), shared.state.clone(), shared.dirty.clone());
        lock(&self.terminals).insert(
            meta.id,
            Terminal {
                shared,
                process: None,
            },
        );
    }

    /// Every terminal that has not been removed, oldest first.
    pub fn list(&self) -> Vec<TerminalInfo> {
        let mut terminals: Vec<_> = lock(&self.terminals)
            .values()
            .map(|terminal| terminal.shared.clone())
            .collect();
        terminals.sort_by_key(|shared| shared.seq);
        terminals.iter().map(|shared| shared.info()).collect()
    }

    pub fn get(&self, id: &str) -> Result<TerminalInfo> {
        self.with(id, |terminal| Ok(terminal.shared.info()))
    }

    /// Sends input to the process, as if typed. Input for a process that has
    /// already ended is dropped.
    pub fn write(&self, id: &str, bytes: &[u8]) -> Result<()> {
        self.with(id, |terminal| {
            if let (Some(process), false) = (&terminal.process, bytes.is_empty()) {
                terminal.shared.touch();
                // Fails only when the writer thread is gone, i.e. the pty is closed.
                let _ = lock(&process.input).send(Input::Typed(bytes.to_vec()));
            }
            Ok(())
        })
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        let size = pty_size(Some(cols), Some(rows))?;
        let process = |terminal: &Terminal| terminal.process.as_ref().map(|it| it.master.clone());
        let Some(master) = self.with(id, |terminal| Ok(process(terminal)))? else {
            // Restored as ended: there is no pty to resize.
            return Ok(());
        };
        blocking("resize a terminal", || lock(&master).resize(size))
            .map_err(|error| Error::other(format!("could not resize terminal: {error}")))
    }

    /// Forgets the terminal's output but for the line being written, for every
    /// client and for later ones. Does nothing while a full-screen program is
    /// shown. The process is not told.
    pub fn clear(&self, id: &str) -> Result<()> {
        self.with(id, |terminal| {
            let shared = &terminal.shared;
            // Marked unsaved under the lock, as output is: see `read_output`.
            let first_unsaved = {
                let mut state = lock(&shared.state);
                if !state.scrollback.clear() {
                    return Ok(());
                }
                !shared.dirty.swap(true, Ordering::AcqRel)
            };
            if first_unsaved {
                shared.store.wake();
            }
            shared.changed.send_replace(());
            Ok(())
        })
    }

    /// Ends the process (hang-up, then a forced kill if it ignores that). The
    /// terminal stays listed with its scrollback; `terminal` / `exited` follows
    /// with a null exit code. Does nothing if the process has already ended.
    pub fn kill(&self, id: &str) -> Result<()> {
        self.with(id, |terminal| {
            terminal.kill();
            Ok(())
        })
    }

    /// Kills the process if it is still running and forgets the terminal.
    /// `terminal` / `exited` is still published for a process that was running.
    pub fn remove(&self, id: &str) -> Result<()> {
        let terminal = lock(&self.terminals)
            .remove(id)
            .ok_or_else(|| not_found(id))?;
        // Whatever the sampler is looking at, it says nothing more about it.
        *lock(&terminal.shared.removed) = true;
        terminal.kill();
        // Closes the pty.
        blocking("close a terminal", || drop(terminal));
        self.store.forget(id);
        Ok(())
    }

    /// Recent output plus the live stream, for one client. Any number of
    /// clients can be attached at once.
    pub fn attach(&self, id: &str) -> Result<Attachment> {
        self.with(id, |terminal| {
            // The copy and the position are taken under one lock, so every
            // byte is in exactly one of `scrollback` and `output`.
            let state = lock(&terminal.shared.state);
            Ok(Attachment {
                process: terminal.shared.process.clone(),
                scrollback: state.scrollback.replay(),
                exit: state.exit,
                output: LiveOutput {
                    state: terminal.shared.state.clone(),
                    changed: terminal.shared.changed.subscribe(),
                    position: state.scrollback.end(),
                    clears: state.scrollback.clears(),
                    exit_seen: state.exit.is_some(),
                },
            })
        })
    }

    fn with<T>(&self, id: &str, action: impl FnOnce(&Terminal) -> Result<T>) -> Result<T> {
        let terminals = lock(&self.terminals);
        action(terminals.get(id).ok_or_else(|| not_found(id))?)
    }

    fn start(&self, spec: Spec, place: Place) -> Result<TerminalInfo> {
        let size = pty_size(spec.cols, spec.rows)?;
        let cwd = resolve_cwd(spec.cwd)?;
        let command = build_command(&spec.program, &spec.args, &spec.env, &cwd)?;
        let title = resolve_title(spec.title, spec.program.as_deref(), &command);
        let (id, seq, seeded) = match place {
            Place::New => (uuid::Uuid::new_v4().to_string(), None, Vec::new()),
            Place::Again {
                id,
                seq,
                scrollback,
            } => (id, seq, scrollback),
        };

        let terminals = lock(&self.terminals);
        let replaces = terminals.contains_key(&id);
        let full = terminals.len() >= MAX_TERMINALS;
        drop(terminals);
        if full && !replaces {
            return Err(Error::Invalid(format!(
                "too many terminals (limit {MAX_TERMINALS}); close some first"
            )));
        }

        // Opening a pty is not safe to do from several threads at once on
        // macOS either: it fails now and then.
        let (pair, child) = crate::process::start("open a terminal", || {
            let pair = native_pty_system()
                .openpty(size)
                .map_err(|error| Error::other(format!("could not open a pty: {error}")))?;
            let child = pair.slave.spawn_command(command); // inside process::start
            let child = child.map_err(|error| {
                let what = spec.program.as_deref().unwrap_or("the default shell");
                Error::Invalid(format!("could not start {what}: {error}"))
            })?;
            Ok::<_, Error>((pair, child))
        })?;
        // The process has its own copy. Holding ours open would keep the
        // reader from ever seeing end-of-file.
        drop(pair.slave);
        let pid = child.process_id().and_then(|pid| i32::try_from(pid).ok());

        let reader = pair.master.try_clone_reader();
        let writer = pair.master.take_writer();
        let (reader, writer) = match (reader, writer) {
            (Ok(reader), Ok(writer)) => (reader, writer),
            (Err(error), _) | (_, Err(error)) => {
                let mut child = child;
                let _ = child.kill();
                let _ = child.wait();
                return Err(Error::other(format!("could not open the pty: {error}")));
            }
        };

        let mut scrollback = Scrollback::new(SCROLLBACK_BYTES);
        scrollback.push(&seeded);
        let (changed, _) = watch::channel(());
        let shared = Arc::new(Shared {
            process: uuid::Uuid::new_v4().to_string(),
            id,
            title,
            cwd: cwd.to_string_lossy().into_owned(),
            seq: seq.unwrap_or_else(|| self.next_seq.fetch_add(1, Ordering::Relaxed)),
            shell: spec.program.is_none(),
            state: Arc::new(Mutex::new(State {
                scrollback,
                exit: None,
                report: None,
            })),
            changed,
            events: self.ctx.events.clone(),
            store: self.store.clone(),
            dirty: Arc::new(AtomicBool::new(false)),
            active_at_ms: AtomicU64::new(0),
            removed: Mutex::new(false),
            activity: Mutex::new(Activity {
                live_cwd: pid.and_then(activity::working_dir),
                ..Activity::default()
            }),
            pace: Mutex::default(),
            answer_waits: AtomicBool::new(false),
        });

        let (input_tx, input_rx) = mpsc::channel::<Input>();
        let answers = spec.reports.then(|| input_tx.clone());
        let (kill_tx, kill_rx) = mpsc::channel::<()>();
        let (drained_tx, drained_rx) = mpsc::channel::<()>();

        // Announce before any thread runs, so `created` always precedes `exited`.
        let info = shared.info();
        lock(&self.terminals).insert(
            shared.id.clone(),
            Terminal {
                shared: shared.clone(),
                process: Some(Process {
                    master: Arc::new(Mutex::new(pair.master)),
                    pid,
                    input: Mutex::new(input_tx),
                    kill: Mutex::new(kill_tx),
                }),
            },
        );
        // On disk before any thread runs, so the exit is never saved first.
        self.store
            .track(shared.meta(), shared.state.clone(), shared.dirty.clone());
        self.ctx.events.publish(
            "terminal",
            "created",
            TerminalCreated {
                id: info.id.clone(),
                title: info.title.clone(),
                cwd: info.cwd.clone(),
            },
        );

        // Ids are usually UUIDs, but one given to `respawn` can be shorter.
        let short_id = shared.id.get(..8).unwrap_or(&shared.id);
        let name = |role: &str| format!("terminal-{role}-{short_id}");
        let spawned = [
            std::thread::Builder::new().name(name("read")).spawn({
                let shared = shared.clone();
                move || read_output(reader, &shared, answers, drained_tx)
            }),
            std::thread::Builder::new().name(name("write")).spawn({
                let shared = shared.clone();
                move || write_input(writer, input_rx, &shared)
            }),
            std::thread::Builder::new().name(name("wait")).spawn({
                let shared = shared.clone();
                move || wait_for_exit(child, &shared, kill_rx, drained_rx)
            }),
        ];
        if let Some(error) = spawned.into_iter().find_map(|thread| thread.err()) {
            // Dropping the terminal closes the channels, which stops whichever
            // threads did start and kills the process.
            lock(&self.terminals).remove(&info.id);
            self.store.forget(&info.id);
            return Err(Error::Io(error));
        }
        Ok(info)
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        // The terminals are dropped next, which kills their processes.
        self.store.freeze();
    }
}

#[async_trait]
impl Spawner for Service {
    async fn spawn(&self, request: SpawnRequest) -> Result<String> {
        let info = self.start(spawn_spec(request), Place::New)?;
        Ok(info.id)
    }

    fn end(&self, id: &str) {
        // Not there any more: nothing runs in it.
        let _ = self.kill(id);
    }

    fn ended(&self, id: &str) -> Option<Option<i32>> {
        match lock(&self.terminals).get(id) {
            Some(terminal) => lock(&terminal.shared.state).exit,
            None => Some(None),
        }
    }

    fn last_activity_ms(&self, id: &str) -> Option<u64> {
        let terminals = lock(&self.terminals);
        let at = terminals
            .get(id)?
            .shared
            .active_at_ms
            .load(Ordering::Relaxed);
        (at > 0).then_some(at)
    }

    fn report(&self, id: &str) -> Option<AgentReport> {
        let terminals = lock(&self.terminals);
        let state = lock(&terminals.get(id)?.shared.state);
        state.report.clone().filter(|_| state.exit.is_none())
    }

    fn respawn(&self, id: &str, request: SpawnRequest) -> Result<()> {
        if !store::valid_id(id) {
            return Err(Error::Invalid(format!("not a terminal id: {id:?}")));
        }
        // What the terminal showed before, and where it was in the list. A
        // terminal nobody remembers is simply started under this id.
        let previous = {
            let terminals = lock(&self.terminals);
            match terminals.get(id) {
                Some(terminal) => {
                    let state = lock(&terminal.shared.state);
                    if state.exit.is_none() {
                        return Err(Error::Invalid(format!(
                            "terminal {id} is still running; it cannot be started again"
                        )));
                    }
                    Some((terminal.shared.seq, state.scrollback.replay()))
                }
                None => None,
            }
        };
        let (seq, scrollback) = match previous {
            Some((seq, scrollback)) => (
                Some(seq),
                with_note(scrollback, "restored: continuing", false),
            ),
            None => (None, Vec::new()),
        };
        let mut spec = spawn_spec(request);
        if spec.title.is_none() {
            spec.title = self.get(id).ok().map(|info| info.title);
        }
        self.start(
            spec,
            Place::Again {
                id: id.to_string(),
                seq,
                scrollback,
            },
        )?;
        Ok(())
    }
}

fn spawn_spec(request: SpawnRequest) -> Spec {
    Spec {
        cwd: Some(request.cwd),
        program: Some(request.program),
        args: request.args,
        env: request.env,
        cols: None,
        rows: None,
        title: request.title,
        reports: request.reports,
    }
}

/// What to put after a terminal's old output, so that a full-screen program
/// that was cut off does not leave the screen in its own modes.
fn left_on(scrollback: &[u8]) -> Vec<u8> {
    let mut modes = Modes::default();
    modes.read(scrollback.iter().copied());
    modes.undo()
}

/// Old output followed by a dim line saying what happened, for a terminal
/// that gets a new process. Without old output there is no line, unless
/// `always`: then the line stands alone. Nothing is added when the output
/// already ends with the line (restarted again before the last process
/// printed anything).
fn with_note(mut scrollback: Vec<u8>, note: &str, always: bool) -> Vec<u8> {
    let line = format!("\x1b[2m[{note}]\x1b[0m\r\n");
    if scrollback.is_empty() {
        if always {
            scrollback.extend_from_slice(line.as_bytes());
        }
        return scrollback;
    }
    if scrollback.ends_with(line.as_bytes()) {
        return scrollback;
    }
    scrollback.extend(left_on(&scrollback));
    scrollback.extend_from_slice(b"\r\n");
    scrollback.extend_from_slice(line.as_bytes());
    scrollback
}

impl Terminal {
    fn kill(&self) {
        if let Some(process) = &self.process {
            // Fails only when the waiter thread is gone: the process already
            // ended.
            let _ = lock(&process.kill).send(());
        }
    }
}

impl Shared {
    /// Notes that the process printed something or was sent input just now.
    fn touch(&self) {
        self.active_at_ms.store(now_ms(), Ordering::Relaxed);
    }

    /// What the store keeps about this terminal. Whether it has ended is
    /// filled in from its state each time it is written.
    fn meta(&self) -> Meta {
        Meta {
            id: self.id.clone(),
            title: self.title.clone(),
            cwd: self.cwd.clone(),
            shell: self.shell,
            seq: self.seq,
            ended: false,
            exit_code: None,
        }
    }

    fn info(&self) -> TerminalInfo {
        let exit = lock(&self.state).exit;
        let activity = lock(&self.activity).clone();
        TerminalInfo {
            id: self.id.clone(),
            title: self.title.clone(),
            cwd: self.cwd.clone(),
            running: exit.is_none(),
            exit_code: exit.flatten(),
            shell: self.shell,
            // Nothing is in the foreground of a process that has ended.
            command: activity.command.filter(|_| exit.is_none()),
            live_cwd: activity.live_cwd,
        }
    }
}

/// Starts the one thread that keeps every running terminal's `command` and
/// `live_cwd` current, and publishes `terminal` / `activity` when either
/// changed. It ends when the service that owns `terminals` is gone.
fn watch_activity(terminals: Weak<Mutex<HashMap<String, Terminal>>>, every: Duration) {
    let started = std::thread::Builder::new()
        .name("terminal-activity".into())
        .spawn(move || loop {
            std::thread::sleep(every);
            let Some(terminals) = terminals.upgrade() else {
                return;
            };
            // Only what to ask about under the lock. Asking comes after.
            let running: Vec<_> = lock(&terminals)
                .values()
                .filter_map(|terminal| {
                    let process = terminal.process.as_ref()?;
                    let master = Arc::downgrade(&process.master);
                    Some((terminal.shared.clone(), master, process.pid))
                })
                .collect();
            // Not held while sampling: the service may be dropped meanwhile,
            // and its terminals must go with it, not with this thread.
            drop(terminals);
            for (shared, master, own) in running {
                // Closed meanwhile: there is nothing left to say about it.
                let Some(master) = master.upgrade() else {
                    continue;
                };
                let foreground = foreground_of(&master);
                drop(master);
                shared.sample(foreground, own);
            }
        });
    if let Err(error) = started {
        tracing::warn!(%error, "could not start the terminal activity thread; tabs keep their first names");
    }
}

/// The process group in the pty's foreground, where the system can tell.
fn foreground_of(master: &Mutex<Box<dyn MasterPty + Send>>) -> Option<i32> {
    #[cfg(unix)]
    {
        lock(master)
            .process_group_leader()
            .filter(|group| *group > 0)
    }
    #[cfg(not(unix))]
    {
        let _ = master;
        None
    }
}

impl Shared {
    /// Takes one sample of what runs in the terminal. `foreground` is the
    /// leader of the pty's foreground process group, `own` the process the
    /// terminal started.
    fn sample(&self, foreground: Option<i32>, own: Option<i32>) {
        if lock(&self.state).exit.is_some() {
            return;
        }
        // The terminal's own process in front is a shell at its prompt, or
        // the command the terminal is titled after: nothing more to say.
        let job = foreground.filter(|pid| Some(*pid) != own);
        let before = lock(&self.activity).clone();
        let (command, named) = match job {
            None => (None, None),
            // Seen twice running: it is what the terminal is busy with.
            Some(pid) if before.seen == Some(pid) => match activity::command_line(pid, own) {
                Some(command) => (Some(command), Some(pid)),
                // It can no longer be read, and its group is still in front:
                // the first program of a pipeline ended and the rest runs
                // on. What it was called stands. A job that never could be
                // read (another user's) has no name.
                None if before.named == Some(pid) => (before.command.clone(), Some(pid)),
                None => (None, None),
            },
            // New this sample: whatever was said before stands for now.
            Some(_) => (before.command.clone(), before.named),
        };
        let sampled = foreground
            .and_then(activity::working_dir)
            .or_else(|| own.and_then(activity::working_dir));
        let (live_cwd, moving) = match sampled {
            // Unknown just now, or where it already is.
            None => (before.live_cwd.clone(), None),
            Some(folder) if before.live_cwd.as_deref() == Some(folder.as_str()) => {
                (before.live_cwd.clone(), None)
            }
            // Seen there twice running (or not known before): it moved.
            Some(folder)
                if before.live_cwd.is_none() || before.moving.as_ref() == Some(&folder) =>
            {
                (Some(folder), None)
            }
            Some(folder) => (before.live_cwd.clone(), Some(folder)),
        };
        let after = Activity {
            command,
            live_cwd,
            seen: job,
            named,
            moving,
        };
        if after == before {
            return;
        }
        let told = after.command != before.command || after.live_cwd != before.live_cwd;
        *lock(&self.activity) = after.clone();
        if !told {
            return;
        }
        // Held while publishing: `remove` waits, and nothing is said after it.
        let removed = lock(&self.removed);
        // Ended while it was being looked at: `exited` says all there is.
        if *removed || lock(&self.state).exit.is_some() {
            return;
        }
        self.events.publish(
            "terminal",
            "activity",
            TerminalActivity {
                id: self.id.clone(),
                command: after.command,
                live_cwd: after.live_cwd,
            },
        );
    }
}

impl Shared {
    /// Takes in what the agent in the terminal says about itself, and
    /// announces it when it is news, but not more often than [`status::Pace`] allows.
    fn said(&self, said: status::Said, answers: &mpsc::Sender<Input>) {
        let report = match said {
            status::Said::Asks => {
                let waits = self.answer_waits.load(Ordering::Relaxed);
                if lock(&self.pace).answers(Instant::now(), waits) {
                    self.answer_waits.store(true, Ordering::Relaxed);
                    // Fails only when the terminal is gone.
                    let _ = answers.send(Input::Answer);
                }
                return;
            }
            status::Said::Nothing => None,
            status::Said::Is {
                state,
                question,
                message,
            } => Some(AgentReport {
                state,
                question,
                message,
                at_ms: now_ms(),
            }),
        };
        {
            let mut state = lock(&self.state);
            let same = match (&state.report, &report) {
                (Some(before), Some(now)) => {
                    (before.state, before.question, &before.message)
                        == (now.state, now.question, &now.message)
                }
                (before, now) => before.is_none() && now.is_none(),
            };
            if same {
                return;
            }
            state.report = report;
        }
        if lock(&self.pace).changed(Instant::now()) {
            self.tell_report();
        }
    }

    /// Announces a change of the report that was held back, once it may be.
    fn tell_held_report(&self) {
        if lock(&self.pace).due(Instant::now()) {
            self.tell_report();
        }
    }

    fn tell_report(&self) {
        self.events.publish(
            "terminal",
            "status",
            TerminalStatus {
                id: self.id.clone(),
            },
        );
    }
}

/// Milliseconds since the Unix epoch.
fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn not_found(id: &str) -> Error {
    Error::NotFound(format!("terminal {id}"))
}

fn pty_size(cols: Option<u16>, rows: Option<u16>) -> Result<PtySize> {
    let cols = cols.unwrap_or(DEFAULT_COLS);
    let rows = rows.unwrap_or(DEFAULT_ROWS);
    let valid = |cells: u16| (1..=MAX_CELLS).contains(&cells);
    if !valid(cols) || !valid(rows) {
        return Err(Error::Invalid(format!(
            "terminal size must be between 1 and {MAX_CELLS} cells each way, got {cols}x{rows}"
        )));
    }
    Ok(PtySize {
        rows,
        cols,
        pixel_width: 0,
        pixel_height: 0,
    })
}

fn resolve_cwd(cwd: Option<PathBuf>) -> Result<PathBuf> {
    let Some(cwd) = cwd else {
        return Ok(dirs::home_dir().unwrap_or_else(|| PathBuf::from("/")));
    };
    if !cwd.is_absolute() {
        return Err(Error::Invalid(format!(
            "cwd must be an absolute path, got {}",
            cwd.display()
        )));
    }
    if !cwd.is_dir() {
        return Err(Error::Invalid(format!(
            "cwd is not a directory: {}",
            cwd.display()
        )));
    }
    Ok(cwd)
}

fn build_command(
    program: &Option<String>,
    args: &[String],
    env: &[(String, String)],
    cwd: &Path,
) -> Result<CommandBuilder> {
    let has_nul = |text: &str| text.contains('\0');
    let mut command = match program {
        Some(program) => {
            if program.is_empty() || has_nul(program) {
                return Err(Error::Invalid("program must not be empty".into()));
            }
            if args.iter().any(|arg| has_nul(arg)) {
                return Err(Error::Invalid("args must not contain NUL bytes".into()));
            }
            // An argument array, never a shell string.
            let mut command = CommandBuilder::new(program);
            command.args(args);
            command
        }
        None => {
            if !args.is_empty() {
                return Err(Error::Invalid("args need a program".into()));
            }
            // The user's shell, as a login shell.
            CommandBuilder::new_default_prog()
        }
    };
    command.cwd(cwd);
    command.env("TERM", "xterm-256color");
    command.env("COLORTERM", "truecolor");
    // Programs ask which terminal they are in. A daemon started from another
    // terminal inherited that one's answers, and would pass them on.
    for name in FOREIGN_TERMINAL_VARS {
        command.env_remove(name);
    }
    command.env("TERM_PROGRAM", "Workspace");
    command.env("TERM_PROGRAM_VERSION", env!("CARGO_PKG_VERSION"));
    // An app opened from the Finder has no locale, and without one a shell
    // shows every character outside ASCII as an escape code.
    if !has_locale() {
        command.env("LANG", "en_US.UTF-8");
    }
    for (key, value) in env {
        if key.is_empty() || key.contains('=') || has_nul(key) || has_nul(value) {
            return Err(Error::Invalid(format!(
                "invalid environment variable name: {key:?}"
            )));
        }
        command.env(key, value);
    }
    Ok(command)
}

/// The user's login shell: the one a terminal runs.
pub(crate) fn login_shell() -> PathBuf {
    CommandBuilder::new_default_prog().get_shell().into()
}

/// The environment of a command that runs as in a terminal of the user's, but
/// has none: what [`build_command`] says, with a terminal that can do nothing.
pub(crate) fn describe_no_terminal(command: &mut std::process::Command) {
    command.env("TERM", "dumb").env_remove("COLORTERM");
    for name in FOREIGN_TERMINAL_VARS {
        command.env_remove(name);
    }
    if !has_locale() {
        command.env("LANG", "en_US.UTF-8");
    }
}

fn has_locale() -> bool {
    ["LC_ALL", "LC_CTYPE", "LANG"]
        .iter()
        .any(|name| std::env::var_os(name).is_some_and(|value| !value.is_empty()))
}

fn resolve_title(title: Option<String>, program: Option<&str>, command: &CommandBuilder) -> String {
    let title = title
        .map(|title| {
            title
                .trim()
                .chars()
                .take(MAX_TITLE_CHARS)
                .collect::<String>()
        })
        .filter(|title| !title.is_empty());
    if let Some(title) = title {
        return title;
    }
    let program = match program {
        Some(program) => program.to_owned(),
        None => command.get_shell(),
    };
    let name = program.rsplit('/').next().unwrap_or_default();
    if name.is_empty() {
        "terminal".into()
    } else {
        name.into()
    }
}

/// Reader thread: pty output into the scrollback, where attached clients pick
/// it up, until the pty reports end-of-file. With `answers`, what goes to the
/// process as input, it also listens to what the process says it is doing.
fn read_output(
    mut reader: Box<dyn Read + Send>,
    shared: &Shared,
    answers: Option<mpsc::Sender<Input>>,
    _drained: mpsc::Sender<()>,
) {
    let mut status = status::Reader::default();
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                let first_unsaved = {
                    let mut state = lock(&shared.state);
                    state.scrollback.push(&buffer[..read]);
                    shared.touch();
                    // Marked unsaved under the same lock as the output itself
                    // and before anyone is told about it. A save that runs at
                    // any moment therefore either includes these bytes or
                    // leaves the mark in place; it can never skip output that
                    // a client has already been shown.
                    !shared.dirty.swap(true, Ordering::AcqRel)
                };
                if first_unsaved {
                    // Only a wake-up: the write happens on another thread.
                    shared.store.wake();
                }
                shared.changed.send_replace(());
                if let Some(answers) = &answers {
                    for said in status.read(&buffer[..read]) {
                        shared.said(said, answers);
                    }
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => {}
            // Linux reports a closed pty as EIO rather than end-of-file.
            Err(_) => break,
        }
    }
    // `_drained` drops here, which is what tells the waiter we are done.
}

/// Writer thread: queued input into the pty, so a process that is not reading
/// can never block a request handler.
fn write_input(mut writer: Box<dyn Write + Send>, input: mpsc::Receiver<Input>, shared: &Shared) {
    for input in input {
        let (bytes, answer) = match &input {
            Input::Typed(bytes) => (bytes.as_slice(), false),
            Input::Answer => (status::ANSWER, true),
        };
        if writer
            .write_all(bytes)
            .and_then(|()| writer.flush())
            .is_err()
        {
            break;
        }
        if answer {
            shared.answer_waits.store(false, Ordering::Relaxed);
        }
    }
}

/// Waiter thread: owns the process. Notices when it ends, or ends it when
/// asked to (or when the terminal is dropped), then announces the exit. It
/// wakes often for that, so it also announces what was held back meanwhile.
fn wait_for_exit(
    mut child: Box<dyn Child + Send + Sync>,
    shared: &Shared,
    kill: mpsc::Receiver<()>,
    drained: mpsc::Receiver<()>,
) {
    // Whether a signal nobody here sent ended it.
    let mut crashed = false;
    // The exit code, or `None` when the process did not end by itself.
    let exit_code = loop {
        match kill.recv_timeout(EXIT_POLL) {
            Err(RecvTimeoutError::Timeout) => match child.try_wait() {
                Ok(None) => shared.tell_held_report(),
                Ok(Some(status)) if status.signal().is_some() => {
                    crashed = true;
                    break None;
                }
                Ok(Some(status)) => break Some(status.exit_code() as i32),
                Err(_) => break None,
            },
            // Asked to kill, or the terminal was dropped (the service went
            // away).
            Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                end_process(child.as_mut(), shared.shell);
                break None;
            }
        }
    };

    // Let the reader finish, so the last output comes before the exit.
    let _ = drained.recv_timeout(DRAIN_TIMEOUT);

    lock(&shared.state).exit = Some(exit_code);
    shared.changed.send_replace(());
    // Does nothing once the daemon is shutting down or the terminal was
    // removed, so being killed by either is not remembered as an exit.
    shared.store.save(&shared.id);
    shared.events.publish(
        "terminal",
        "exited",
        TerminalExited {
            id: shared.id.clone(),
            exit_code,
            crashed,
        },
    );
}

/// Ends the process and whatever it started: a hang-up for its whole process
/// group, then a forced kill of the group if the process is still there after
/// `KILL_GRACE`. Returns once the process has been reaped.
///
/// The process is the leader of its own session and process group (the pty
/// layer starts it that way), so the group is the command a program was
/// started with plus its children. Signalling only the process would leave a
/// child that ignores the hang-up running with nobody watching it.
///
/// If the user's own shell ends on the hang-up, the group is not
/// force-killed: a child that chose to ignore hang-ups (`nohup`) is left
/// alone, as it would be when any other terminal closes.
///
/// Of a command (an agent) nothing is left: whatever it started that is still
/// its descendant ends too, also in a process group of its own, which is how
/// Codex runs each shell command.
#[cfg_attr(not(unix), allow(unused_variables))]
fn end_process(child: &mut (dyn Child + Send + Sync), shell: bool) {
    #[cfg(unix)]
    if let Some(group) = child.process_id().and_then(|pid| i32::try_from(pid).ok()) {
        // Asked for before the process goes: its children are nobody's then.
        let mut started = match shell {
            true => Vec::new(),
            false => family::descendants(group),
        };
        signal::send_to_group(group, signal::Signal::HangUp);
        let deadline = Instant::now() + KILL_GRACE;
        while Instant::now() < deadline {
            if !matches!(child.try_wait(), Ok(None)) {
                end_family(&started);
                return;
            }
            std::thread::sleep(EXIT_POLL);
        }
        if !shell {
            started.extend(family::descendants(group));
        }
        // Not reaped yet, so the id still names this group and nothing else.
        signal::send_to_group(group, signal::Signal::Kill);
        let _ = child.wait();
        family::kill(&started);
        return;
    }
    // Elsewhere, or without a process id: the pty layer's own kill, which
    // reaches the process only.
    let _ = child.kill();
    let _ = child.wait();
}

/// Ends what a command that is gone had started: a hang-up, then a forced
/// kill of what is still there after `KILL_GRACE`.
#[cfg(unix)]
fn end_family(started: &[family::Member]) {
    family::end(started, KILL_GRACE);
}
