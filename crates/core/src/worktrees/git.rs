//! Running `git`. Always an argument array, never a shell string.

use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::process::Command;

use crate::{Error, Result};

/// Long enough for a checkout of a large repository, short enough that a
/// stuck git (a hook waiting for input, a dead network mount) cannot hold a
/// request open for ever.
const TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) struct Output {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
}

/// Runs `git -C <dir> <args...>` and returns whatever it printed, whether it
/// succeeded or not. Fails only if git could not be run at all.
pub(crate) async fn output<I, S>(dir: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut command = Command::new("git");
    command
        // Never touch the index just to refresh it: listing must not race
        // with an agent committing in the same worktree.
        .arg("--no-optional-locks")
        .arg("-C")
        .arg(dir)
        .args(args)
        // A daemon started from a git hook would inherit these and every
        // command would then act on the wrong repository.
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_PREFIX")
        // Never wait for a password or an editor: there is nobody to answer.
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_EDITOR", "true")
        // Messages are shown to the user and matched in tests: keep them stable.
        .env("LC_ALL", "C")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = command.spawn().map_err(|error| {
        if error.kind() == std::io::ErrorKind::NotFound {
            Error::other("git is not installed, or not on the daemon's PATH")
        } else {
            Error::other(format!("could not run git: {error}"))
        }
    })?;

    let finished = tokio::time::timeout(TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| Error::other("git did not finish in time"))??;

    Ok(Output {
        success: finished.status.success(),
        stdout: String::from_utf8_lossy(&finished.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&finished.stderr).into_owned(),
    })
}

/// Runs git and returns its stdout. A git failure becomes [`Error::Invalid`]
/// carrying git's own explanation, which is what the user needs to read.
pub(crate) async fn run<I, S>(dir: &Path, args: I) -> Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<OsString> = args
        .into_iter()
        .map(|arg| arg.as_ref().to_os_string())
        .collect();
    let result = output(dir, &args).await?;
    if result.success {
        return Ok(result.stdout);
    }
    let message = readable(&result.stderr);
    Err(Error::Invalid(if message.is_empty() {
        let subcommand = args
            .first()
            .map(|arg| arg.to_string_lossy().into_owned())
            .unwrap_or_default();
        format!("git {subcommand} failed")
    } else {
        message
    }))
}

/// Git's stderr as one readable line: what it marked `fatal:` or `error:`,
/// without those prefixes. Progress chatter ("Preparing worktree ...") is
/// only used when git marked nothing.
pub(crate) fn readable(stderr: &str) -> String {
    let lines: Vec<&str> = stderr
        .lines()
        .map(str::trim)
        // `hint:` lines suggest command-line flags, which mean nothing here.
        .filter(|line| !line.is_empty() && !line.starts_with("hint:"))
        .collect();
    let marked: Vec<&str> = lines
        .iter()
        .filter_map(|line| {
            ["fatal: ", "error: "]
                .iter()
                .find_map(|prefix| line.strip_prefix(prefix))
        })
        .collect();
    if marked.is_empty() { lines } else { marked }.join("; ")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readable_strips_prefixes_and_hints() {
        let stderr = "fatal: 'x' is already checked out at '/a'\nhint: use --force\n\n";
        assert_eq!(readable(stderr), "'x' is already checked out at '/a'");
        assert_eq!(
            readable("error: one\nfatal: two\n"),
            "one; two",
            "several lines are joined"
        );
        assert_eq!(
            readable("Preparing worktree (checking out 'main')\nfatal: 'main' is already used\n"),
            "'main' is already used",
            "progress output is dropped when git says what went wrong"
        );
        assert_eq!(
            readable("something odd happened\n"),
            "something odd happened",
            "unmarked output is better than nothing"
        );
        assert_eq!(readable(""), "");
    }

    #[tokio::test]
    async fn a_failing_git_command_is_an_invalid_error_with_gits_message() {
        let tmp = tempfile::tempdir().unwrap();
        let error = run(tmp.path(), ["rev-parse", "--git-dir"])
            .await
            .unwrap_err();
        match error {
            Error::Invalid(message) => assert!(
                message.contains("not a git repository"),
                "unexpected message: {message}"
            ),
            other => panic!("expected Invalid, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_missing_directory_is_reported_by_git_not_as_missing_git() {
        let tmp = tempfile::tempdir().unwrap();
        let error = run(&tmp.path().join("gone"), ["status"]).await.unwrap_err();
        assert!(matches!(error, Error::Invalid(_)), "got {error:?}");
    }
}
