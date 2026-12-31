//! The user's status line: runs the command their own Claude Code settings
//! name, in a worktree, and returns what it printed as text and as styled
//! pieces.
//!
//! The command is found in settings files (`settings.rs`), never taken from
//! a request, and only runs for a worktree of a registered repository that
//! the user has told Claude Code to trust. Its run time and output are
//! bounded. Nothing is cached: every call runs the command once.

mod ansi;
mod settings;

#[cfg(test)]
mod tests;

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;
use workspace_protocol::statusline::{Reason, Source, StatusLine, StatusLineRequest};

pub use settings::Sources;

use crate::{worktrees, Context, Result};

/// How long the command may run. Claude Code re-runs it on every update and
/// cancels a run that is overtaken, so a status line is written to be quick.
pub const TIMEOUT: Duration = Duration::from_secs(3);
/// How much output is kept. A status line is a few short lines.
pub const MAX_OUTPUT_BYTES: usize = 16 * 1024;
/// How much of the command's error output is kept for the failure message.
const MAX_ERROR_BYTES: u64 = 4 * 1024;
/// Width the command is told it has when the client does not say.
const DEFAULT_COLUMNS: u16 = 120;

pub struct Service {
    #[allow(dead_code)]
    ctx: Context,
    worktrees: Arc<worktrees::Service>,
    sources: Sources,
    timeout: Duration,
}

impl Service {
    /// Reads the real Claude Code settings of the user the daemon runs as.
    pub fn new(ctx: Context, worktrees: Arc<worktrees::Service>) -> Self {
        Self::with_sources(ctx, worktrees, Sources::detect(), TIMEOUT)
    }

    /// Reads settings from the given places instead. For tests, which must
    /// not depend on (or run) what this machine's user has configured.
    pub fn with_sources(
        ctx: Context,
        worktrees: Arc<worktrees::Service>,
        sources: Sources,
        timeout: Duration,
    ) -> Self {
        Self {
            ctx,
            worktrees,
            sources,
            timeout,
        }
    }

    /// Runs the configured status line command for a worktree.
    ///
    /// Fails only when `worktree` is not a worktree of a registered
    /// repository. Everything else (nothing configured, not trusted, a slow
    /// or failing command) is a successful answer that says so in `reason`.
    pub async fn run(&self, request: StatusLineRequest) -> Result<StatusLine> {
        let worktree = self.worktrees.worktree_root(&request.worktree).await?;
        let main = PathBuf::from(
            self.worktrees
                .repo_root(&worktree.to_string_lossy())
                .await?,
        );

        let configured = {
            let (sources, worktree, main) = (self.sources.clone(), worktree.clone(), main.clone());
            tokio::task::spawn_blocking(move || {
                match settings::decide(&sources, &worktree, &main) {
                    settings::Decision::Run(configured) => {
                        if settings::trusted(&sources, &main) {
                            Ok(configured)
                        } else {
                            Err((
                                Reason::Untrusted,
                                format!(
                                    "Claude Code has not been told to trust {}. Start Claude Code there once and accept the trust dialog.",
                                    main.display()
                                ),
                                Some(configured.source),
                            ))
                        }
                    }
                    settings::Decision::NotConfigured => Err((
                        Reason::NotConfigured,
                        "no statusLine command in the Claude Code settings".to_string(),
                        None,
                    )),
                    settings::Decision::Disabled(why) => Err((Reason::Disabled, why, None)),
                }
            })
            .await
            .map_err(crate::Error::other)?
        };
        let configured = match configured {
            Ok(configured) => configured,
            Err((reason, message, source)) => return Ok(nothing(reason, message, source)),
        };

        let input = input(&request, &worktree);
        let columns = request.columns.unwrap_or(DEFAULT_COLUMNS).clamp(20, 500);
        let ran = execute(
            &configured.command,
            &worktree,
            &input,
            columns,
            self.timeout,
        )
        .await;

        let lines = ansi::parse(&ran.stdout);
        let (reason, message) = match ran.end {
            End::TimedOut => (
                Some(Reason::TimedOut),
                Some(format!(
                    "the status line command did not finish within {} ms",
                    self.timeout.as_millis()
                )),
            ),
            End::NotStarted(error) => (
                Some(Reason::Failed),
                Some(format!("could not run the status line command: {error}")),
            ),
            End::Exited(Some(0)) if lines.is_empty() => (
                Some(Reason::Empty),
                Some("the status line command printed nothing".to_string()),
            ),
            End::Exited(Some(0)) => (None, None),
            End::Exited(code) => (Some(Reason::Failed), Some(failure(code, &ran.stderr))),
        };
        Ok(StatusLine {
            reason,
            message,
            source: Some(configured.source),
            text: ansi::plain(&lines),
            raw: ran.stdout,
            lines,
            truncated: ran.truncated,
            refresh_interval: configured.refresh_interval,
        })
    }
}

fn nothing(reason: Reason, message: String, source: Option<Source>) -> StatusLine {
    StatusLine {
        reason: Some(reason),
        message: Some(message),
        source,
        text: String::new(),
        raw: String::new(),
        lines: Vec::new(),
        truncated: false,
        refresh_interval: None,
    }
}

fn failure(code: Option<i32>, stderr: &str) -> String {
    let how = match code {
        Some(code) => format!("exited with code {code}"),
        None => "was ended by a signal".to_string(),
    };
    // Error output is terminal output too: no escape sequences in a message.
    let said = ansi::plain(&ansi::parse(stderr));
    match said.lines().next() {
        Some(first) => format!("the status line command {how}: {first}"),
        None => format!("the status line command {how}"),
    }
}

/// The JSON a status line command reads on stdin, in the shape Claude Code
/// sends (<https://code.claude.com/docs/en/statusline#available-data>), with
/// what the daemon knows. Fields it cannot know (cost, context window, rate
/// limits) are absent unless the client supplied them in `extra`; status
/// line scripts are expected to cope with missing fields.
fn input(request: &StatusLineRequest, worktree: &Path) -> Value {
    let dir = worktree.to_string_lossy();
    let mut input: Map<String, Value> = request.extra.clone().unwrap_or_default();

    // Where the command runs is the daemon's to say, whatever `extra` holds.
    input.insert("cwd".into(), json!(dir));
    let mut workspace = match input.remove("workspace") {
        Some(Value::Object(workspace)) => workspace,
        _ => Map::new(),
    };
    workspace.insert("current_dir".into(), json!(dir));
    workspace.insert("project_dir".into(), json!(dir));
    workspace.entry("added_dirs").or_insert_with(|| json!([]));
    input.insert("workspace".into(), Value::Object(workspace));

    if let Some(session_id) = request.session_id.as_deref().filter(|id| !id.is_empty()) {
        input.insert("session_id".into(), json!(session_id));
    }
    if let Some(model) = &request.model {
        // A script may read either name; one of them is better than neither.
        let id = model.id.as_deref().or(model.display_name.as_deref());
        let name = model.display_name.as_deref().or(model.id.as_deref());
        if let (Some(id), Some(name)) = (id, name) {
            input.insert("model".into(), json!({ "id": id, "display_name": name }));
        }
    }
    Value::Object(input)
}

/// How a run ended.
#[derive(Debug)]
enum End {
    Exited(Option<i32>),
    TimedOut,
    NotStarted(std::io::Error),
}

struct Ran {
    stdout: String,
    stderr: String,
    truncated: bool,
    end: End,
}

/// Runs `command` in a shell, as Claude Code does, with `input` on stdin.
/// Never runs longer than `timeout` or returns more than
/// [`MAX_OUTPUT_BYTES`]; in either case the command and everything it
/// started are killed.
async fn execute(command: &str, dir: &Path, input: &Value, columns: u16, timeout: Duration) -> Ran {
    let mut shell = Command::new("/bin/sh");
    shell
        .arg("-c")
        .arg(command)
        .current_dir(dir)
        // The Mac app is started with a minimal PATH; a status line usually
        // calls tools (jq, git, ox) installed where a shell would find them.
        .env(
            "PATH",
            crate::path::search_path(std::env::var_os("PATH"), dirs::home_dir()),
        )
        // The command is not attached to a terminal, so it is told a size,
        // as Claude Code tells it.
        .env("COLUMNS", columns.to_string())
        .env("LINES", "24")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    // Its own process group, so a timeout stops what it started as well.
    #[cfg(unix)]
    shell.process_group(0);

    let mut child = match crate::process::spawn(&mut shell) {
        Ok(child) => child,
        Err(error) => {
            return Ran {
                stdout: String::new(),
                stderr: String::new(),
                truncated: false,
                end: End::NotStarted(error),
            }
        }
    };
    let group = child.id();
    let kill = move || {
        #[cfg(unix)]
        if let Some(group) = group.and_then(|id| i32::try_from(id).ok()) {
            crate::terminal::signal::send_to_group(group, crate::terminal::signal::Signal::Kill);
        }
        #[cfg(not(unix))]
        let _ = group;
    };

    let mut stdin = child.stdin.take().expect("stdin is piped");
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");

    // A command that never reads its input must not block the daemon, and
    // one that exits early closes the pipe: neither is an error.
    let payload = input.to_string();
    tokio::spawn(async move {
        let _ = stdin.write_all(payload.as_bytes()).await;
        let _ = stdin.shutdown().await;
    });
    let mut errors = tokio::spawn(async move {
        let mut text = Vec::new();
        let _ = (&mut stderr)
            .take(MAX_ERROR_BYTES)
            .read_to_end(&mut text)
            .await;
        // Keep draining so the command is never stuck writing.
        let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
        text
    });

    let mut bytes = Vec::new();
    let work = async {
        let _ = (&mut stdout)
            .take(MAX_OUTPUT_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .await;
        let truncated = bytes.len() > MAX_OUTPUT_BYTES;
        if truncated {
            // It has said more than a status line holds: stop it.
            kill();
        }
        (truncated, child.wait().await)
    };
    let finished = tokio::time::timeout(timeout, work).await;

    let (truncated, end) = match finished {
        Ok((truncated, Ok(status))) => (
            truncated,
            // Killed for saying too much: what it said still counts.
            End::Exited(if truncated { Some(0) } else { status.code() }),
        ),
        Ok((truncated, Err(_))) => (truncated, End::Exited(None)),
        Err(_) => {
            kill();
            let _ = child.start_kill();
            (false, End::TimedOut)
        }
    };
    // After a timeout nothing is worth waiting for.
    let stderr = match end {
        End::TimedOut => {
            errors.abort();
            Vec::new()
        }
        // Something the command left running may still hold the pipe open;
        // its error output is not worth waiting for.
        _ => match tokio::time::timeout(Duration::from_millis(200), &mut errors).await {
            Ok(text) => text.unwrap_or_default(),
            Err(_) => {
                errors.abort();
                Vec::new()
            }
        },
    };

    if truncated {
        bytes.truncate(MAX_OUTPUT_BYTES);
        // Not half a line.
        let end = bytes
            .iter()
            .rposition(|byte| *byte == b'\n')
            .map_or(0, |index| index + 1);
        bytes.truncate(end);
    }
    Ran {
        stdout: String::from_utf8_lossy(&bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr).into_owned(),
        truncated,
        end,
    }
}
