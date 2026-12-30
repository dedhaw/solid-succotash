//! Pseudo-terminals owned by the daemon.
//!
//! A terminal is a process attached to a pty. The daemon owns it, not a
//! window, so it keeps running when every client disconnects and any number of
//! clients (another window, a phone) can attach to the same one. Each terminal
//! keeps the most recent output so a client that attaches later sees what
//! happened before it arrived.
//!
//! Each terminal runs three plain threads, because pty I/O is blocking:
//! a reader (pty output into scrollback and the live broadcast), a writer
//! (queued input into the pty) and a waiter (owns the child, notices the exit,
//! carries out kills).
//!
//! Other features start processes through [`Spawner`], which this service
//! implements. See `docs/features/terminal.md`.

mod scrollback;

#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use async_trait::async_trait;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use tokio::sync::broadcast;
use workspace_protocol::terminal::{CreateTerminal, TerminalCreated, TerminalExited, TerminalInfo};

use crate::{Context, Error, EventBus, Result, SpawnRequest, Spawner};
use scrollback::Scrollback;

/// Recent output kept per terminal for clients that attach later.
pub const SCROLLBACK_BYTES: usize = 256 * 1024;
/// Upper bound on terminals alive in one daemon, so a client in a loop cannot
/// exhaust ptys and processes.
pub const MAX_TERMINALS: usize = 256;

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

/// Held while a pty is opened and its process started. Opening a pty is not
/// safe to do from several threads at once on macOS (it fails now and then),
/// and between opening and starting, the new pty's descriptors could leak into
/// another terminal's process being started at the same moment, which would
/// keep the pty open after its own process ended.
static PTY_SETUP: Mutex<()> = Mutex::new(());

/// Something a terminal emitted, delivered to every attached client.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Output {
    /// Raw bytes written by the process.
    Data(Arc<[u8]>),
    /// The process ended; the code is `None` when it was killed.
    Exited(Option<i32>),
}

/// What a client gets when it attaches: everything needed to catch up, then
/// the live stream. Nothing is lost or duplicated between the two.
pub struct Attachment {
    /// Recent output from before the client attached.
    pub scrollback: Vec<u8>,
    /// `Some` if the process had already ended: `Some(None)` means killed.
    pub exit: Option<Option<i32>>,
    /// Live output from here on.
    pub output: broadcast::Receiver<Output>,
}

pub struct Service {
    ctx: Context,
    terminals: Mutex<HashMap<String, Terminal>>,
    next_seq: AtomicU64,
}

/// The parts of a terminal the service acts on. Dropping it (removal, or the
/// service itself going away) closes the pty and makes the waiter thread kill
/// the process, so no process outlives the daemon's interest in it.
struct Terminal {
    shared: Arc<Shared>,
    master: Mutex<Box<dyn MasterPty + Send>>,
    input: Mutex<mpsc::Sender<Vec<u8>>>,
    kill: Mutex<mpsc::Sender<()>>,
}

/// The parts of a terminal its threads share with the service.
struct Shared {
    id: String,
    title: String,
    cwd: String,
    /// Creation order, for a stable list.
    seq: u64,
    state: Mutex<State>,
    output: broadcast::Sender<Output>,
    events: EventBus,
}

struct State {
    scrollback: Scrollback,
    /// `Some` once the process has ended.
    exit: Option<Option<i32>>,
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
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    // A panic while holding one of these locks leaves data that is still
    // consistent (byte buffers, handles), so keep serving.
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        Self {
            ctx,
            terminals: Mutex::new(HashMap::new()),
            next_seq: AtomicU64::new(0),
        }
    }

    /// Starts a terminal and publishes `terminal` / `created`.
    pub fn create(&self, request: CreateTerminal) -> Result<TerminalInfo> {
        self.start(Spec {
            cwd: request.cwd.map(PathBuf::from),
            program: request.program,
            args: request.args,
            env: request.env.into_iter().collect(),
            cols: request.cols,
            rows: request.rows,
            title: request.title,
        })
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
            if !bytes.is_empty() {
                // Fails only when the writer thread is gone, i.e. the pty is closed.
                let _ = lock(&terminal.input).send(bytes.to_vec());
            }
            Ok(())
        })
    }

    pub fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<()> {
        let size = pty_size(Some(cols), Some(rows))?;
        self.with(id, |terminal| {
            lock(&terminal.master)
                .resize(size)
                .map_err(|error| Error::other(format!("could not resize terminal: {error}")))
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
        terminal.kill();
        Ok(())
    }

    /// Recent output plus the live stream, for one client. Any number of
    /// clients can be attached at once.
    pub fn attach(&self, id: &str) -> Result<Attachment> {
        self.with(id, |terminal| {
            // Subscribing under the same lock the reader publishes under means
            // every byte is in exactly one of `scrollback` and `output`.
            let state = lock(&terminal.shared.state);
            Ok(Attachment {
                scrollback: state.scrollback.to_vec(),
                exit: state.exit,
                output: terminal.shared.output.subscribe(),
            })
        })
    }

    fn with<T>(&self, id: &str, action: impl FnOnce(&Terminal) -> Result<T>) -> Result<T> {
        let terminals = lock(&self.terminals);
        action(terminals.get(id).ok_or_else(|| not_found(id))?)
    }

    fn start(&self, spec: Spec) -> Result<TerminalInfo> {
        let size = pty_size(spec.cols, spec.rows)?;
        let cwd = resolve_cwd(spec.cwd)?;
        let command = build_command(&spec.program, &spec.args, &spec.env, &cwd)?;
        let title = resolve_title(spec.title, spec.program.as_deref(), &command);

        if lock(&self.terminals).len() >= MAX_TERMINALS {
            return Err(Error::Invalid(format!(
                "too many terminals (limit {MAX_TERMINALS}); close some first"
            )));
        }

        let (pair, child) = {
            let _one_at_a_time = lock(&PTY_SETUP);
            let pair = native_pty_system()
                .openpty(size)
                .map_err(|error| Error::other(format!("could not open a pty: {error}")))?;
            let child = pair.slave.spawn_command(command).map_err(|error| {
                let what = spec.program.as_deref().unwrap_or("the default shell");
                Error::Invalid(format!("could not start {what}: {error}"))
            })?;
            (pair, child)
        };
        // The process has its own copy. Holding ours open would keep the
        // reader from ever seeing end-of-file.
        drop(pair.slave);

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

        let (output, _) = broadcast::channel(1024);
        let shared = Arc::new(Shared {
            id: uuid::Uuid::new_v4().to_string(),
            title,
            cwd: cwd.to_string_lossy().into_owned(),
            seq: self.next_seq.fetch_add(1, Ordering::Relaxed),
            state: Mutex::new(State {
                scrollback: Scrollback::new(SCROLLBACK_BYTES),
                exit: None,
            }),
            output,
            events: self.ctx.events.clone(),
        });

        let (input_tx, input_rx) = mpsc::channel::<Vec<u8>>();
        let (kill_tx, kill_rx) = mpsc::channel::<()>();
        let (drained_tx, drained_rx) = mpsc::channel::<()>();

        // Announce before any thread runs, so `created` always precedes `exited`.
        let info = shared.info();
        lock(&self.terminals).insert(
            shared.id.clone(),
            Terminal {
                shared: shared.clone(),
                master: Mutex::new(pair.master),
                input: Mutex::new(input_tx),
                kill: Mutex::new(kill_tx),
            },
        );
        self.ctx.events.publish(
            "terminal",
            "created",
            TerminalCreated {
                id: info.id.clone(),
                title: info.title.clone(),
                cwd: info.cwd.clone(),
            },
        );

        let name = |role: &str| format!("terminal-{role}-{}", &shared.id[..8]);
        let spawned = [
            std::thread::Builder::new().name(name("read")).spawn({
                let shared = shared.clone();
                move || read_output(reader, &shared, drained_tx)
            }),
            std::thread::Builder::new()
                .name(name("write"))
                .spawn(move || write_input(writer, input_rx)),
            std::thread::Builder::new().name(name("wait")).spawn({
                let shared = shared.clone();
                move || wait_for_exit(child, &shared, kill_rx, drained_rx)
            }),
        ];
        if let Some(error) = spawned.into_iter().find_map(|thread| thread.err()) {
            // Dropping the terminal closes the channels, which stops whichever
            // threads did start and kills the process.
            lock(&self.terminals).remove(&info.id);
            return Err(Error::Io(error));
        }
        Ok(info)
    }
}

#[async_trait]
impl Spawner for Service {
    async fn spawn(&self, request: SpawnRequest) -> Result<String> {
        let info = self.start(Spec {
            cwd: Some(request.cwd),
            program: Some(request.program),
            args: request.args,
            env: request.env,
            cols: None,
            rows: None,
            title: request.title,
        })?;
        Ok(info.id)
    }
}

impl Terminal {
    fn kill(&self) {
        // Fails only when the waiter thread is gone: the process already ended.
        let _ = lock(&self.kill).send(());
    }
}

impl Shared {
    fn info(&self) -> TerminalInfo {
        let exit = lock(&self.state).exit;
        TerminalInfo {
            id: self.id.clone(),
            title: self.title.clone(),
            cwd: self.cwd.clone(),
            running: exit.is_none(),
            exit_code: exit.flatten(),
        }
    }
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

/// Reader thread: pty output into scrollback and out to attached clients,
/// until the pty reports end-of-file.
fn read_output(mut reader: Box<dyn Read + Send>, shared: &Shared, _drained: mpsc::Sender<()>) {
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(read) => {
                let mut state = lock(&shared.state);
                state.scrollback.push(&buffer[..read]);
                // No receivers just means nobody is watching right now.
                let _ = shared.output.send(Output::Data(buffer[..read].into()));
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
fn write_input(mut writer: Box<dyn Write + Send>, input: mpsc::Receiver<Vec<u8>>) {
    for bytes in input {
        if writer
            .write_all(&bytes)
            .and_then(|()| writer.flush())
            .is_err()
        {
            break;
        }
    }
}

/// Waiter thread: owns the process. Notices when it ends, or ends it when
/// asked to (or when the terminal is dropped), then announces the exit.
fn wait_for_exit(
    mut child: Box<dyn Child + Send + Sync>,
    shared: &Shared,
    kill: mpsc::Receiver<()>,
    drained: mpsc::Receiver<()>,
) {
    // The exit code, or `None` when the process did not end by itself.
    let exit_code = loop {
        match kill.recv_timeout(EXIT_POLL) {
            Err(RecvTimeoutError::Timeout) => match child.try_wait() {
                Ok(None) => {}
                // Ended by a signal from somewhere else: also "killed".
                Ok(Some(status)) if status.signal().is_some() => break None,
                Ok(Some(status)) => break Some(status.exit_code() as i32),
                Err(_) => break None,
            },
            // Asked to kill, or the terminal was dropped (the service went
            // away). `kill` hangs up first, then forces the issue if the
            // process ignores that.
            Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    // Let the reader finish, so the last output comes before the exit.
    let _ = drained.recv_timeout(DRAIN_TIMEOUT);

    {
        let mut state = lock(&shared.state);
        state.exit = Some(exit_code);
        let _ = shared.output.send(Output::Exited(exit_code));
    }
    shared.events.publish(
        "terminal",
        "exited",
        TerminalExited {
            id: shared.id.clone(),
            exit_code,
        },
    );
}
