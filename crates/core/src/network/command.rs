//! Running a mesh VPN's command-line tool, behind a trait so the parsers can
//! be tested against recorded output.

use std::path::PathBuf;
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;

/// What happened when a command was run.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CommandOutcome {
    /// The program is not on this machine. A normal state, not an error.
    NotInstalled,
    /// The program ran to completion.
    Finished {
        success: bool,
        stdout: String,
        stderr: String,
    },
    /// The program exists but could not be run, or did not finish in time.
    Failed(String),
}

/// Runs a program with arguments. Arguments are passed as an array, never
/// through a shell.
#[async_trait]
pub trait CommandRunner: Send + Sync {
    async fn run(&self, program: &str, args: &[&str]) -> CommandOutcome;
}

/// Runs real programs, with a time limit.
pub struct SystemRunner {
    pub timeout: Duration,
}

impl Default for SystemRunner {
    fn default() -> Self {
        Self {
            timeout: Duration::from_secs(4),
        }
    }
}

fn resolve(program: &str) -> Option<PathBuf> {
    let path = PathBuf::from(program);
    if path.is_absolute() {
        return path.is_file().then_some(path);
    }
    which::which(program).ok()
}

#[async_trait]
impl CommandRunner for SystemRunner {
    async fn run(&self, program: &str, args: &[&str]) -> CommandOutcome {
        let Some(path) = resolve(program) else {
            return CommandOutcome::NotInstalled;
        };
        let mut command = tokio::process::Command::new(path);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let child = match crate::process::spawn(&mut command) {
            Ok(child) => child,
            Err(error) => return CommandOutcome::Failed(error.to_string()),
        };
        match tokio::time::timeout(self.timeout, child.wait_with_output()).await {
            Err(_) => CommandOutcome::Failed("did not answer in time".into()),
            Ok(Err(error)) => CommandOutcome::Failed(error.to_string()),
            Ok(Ok(output)) => CommandOutcome::Finished {
                success: output.status.success(),
                stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
                stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            },
        }
    }
}

/// Tries each candidate program until one is installed.
pub(crate) async fn run_first(
    runner: &dyn CommandRunner,
    programs: &[&str],
    args: &[&str],
) -> CommandOutcome {
    for program in programs {
        match runner.run(program, args).await {
            CommandOutcome::NotInstalled => continue,
            outcome => return outcome,
        }
    }
    CommandOutcome::NotInstalled
}

/// The first non-empty line of a tool's output, shortened, for showing to the
/// user as the reason a provider is not running.
pub(crate) fn first_line(text: &str) -> Option<String> {
    let line = text.lines().map(str::trim).find(|line| !line.is_empty())?;
    let mut short: String = line.chars().take(160).collect();
    if line.chars().count() > 160 {
        short.push('…');
    }
    Some(short)
}

/// A stand-in for real commands, for tests in this crate and in the daemon.
pub mod fake {
    use std::collections::HashMap;
    use std::sync::Mutex;

    use super::*;

    /// Answers commands from a table keyed by `"program arg arg"`. Anything
    /// not in the table is "not installed".
    #[derive(Default)]
    pub struct FakeRunner {
        answers: Mutex<HashMap<String, CommandOutcome>>,
        pub calls: Mutex<Vec<String>>,
    }

    impl FakeRunner {
        pub fn new() -> Self {
            Self::default()
        }

        pub fn ok(self, command: &str, stdout: &str) -> Self {
            self.now(command, stdout);
            self
        }

        /// What a command prints from now on.
        pub fn now(&self, command: &str, stdout: &str) {
            let outcome = CommandOutcome::Finished {
                success: true,
                stdout: stdout.into(),
                stderr: String::new(),
            };
            self.answers.lock().unwrap().insert(command.into(), outcome);
        }

        pub fn fails(self, command: &str, stderr: &str) -> Self {
            self.answers.lock().unwrap().insert(
                command.into(),
                CommandOutcome::Finished {
                    success: false,
                    stdout: String::new(),
                    stderr: stderr.into(),
                },
            );
            self
        }

        pub fn outcome(self, command: &str, outcome: CommandOutcome) -> Self {
            self.answers.lock().unwrap().insert(command.into(), outcome);
            self
        }
    }

    #[async_trait]
    impl CommandRunner for FakeRunner {
        async fn run(&self, program: &str, args: &[&str]) -> CommandOutcome {
            let key = std::iter::once(program)
                .chain(args.iter().copied())
                .collect::<Vec<_>>()
                .join(" ");
            self.calls.lock().unwrap().push(key.clone());
            self.answers
                .lock()
                .unwrap()
                .get(&key)
                .cloned()
                .unwrap_or(CommandOutcome::NotInstalled)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn a_missing_program_is_not_installed() {
        let runner = SystemRunner::default();
        assert_eq!(
            runner.run("workspace-no-such-program-xyz", &[]).await,
            CommandOutcome::NotInstalled
        );
        assert_eq!(
            runner.run("/no/such/dir/tool", &["status"]).await,
            CommandOutcome::NotInstalled
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_slow_program_is_cut_off() {
        let runner = SystemRunner {
            timeout: Duration::from_millis(100),
        };
        let outcome = runner.run("sleep", &["5"]).await;
        assert_eq!(
            outcome,
            CommandOutcome::Failed("did not answer in time".into())
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn output_and_exit_status_are_captured() {
        let runner = SystemRunner::default();
        let outcome = runner
            .run("sh", &["-c", "echo out; echo err >&2; exit 3"])
            .await;
        assert_eq!(
            outcome,
            CommandOutcome::Finished {
                success: false,
                stdout: "out\n".into(),
                stderr: "err\n".into(),
            }
        );
    }

    #[test]
    fn first_line_skips_blanks_and_shortens() {
        assert_eq!(first_line("\n  hello \nworld"), Some("hello".into()));
        assert_eq!(first_line("  \n"), None);
        assert_eq!(first_line(&"x".repeat(500)).unwrap().chars().count(), 161);
    }
}
