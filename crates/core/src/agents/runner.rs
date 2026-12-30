//! Process execution for provider detection, behind a trait so tests never run
//! a real CLI or touch a real login.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use async_trait::async_trait;

/// How long a version or status command may take before we give up on it.
const TIMEOUT: Duration = Duration::from_secs(5);
/// Longest version string we keep.
const MAX_VERSION_CHARS: usize = 80;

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

    /// Extra environment for processes started for a provider.
    fn env(&self) -> Vec<(String, String)> {
        Vec::new()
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

/// `PATH` plus the places agent CLIs are commonly installed.
///
/// A Mac app started from Finder gets a minimal `PATH` without Homebrew or the
/// user's own bin directories, so searching `PATH` alone would report every
/// agent as missing.
fn search_path(path: Option<OsString>, home: Option<PathBuf>) -> OsString {
    let mut dirs: Vec<PathBuf> = path
        .as_ref()
        .map(|path| std::env::split_paths(path).collect())
        .unwrap_or_default();
    let mut extra = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = home {
        for sub in [
            ".local/bin",
            ".cargo/bin",
            ".bun/bin",
            ".npm-global/bin",
            ".opencode/bin",
        ] {
            extra.push(home.join(sub));
        }
    }
    for dir in extra {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| path.unwrap_or_default())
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
        let output = tokio::time::timeout(TIMEOUT, command.output())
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
        let status = tokio::time::timeout(TIMEOUT, command.status())
            .await
            .ok()?
            .ok()?;
        status.code()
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
    fn search_path_keeps_path_first_and_adds_common_install_dirs_once() {
        let path = std::env::join_paths(["/usr/bin", "/opt/homebrew/bin"]).unwrap();
        let joined = search_path(Some(path), Some(PathBuf::from("/home/me")));
        let dirs: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(dirs[0], PathBuf::from("/usr/bin"));
        assert_eq!(
            dirs.iter()
                .filter(|dir| dir.as_path() == Path::new("/opt/homebrew/bin"))
                .count(),
            1
        );
        assert!(dirs.contains(&PathBuf::from("/home/me/.local/bin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
    }

    #[test]
    fn search_path_works_without_path_or_home() {
        let joined = search_path(None, None);
        let dirs: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin")
            ]
        );
    }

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
    fn a_missing_program_is_not_located() {
        let runner = SystemRunner::new();
        assert_eq!(
            runner.locate("workspace-test-no-such-agent-binary-7f3a"),
            None
        );
    }
}
