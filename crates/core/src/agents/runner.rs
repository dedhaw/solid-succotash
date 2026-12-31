//! Process execution for provider detection, behind a trait so tests never run
//! a real CLI or touch a real login.

use std::ffi::OsString;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::{Duration, Instant};

use async_trait::async_trait;
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use crate::path::search_path;

/// How long a version or status command may take before we give up on it.
const TIMEOUT: Duration = Duration::from_secs(5);
/// How long a CLI may take to print its help, and how much of it is read.
const HELP_TIMEOUT: Duration = Duration::from_secs(2);
const MAX_HELP_BYTES: u64 = 1024 * 1024;
/// Longest version string we keep.
const MAX_VERSION_CHARS: usize = 80;
/// How long a process that was asked something gets to leave by itself, once
/// it has answered and its input is closed, before it is killed.
const LEAVE_GRACE: Duration = Duration::from_secs(2);

/// How much a command whose output is read may take.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    pub time: Duration,
    /// Of standard output.
    pub bytes: usize,
}

/// The few things the agents service needs from the operating system.
#[async_trait]
pub trait CommandRunner: Send + Sync {
    /// Absolute path of `program`, or `None` if it is not installed.
    fn locate(&self, program: &str) -> Option<PathBuf>;

    /// Runs a command and returns the first non-empty line it printed.
    /// `None` if it could not run, failed, printed nothing or timed out.
    /// Only ever used for version commands.
    async fn first_line(&self, program: &Path, args: &[String]) -> Option<String>;

    /// Runs a command with its output discarded and returns its exit code.
    /// `None` if it could not run, was killed or timed out.
    ///
    /// Sign-in checks go through here: the output of a status command can
    /// name an account, so it is never captured, only the exit code is used.
    async fn exit_code(&self, program: &Path, args: &[String]) -> Option<i32>;

    /// Runs a command in `cwd` and returns what it printed on its standard
    /// output. `None` if it could not run, failed, or printed more or took
    /// longer than `limits` allow.
    ///
    /// Only ever used for the commands that list a provider's models or the
    /// account's usage limits, never for a status command. The caller reads the fields it needs and drops
    /// the rest: the output is not stored or logged.
    async fn stdout(
        &self,
        program: &Path,
        args: &[String],
        cwd: &Path,
        limits: Limits,
    ) -> Option<Vec<u8>>;

    /// Starts a command in `cwd`, writes `request` as one line to its
    /// standard input and returns the first line it prints for which `wanted`
    /// is true. The process is then ended. `None` if it could not run, or it
    /// ended, printed more or took longer than `limits` allow before such a
    /// line.
    ///
    /// For a CLI that lists its models in answer to a request. The same rule
    /// holds as for [`CommandRunner::stdout`]: nothing is stored or logged.
    async fn ask(
        &self,
        program: &Path,
        args: &[String],
        cwd: &Path,
        request: &str,
        wanted: &(dyn Fn(&str) -> bool + Send + Sync),
        limits: Limits,
    ) -> Option<String>;

    /// Whether `program --help` lists `flag`. False when it does not answer
    /// in time. Blocks: sessions are started again before the daemon serves.
    fn knows_flag(&self, program: &Path, flag: &str) -> bool;

    /// The person's home directory, where the CLIs keep their own files.
    fn home(&self) -> Option<PathBuf> {
        dirs::home_dir()
    }

    /// Where Claude Code keeps its files, when it was told another place than
    /// the home directory's `.claude`.
    fn claude_config(&self) -> Option<PathBuf> {
        let set = std::env::var_os("CLAUDE_CONFIG_DIR").filter(|dir| !dir.is_empty());
        set.map(PathBuf::from)
    }

    /// Extra environment for processes started for a provider.
    fn env(&self) -> Vec<(String, String)> {
        Vec::new()
    }

    /// The shell that runs the person's own commands: their login shell.
    fn shell(&self) -> PathBuf {
        crate::terminal::login_shell()
    }
}

/// Runs real commands.
pub struct SystemRunner {
    search_path: OsString,
}

impl SystemRunner {
    pub fn new() -> Self {
        Self {
            search_path: search_path(std::env::var_os("PATH"), dirs::home_dir()),
        }
    }

    fn command(&self, program: &Path, args: &[String]) -> tokio::process::Command {
        let mut command = tokio::process::Command::new(program);
        command
            .args(args)
            .env("PATH", &self.search_path)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        command
    }
}

impl Default for SystemRunner {
    fn default() -> Self {
        Self::new()
    }
}

/// Whether a help text has `flag` as a word of its own.
fn lists_flag(help: &str, flag: &str) -> bool {
    help.split(|ch: char| !(ch.is_alphanumeric() || ch == '-' || ch == '_'))
        .any(|word| word == flag)
}

fn first_non_empty_line(output: &[u8]) -> Option<String> {
    let text = String::from_utf8_lossy(output);
    let line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    Some(line.chars().take(MAX_VERSION_CHARS).collect())
}

#[async_trait]
impl CommandRunner for SystemRunner {
    fn locate(&self, program: &str) -> Option<PathBuf> {
        let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
        which::which_in(program, Some(&self.search_path), cwd).ok()
    }

    async fn first_line(&self, program: &Path, args: &[String]) -> Option<String> {
        let mut command = self.command(program, args);
        command.stdout(Stdio::piped());
        let child = crate::process::spawn(&mut command).ok()?;
        let output = tokio::time::timeout(TIMEOUT, child.wait_with_output())
            .await
            .ok()?
            .ok()?;
        if !output.status.success() {
            return None;
        }
        first_non_empty_line(&output.stdout)
    }

    async fn exit_code(&self, program: &Path, args: &[String]) -> Option<i32> {
        let mut command = self.command(program, args);
        command.stdout(Stdio::null());
        let mut child = crate::process::spawn(&mut command).ok()?;
        let status = tokio::time::timeout(TIMEOUT, child.wait())
            .await
            .ok()?
            .ok()?;
        status.code()
    }

    async fn stdout(
        &self,
        program: &Path,
        args: &[String],
        cwd: &Path,
        limits: Limits,
    ) -> Option<Vec<u8>> {
        let mut command = self.command(program, args);
        command.current_dir(cwd).stdout(Stdio::piped());
        // Dropped, and with that killed, when the time is up.
        let mut child = crate::process::spawn(&mut command).ok()?;
        let stdout = child.stdout.take()?;
        let finished = async {
            let mut output = Vec::new();
            stdout
                .take(limits.bytes as u64 + 1)
                .read_to_end(&mut output)
                .await
                .ok()?;
            if output.len() > limits.bytes {
                return None;
            }
            child.wait().await.ok()?.success().then_some(output)
        };
        tokio::time::timeout(limits.time, finished).await.ok()?
    }

    async fn ask(
        &self,
        program: &Path,
        args: &[String],
        cwd: &Path,
        request: &str,
        wanted: &(dyn Fn(&str) -> bool + Send + Sync),
        limits: Limits,
    ) -> Option<String> {
        let mut command = self.command(program, args);
        command
            .current_dir(cwd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut child = crate::process::spawn(&mut command).ok()?;
        let mut stdin = child.stdin.take()?;
        let stdout = child.stdout.take()?;
        let answered = async {
            stdin.write_all(request.as_bytes()).await.ok()?;
            stdin.write_all(b"\n").await.ok()?;
            stdin.flush().await.ok()?;
            let mut reader = BufReader::new(stdout.take(limits.bytes as u64));
            let mut line = Vec::new();
            loop {
                line.clear();
                if reader.read_until(b'\n', &mut line).await.ok()? == 0 {
                    return None;
                }
                let text = String::from_utf8_lossy(&line);
                if wanted(&text) {
                    return Some(text.into_owned());
                }
            }
        };
        let answer = tokio::time::timeout(limits.time, answered)
            .await
            .ok()
            .flatten();
        // Closing its input is the polite way to ask it to leave. One that
        // did not answer is not waited for.
        drop(stdin);
        let grace = if answer.is_some() {
            LEAVE_GRACE
        } else {
            Duration::ZERO
        };
        if tokio::time::timeout(grace, child.wait()).await.is_err() {
            let _ = child.start_kill();
            let _ = child.wait().await;
        }
        answer
    }

    fn knows_flag(&self, program: &Path, flag: &str) -> bool {
        let started = std::process::Command::new(program)
            .arg("--help")
            .env("PATH", &self.search_path)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let Ok(mut child) = started else {
            return false;
        };
        // Some print their help as an error (`agy` 1.6.7), so both are read.
        let (said, help) = std::sync::mpsc::channel();
        let stdout = child.stdout.take().map(|out| Box::new(out) as _);
        let stderr = child.stderr.take().map(|err| Box::new(err) as _);
        let outputs: [Option<Box<dyn Read + Send>>; 2] = [stdout, stderr];
        for output in outputs.into_iter().flatten() {
            let said = said.clone();
            std::thread::spawn(move || {
                let mut text = Vec::new();
                let _ = output.take(MAX_HELP_BYTES).read_to_end(&mut text);
                let _ = said.send(text);
            });
        }
        drop(said);
        let deadline = Instant::now() + HELP_TIMEOUT;
        let mut known = false;
        while !known {
            let left = deadline.saturating_duration_since(Instant::now());
            let Ok(text) = help.recv_timeout(left) else {
                break;
            };
            known = lists_flag(&String::from_utf8_lossy(&text), flag);
        }
        let _ = child.kill();
        let _ = child.wait();
        known
    }

    fn env(&self) -> Vec<(String, String)> {
        match self.search_path.to_str() {
            Some(path) => vec![("PATH".to_string(), path.to_string())],
            None => Vec::new(),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_the_first_non_empty_line_and_is_bounded() {
        assert_eq!(
            first_non_empty_line(b"\n  tool 1.2.3  \nmore\n").as_deref(),
            Some("tool 1.2.3")
        );
        assert_eq!(first_non_empty_line(b"  \n"), None);
        let long = "x".repeat(500);
        assert_eq!(
            first_non_empty_line(long.as_bytes()).unwrap().len(),
            MAX_VERSION_CHARS
        );
    }

    #[test]
    fn a_flag_is_looked_for_as_a_word_of_its_own() {
        let help = "  --standalone     Run alone\n  --no-daemon-x, -c=<X>  Other\n";
        assert!(lists_flag(help, "--standalone"));
        assert!(!lists_flag(help, "--no-daemon"));
        assert!(!lists_flag("", "--standalone"));
    }

    #[cfg(unix)]
    #[test]
    fn a_cli_is_asked_for_its_help_and_one_that_cannot_answer_has_no_flag() {
        let tmp = tempfile::tempdir().unwrap();
        let runner = SystemRunner::new();
        // One prints its help as output, the other as an error.
        for (name, stream) in [("out", "1"), ("err", "2")] {
            let program = tmp.path().join(name);
            let script =
                format!("#!/bin/sh\n[ \"$1\" = --help ] && echo '  --own  Alone' >&{stream}\n");
            // Written by a shell, not by this process: a program another test
            // starts meanwhile holds a copy of every file open here, and Linux
            // does not run a file that is open for writing.
            let wrote = std::process::Command::new("/bin/sh")
                .args(["-c", r#"printf '%s' "$2" > "$1" && chmod +x "$1""#, "sh"])
                .arg(&program)
                .arg(&script)
                .status()
                .unwrap();
            assert!(wrote.success());
            assert!(runner.knows_flag(&program, "--own"), "{name}");
            assert!(!runner.knows_flag(&program, "--other"), "{name}");
        }
        assert!(!runner.knows_flag(&tmp.path().join("gone"), "--own"));
    }

    fn sh(script: &str) -> Vec<String> {
        vec!["-c".to_string(), script.to_string()]
    }

    #[tokio::test]
    async fn stdout_is_captured_whole_within_its_limits() {
        let runner = SystemRunner::new();
        let tmp = tempfile::tempdir().unwrap();
        let run = |script: &'static str, limit_ms: u64, bytes: usize| {
            let (runner, cwd) = (&runner, tmp.path());
            async move {
                let limits = Limits {
                    time: Duration::from_millis(limit_ms),
                    bytes,
                };
                runner
                    .stdout(Path::new("/bin/sh"), &sh(script), cwd, limits)
                    .await
            }
        };
        assert_eq!(
            run("printf 'a\\nb\\n'; echo hidden >&2", 10_000, 100).await,
            Some(b"a\nb\n".to_vec())
        );
        // Too much, a failure and too slow are all "no answer".
        assert_eq!(run("printf 'abcdef'", 10_000, 5).await, None);
        assert_eq!(run("echo partial; exit 3", 10_000, 100).await, None);
        assert_eq!(run("echo early; sleep 30", 200, 100).await, None);
        // It runs where it is told to.
        let here = run("pwd -P", 10_000, 4096).await.unwrap();
        let here = String::from_utf8(here).unwrap();
        assert_eq!(
            Path::new(here.trim()),
            tmp.path().canonicalize().unwrap().as_path()
        );
    }

    #[tokio::test]
    async fn ask_returns_the_wanted_line_and_ends_the_process() {
        let runner = SystemRunner::new();
        let tmp = tempfile::tempdir().unwrap();
        let ask = |script: &'static str, limit_ms: u64, bytes: usize| {
            let (runner, cwd) = (&runner, tmp.path());
            async move {
                runner
                    .ask(
                        Path::new("/bin/sh"),
                        &sh(script),
                        cwd,
                        "ping",
                        &|line: &str| line.starts_with("answer"),
                        Limits {
                            time: Duration::from_millis(limit_ms),
                            bytes,
                        },
                    )
                    .await
            }
        };
        // It answers what it was sent, after other lines, and would wait for
        // more input for ever if it were not asked to leave.
        let echo = "IFS= read -r line; echo noise; echo \"answer $line\"; while IFS= read -r more; do :; done";
        assert_eq!(
            ask(echo, 10_000, 4096).await.as_deref(),
            Some("answer ping\n")
        );
        assert_eq!(ask("echo noise", 10_000, 4096).await, None);
        assert_eq!(ask("echo noise; sleep 30", 200, 4096).await, None);
        assert_eq!(ask("echo 0123456789; echo answer", 10_000, 8).await, None);
    }

    #[test]
    fn a_missing_program_is_not_located() {
        let runner = SystemRunner::new();
        assert_eq!(
            runner.locate("workspace-test-no-such-agent-binary-7f3a"),
            None
        );
    }

    #[tokio::test]
    async fn a_version_or_status_command_that_cannot_answer_is_none() {
        let runner = SystemRunner::default();
        let sh_path = Path::new("/bin/sh");
        let first_line = |script: &'static str| {
            let runner = &runner;
            async move { runner.first_line(sh_path, &sh(script)).await }
        };
        assert_eq!(
            first_line("echo; echo tool 1.2").await.as_deref(),
            Some("tool 1.2")
        );
        assert_eq!(first_line("echo tool 1.2; exit 1").await, None);
        assert_eq!(first_line("echo oops >&2").await, None);

        assert_eq!(runner.exit_code(sh_path, &sh("exit 7")).await, Some(7));
        // Killed: not an exit code, so not "signed out".
        assert_eq!(runner.exit_code(sh_path, &sh("kill -9 $$")).await, None);

        // Uninstalled between being found and being run.
        let gone = Path::new("/nonexistent-dir/agent");
        assert_eq!(runner.first_line(gone, &[]).await, None);
        assert_eq!(runner.exit_code(gone, &[]).await, None);
    }

    #[tokio::test]
    #[ignore = "slow"]
    async fn a_version_or_status_command_that_hangs_is_given_up() {
        let runner = SystemRunner::new();
        let args = sh("echo early; exec sleep 600");
        let (line, code) = tokio::time::timeout(Duration::from_secs(60), async {
            tokio::join!(
                runner.first_line(Path::new("/bin/sh"), &args),
                runner.exit_code(Path::new("/bin/sh"), &args),
            )
        })
        .await
        .expect("neither is waited for");
        assert_eq!((line, code), (None, None));
    }

    #[tokio::test]
    async fn a_listing_command_that_cannot_start_or_leaves_early_is_no_answer() {
        let runner = SystemRunner::new();
        let tmp = tempfile::tempdir().unwrap();
        let limits = Limits {
            time: Duration::from_secs(20),
            bytes: 4096,
        };
        let shell = Path::new("/bin/sh");
        let gone = tmp.path().join("gone");
        let any = |_: &str| true;
        for (program, cwd) in [(gone.as_path(), tmp.path()), (shell, gone.as_path())] {
            let args = sh("echo hello");
            assert_eq!(runner.stdout(program, &args, cwd, limits).await, None);
            let answer = runner.ask(program, &args, cwd, "ping", &any, limits).await;
            assert_eq!(answer, None);
        }
        // Gone without reading what it was asked, which is more than a pipe
        // holds: writing it fails instead of waiting for ever.
        let request = "x".repeat(1024 * 1024);
        let args = sh("exit 0");
        let answer = runner
            .ask(shell, &args, tmp.path(), &request, &any, limits)
            .await;
        assert_eq!(answer, None);
    }

    /// Agents are started with this `PATH`, so it has to be the one their
    /// programs were found on.
    #[tokio::test]
    async fn started_agents_get_the_path_their_programs_were_found_on() {
        let runner = SystemRunner::new();
        let env = runner.env();
        assert_eq!(env.len(), 1);
        assert_eq!(env[0].0, "PATH");
        let limits = Limits {
            time: Duration::from_secs(20),
            bytes: 1024 * 1024,
        };
        let seen = runner
            .stdout(
                Path::new("/bin/sh"),
                &sh("printf %s \"$PATH\""),
                Path::new("/"),
                limits,
            )
            .await
            .unwrap();
        assert_eq!(String::from_utf8(seen).unwrap(), env[0].1);
        let found = runner.locate("sh").expect("sh is on every PATH");
        assert!(std::env::split_paths(&env[0].1).any(|dir| dir.join("sh") == found));
    }
}
