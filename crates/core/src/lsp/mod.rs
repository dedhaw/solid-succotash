//! Language servers for the editor: completions, errors and the rest come
//! from the program the language's own tools ship, spoken to in the Language
//! Server Protocol.
//!
//! The daemon finds the program on the machine, starts it in a worktree and
//! carries messages between it and one client. It does not read them, and it
//! never logs them: they hold the text of files.
//!
//! A language server runs code from the repository it looks at (build
//! scripts, compiler plugins). So none is started in a repository before the
//! user said it may: see `approved` and ADR-027.
//!
//! One client, one server process. It ends when the [`Session`] is dropped.

mod approved;
mod frame;
#[cfg(test)]
mod tests;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;

use tokio::io::{AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::mpsc;
use workspace_protocol::lsp::{Changed, ServerInfo, Servers};

use crate::path::search_path;
use crate::{worktrees, Context, Error, Result};

/// How many servers run at once, over all clients. Each can take a gigabyte.
pub const MAX_SESSIONS: usize = 12;
/// How many messages from a server wait for a client that reads slowly. The
/// server is not read further meanwhile.
const WAITING: usize = 256;

/// How long `rustup` gets to say whether it has a tool.
const RUSTUP_PATIENCE: std::time::Duration = std::time::Duration::from_secs(5);

/// A language server the daemon knows how to start.
struct Def {
    id: &'static str,
    /// Programs that serve the language, the preferred one first, each with
    /// the arguments that make it speak on its standard input and output.
    programs: &'static [(&'static str, &'static [&'static str])],
    install: &'static str,
}

const STDIO: &[&str] = &["--stdio"];

const SERVERS: &[Def] = &[
    Def {
        id: "rust",
        programs: &[("rust-analyzer", &[])],
        install: "rustup component add rust-analyzer",
    },
    Def {
        id: "typescript",
        programs: &[("typescript-language-server", STDIO)],
        install: "npm install -g typescript-language-server typescript",
    },
    Def {
        id: "python",
        programs: &[
            ("pyright-langserver", STDIO),
            ("basedpyright-langserver", STDIO),
            ("pylsp", &[]),
        ],
        install: "npm install -g pyright",
    },
    Def {
        id: "go",
        programs: &[("gopls", &[])],
        install: "go install golang.org/x/tools/gopls@latest",
    },
    Def {
        id: "json",
        programs: &[("vscode-json-language-server", STDIO)],
        install: "npm install -g vscode-langservers-extracted",
    },
    Def {
        id: "css",
        programs: &[("vscode-css-language-server", STDIO)],
        install: "npm install -g vscode-langservers-extracted",
    },
    Def {
        id: "html",
        programs: &[("vscode-html-language-server", STDIO)],
        install: "npm install -g vscode-langservers-extracted",
    },
];

/// Why a server was not started.
#[derive(Debug)]
pub enum Refused {
    /// The user has not said that servers may run in this repository.
    NotApproved,
    /// The machine has no program for this language. Holds the command that
    /// installs one.
    NotInstalled(&'static str),
    /// [`MAX_SESSIONS`] run already.
    TooMany,
    Failed(Error),
}

impl From<Error> for Refused {
    fn from(error: Error) -> Self {
        Self::Failed(error)
    }
}

pub struct Service {
    ctx: Context,
    worktrees: Arc<worktrees::Service>,
    approved: approved::Store,
    /// Where programs are looked for, and the `PATH` a server gets: one
    /// written as a script needs its interpreter found.
    search_path: OsString,
    running: Arc<AtomicUsize>,
}

impl Service {
    pub fn new(ctx: Context, worktrees: Arc<worktrees::Service>) -> Self {
        let path = search_path(std::env::var_os("PATH"), dirs::home_dir());
        Self::with_search_path(ctx, worktrees, path)
    }

    fn with_search_path(
        ctx: Context,
        worktrees: Arc<worktrees::Service>,
        search_path: OsString,
    ) -> Self {
        Self {
            approved: approved::Store::load(ctx.data_dir.join("lsp/approved.json")),
            ctx,
            worktrees,
            search_path,
            running: Arc::new(AtomicUsize::new(0)),
        }
    }

    /// Which servers the machine has for the worktree at `root`, and whether
    /// they may run there. `root` must be a worktree of a registered
    /// repository: anywhere else nothing is started, so there is nothing to say.
    pub async fn servers(&self, root: &str) -> Result<Servers> {
        let (repo, root) = self.worktrees.worktree_of(root).await?;
        let approved = self.approved.is_approved(&repo);
        let mut servers = Vec::new();
        for def in SERVERS {
            let found = self.find(def, &root).await?;
            servers.push(ServerInfo {
                id: def.id.to_string(),
                program: found.map(|found| found.name.to_string()),
                install: def.install.to_string(),
            });
        }
        Ok(Servers {
            repo: repo.id,
            approved,
            servers,
        })
    }

    /// Records the user's answer for the repository `root` is a worktree of.
    pub async fn approve(&self, root: &str, approved: bool) -> Result<Servers> {
        let (repo, _) = self.worktrees.worktree_of(root).await?;
        let known: Vec<String> = self.worktrees.repos().into_iter().map(|r| r.id).collect();
        self.approved.set(&repo, approved, &known)?;
        self.ctx.events.publish(
            "lsp",
            "changed",
            Changed {
                repo: repo.id.clone(),
                approved,
            },
        );
        self.servers(root).await
    }

    /// The program that serves a language in the worktree at `root`, if the
    /// machine has one.
    async fn find(&self, def: &'static Def, root: &Path) -> Result<Option<Found>> {
        let (folder, search) = (root.to_path_buf(), self.search_path.clone());
        let found = tokio::task::spawn_blocking(move || find(def, &folder, &search))
            .await
            .map_err(Error::other)?;
        match found {
            Some(found) if is_rustup(&found.program) => {
                let there = self.rustup_has(found.name, root).await;
                Ok(there.then_some(found))
            }
            found => Ok(found),
        }
    }

    /// Whether the toolchain of the worktree at `root` has the program.
    /// `rustup` puts a stand-in for every tool on the path, installed or not;
    /// started, one that is not only says so and ends.
    async fn rustup_has(&self, name: &str, root: &Path) -> bool {
        let mut command = tokio::process::Command::new("rustup");
        command
            .args(["which", name])
            .current_dir(root)
            .env("PATH", &self.search_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let Ok(mut child) = crate::process::spawn_later(&mut command) else {
            return false;
        };
        matches!(
            tokio::time::timeout(RUSTUP_PATIENCE, child.wait()).await,
            Ok(Ok(status)) if status.success()
        )
    }

    /// Starts the server `id` in the worktree at `root`.
    pub async fn start(&self, root: &str, id: &str) -> Result<Session, Refused> {
        let def = SERVERS
            .iter()
            .find(|def| def.id == id)
            .ok_or_else(|| Error::NotFound(format!("no language server is called {id}")))?;
        let (repo, root) = self.worktrees.worktree_of(root).await?;
        if !self.approved.is_approved(&repo) {
            return Err(Refused::NotApproved);
        }
        let found = self.find(def, &root).await?;
        let found = found.ok_or(Refused::NotInstalled(def.install))?;
        let slot = Slot::take(&self.running).ok_or(Refused::TooMany)?;

        let mut command = tokio::process::Command::new(&found.program);
        command
            .args(found.args)
            .current_dir(&root)
            .env("PATH", &self.search_path)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // A group of its own, so that what the server starts (a compiler, a
        // helper for macros) can be ended with it.
        #[cfg(unix)]
        command.process_group(0);
        let mut child = crate::process::spawn(&mut command)
            .map_err(|error| Error::other(format!("could not start {}: {error}", found.name)))?;
        let (Some(stdin), Some(stdout), Some(mut stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(Error::other("the language server's pipes could not be opened").into());
        };
        tracing::info!(server = def.id, program = found.name, "lsp: started");

        let (sender, incoming) = mpsc::channel(WAITING);
        tokio::spawn(async move {
            let mut stdout = BufReader::new(stdout);
            loop {
                match frame::read(&mut stdout).await {
                    Ok(Some(message)) => {
                        if sender.send(message).await.is_err() {
                            return;
                        }
                    }
                    Ok(None) => return,
                    Err(error) => {
                        // What it wrote may be from a file: only the kind.
                        tracing::warn!(kind = ?error.kind(), "lsp: the server's output could not be read");
                        return;
                    }
                }
            }
        });
        // What a server writes beside its answers is read so that it never
        // waits on a full pipe, and dropped: it can quote files.
        tokio::spawn(async move {
            let mut sink = [0u8; 4096];
            while matches!(stderr.read(&mut sink).await, Ok(read) if read > 0) {}
        });

        Ok(Session {
            server: def.id,
            child,
            stdin,
            incoming,
            _slot: slot,
        })
    }
}

/// One running language server and the client's end of it.
pub struct Session {
    server: &'static str,
    child: Child,
    stdin: ChildStdin,
    incoming: mpsc::Receiver<String>,
    _slot: Slot,
}

impl Session {
    /// Hands one JSON-RPC message to the server.
    pub async fn send(&mut self, message: &str) -> std::io::Result<()> {
        self.stdin.write_all(&frame::write(message)).await?;
        self.stdin.flush().await
    }

    /// The server's next JSON-RPC message. `None` once it has ended, or wrote
    /// something that is not the protocol.
    pub async fn recv(&mut self) -> Option<String> {
        self.incoming.recv().await
    }
}

impl Drop for Session {
    fn drop(&mut self) {
        // Still ours to signal only while it has not been waited for: after
        // that the number may be another program's.
        #[cfg(unix)]
        if let (Ok(None), Some(id)) = (self.child.try_wait(), self.child.id()) {
            crate::terminal::signal::send_to_group(
                id as i32,
                crate::terminal::signal::Signal::Kill,
            );
        }
        tracing::info!(server = self.server, "lsp: ended");
    }
}

/// One of the [`MAX_SESSIONS`] places, given back when dropped.
struct Slot(Arc<AtomicUsize>);

impl Slot {
    fn take(running: &Arc<AtomicUsize>) -> Option<Self> {
        let mut now = running.load(Ordering::SeqCst);
        while now < MAX_SESSIONS {
            match running.compare_exchange(now, now + 1, Ordering::SeqCst, Ordering::SeqCst) {
                Ok(_) => return Some(Self(running.clone())),
                Err(other) => now = other,
            }
        }
        None
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::SeqCst);
    }
}

struct Found {
    name: &'static str,
    program: PathBuf,
    args: &'static [&'static str],
}

/// True for `rustup`'s stand-in for a tool: a link to `rustup` itself, by
/// name or as the same file.
fn is_rustup(program: &Path) -> bool {
    let named = |path: &Path| path.file_stem().is_some_and(|stem| stem == "rustup");
    if std::fs::canonicalize(program).is_ok_and(|real| named(&real)) {
        return true;
    }
    let beside = program.with_file_name("rustup");
    match (std::fs::metadata(program), std::fs::metadata(beside)) {
        (Ok(tool), Ok(rustup)) => same_file(&tool, &rustup),
        _ => false,
    }
}

#[cfg(unix)]
fn same_file(one: &std::fs::Metadata, other: &std::fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (one.dev(), one.ino()) == (other.dev(), other.ino())
}

#[cfg(not(unix))]
fn same_file(one: &std::fs::Metadata, other: &std::fs::Metadata) -> bool {
    one.len() == other.len()
}

/// The first of a server's programs that the machine has. The worktree's own
/// `node_modules/.bin` comes first, as it does for `npx`: a project pins the
/// version of its tools there.
fn find(def: &Def, root: &Path, search: &OsString) -> Option<Found> {
    def.programs.iter().find_map(|&(name, args)| {
        let local = root.join("node_modules/.bin").join(name);
        let program = match local.is_file() {
            true => local,
            false => which::which_in(name, Some(search), root).ok()?,
        };
        Some(Found {
            name,
            program,
            args,
        })
    })
}
