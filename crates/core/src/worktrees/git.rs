//! Running `git`. Always an argument array, never a shell string.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::path::Path;
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::process::Command;

use crate::{Error, Result};

/// Long enough for a checkout of a large repository, short enough that a
/// stuck git (a hook waiting for input, a dead network mount) cannot hold a
/// request open for ever.
pub(crate) const TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) struct Output {
    pub success: bool,
    /// The exit code; `None` when a signal ended git.
    pub code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

/// `git -C <dir> <args...>`, set up to run unattended.
fn command<I, S>(dir: &Path, args: I) -> Command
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
    command
}

fn spawn_error(error: std::io::Error) -> Error {
    if error.kind() == std::io::ErrorKind::NotFound {
        Error::other("git is not installed, or not on the daemon's PATH")
    } else {
        Error::other(format!("could not run git: {error}"))
    }
}

/// Runs `git -C <dir> <args...>` and returns whatever it printed, whether it
/// succeeded or not. Fails only if git could not be run at all.
pub(crate) async fn output<I, S>(dir: &Path, args: I) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    output_within(dir, args, TIMEOUT).await
}

/// Like [`output`], for a command that should be quick: git is stopped and
/// the call fails once `limit` has passed. For reads a panel waits on, where
/// one stuck worktree must not hold up the rest for two minutes.
pub(crate) async fn output_within<I, S>(dir: &Path, args: I, limit: Duration) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let child = crate::process::spawn(&mut command(dir, args)).map_err(spawn_error)?;
    finish(child, limit).await
}

/// [`output_within`] for one of many commands that run at once: whatever else
/// wants to start, a terminal or an agent, goes first.
pub(crate) async fn output_later<I, S>(dir: &Path, args: I, limit: Duration) -> Result<Output>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let child = crate::process::spawn_later(&mut command(dir, args)).map_err(spawn_error)?;
    finish(child, limit).await
}

async fn finish(child: tokio::process::Child, limit: Duration) -> Result<Output> {
    // Dropping the wait when the limit passes stops git (`kill_on_drop`).
    let finished = tokio::time::timeout(limit, child.wait_with_output())
        .await
        .map_err(|_| Error::other("git did not finish in time"))??;

    Ok(Output {
        success: finished.status.success(),
        code: finished.status.code(),
        stdout: String::from_utf8_lossy(&finished.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&finished.stderr).into_owned(),
    })
}

/// Like [`output`], but keeps at most `max_bytes` of stdout and stops git as
/// soon as it has printed more, so a huge diff is never held in memory.
///
/// The second value is true when output was cut. Cut output ends at the end
/// of a line, and `success` and `code` then say nothing (git was killed).
pub(crate) async fn output_capped<I, S>(
    dir: &Path,
    args: I,
    max_bytes: usize,
) -> Result<(Output, bool)>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    /// Enough for any explanation git gives; more is noise.
    const MAX_STDERR_BYTES: u64 = 64 * 1024;

    let mut child = crate::process::spawn(&mut command(dir, args)).map_err(spawn_error)?;
    let mut stdout = child.stdout.take().expect("stdout is piped");
    let mut stderr = child.stderr.take().expect("stderr is piped");

    let work = async {
        // Read on its own task, so git never blocks on a full stderr pipe
        // while stdout is being read.
        let errors = tokio::spawn(async move {
            let mut text = Vec::new();
            let _ = (&mut stderr)
                .take(MAX_STDERR_BYTES)
                .read_to_end(&mut text)
                .await;
            // Keep draining so git is never stuck writing.
            let _ = tokio::io::copy(&mut stderr, &mut tokio::io::sink()).await;
            text
        });

        let mut bytes = Vec::new();
        (&mut stdout)
            .take(max_bytes as u64 + 1)
            .read_to_end(&mut bytes)
            .await?;
        let truncated = bytes.len() > max_bytes;
        if truncated {
            bytes.truncate(max_bytes);
            let end = bytes
                .iter()
                .rposition(|byte| *byte == b'\n')
                .map_or(0, |index| index + 1);
            bytes.truncate(end);
            let _ = child.start_kill();
        }
        drop(stdout);
        let status = child.wait().await?;
        let errors = errors.await.unwrap_or_default();
        Ok::<_, std::io::Error>((
            Output {
                success: truncated || status.success(),
                code: status.code(),
                stdout: String::from_utf8_lossy(&bytes).into_owned(),
                stderr: String::from_utf8_lossy(&errors).into_owned(),
            },
            truncated,
        ))
    };

    Ok(tokio::time::timeout(TIMEOUT, work)
        .await
        .map_err(|_| Error::other("git did not finish in time"))??)
}

/// Runs git and returns its stdout. A git failure becomes [`Error::Invalid`]
/// carrying git's own explanation, which is what the user needs to read.
pub(crate) async fn run<I, S>(dir: &Path, args: I) -> Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    run_within(dir, args, TIMEOUT).await
}

/// Like [`run`], with the limit of [`output_within`].
pub(crate) async fn run_within<I, S>(dir: &Path, args: I, limit: Duration) -> Result<String>
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let args: Vec<OsString> = args
        .into_iter()
        .map(|arg| arg.as_ref().to_os_string())
        .collect();
    let result = output_within(dir, &args, limit).await?;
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

/// Which of `paths` git ignores in the worktree `dir`, each as it was given.
/// A folder that may not exist there needs a `/` at its end, or a pattern
/// like `dist/` does not match it.
pub(crate) async fn ignored(dir: &Path, paths: &[String]) -> Result<HashSet<String>> {
    if paths.is_empty() {
        return Ok(HashSet::new());
    }
    let mut child = command(dir, ["check-ignore", "-z", "--stdin"])
        .stdin(Stdio::piped())
        .spawn()
        .map_err(spawn_error)?;
    let mut stdin = child.stdin.take().expect("stdin is piped");
    // `./`: a name that starts with `:` would mean something else to git.
    let names: String = paths.iter().map(|path| format!("./{path}\0")).collect();
    // On its own task: git answers while it still reads.
    tokio::spawn(async move {
        // Git says itself why it stopped reading.
        let _ = stdin.write_all(names.as_bytes()).await;
    });
    let finished = tokio::time::timeout(TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| Error::other("git did not finish in time"))??;
    // 1: none of them.
    if !matches!(finished.status.code(), Some(0 | 1)) {
        let said = readable(&String::from_utf8_lossy(&finished.stderr));
        return Err(Error::other(format!("git check-ignore failed: {said}")));
    }
    Ok(String::from_utf8_lossy(&finished.stdout)
        .split('\0')
        .filter_map(|path| path.strip_prefix("./"))
        .map(str::to_string)
        .collect())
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
    async fn a_command_that_outlasts_its_limit_fails_instead_of_being_waited_for() {
        let tmp = tempfile::tempdir().unwrap();
        // A git command that takes seconds (an alias that sleeps), given far
        // less. `git version` with no time at all can finish first on a fast machine.
        let error = run_within(
            tmp.path(),
            ["-c", "alias.wait=!sleep 5", "wait"],
            Duration::from_millis(50),
        )
        .await
        .unwrap_err();
        assert!(
            matches!(&error, Error::Other(message) if message == "git did not finish in time"),
            "got {error:?}"
        );
        assert!(
            output_within(tmp.path(), ["version"], TIMEOUT)
                .await
                .unwrap()
                .success
        );
    }

    #[tokio::test]
    async fn capped_output_is_cut_at_a_line_and_says_so() {
        let tmp = tempfile::tempdir().unwrap();
        // `git help -a` prints far more than 200 bytes and needs no repository.
        let (cut, truncated) = output_capped(tmp.path(), ["help", "-a"], 200)
            .await
            .unwrap();
        assert!(truncated);
        assert!(cut.stdout.len() <= 200);
        assert!(cut.stdout.ends_with('\n'), "{:?}", cut.stdout);

        let (whole, truncated) = output_capped(tmp.path(), ["version"], 200).await.unwrap();
        assert!(!truncated);
        assert!(whole.success);
        assert!(whole.stdout.starts_with("git version"));
    }

    #[tokio::test]
    async fn a_missing_directory_is_reported_by_git_not_as_missing_git() {
        let tmp = tempfile::tempdir().unwrap();
        let error = run(&tmp.path().join("gone"), ["status"]).await.unwrap_err();
        assert!(matches!(error, Error::Invalid(_)), "got {error:?}");
    }

    #[tokio::test]
    async fn a_command_that_fails_without_a_word_is_named() {
        let tmp = tempfile::tempdir().unwrap();
        // Exits with 1 and prints nothing when the setting is not there.
        let args = ["config", "--file", "/dev/null", "--get", "no.such"];
        let error = run(tmp.path(), args).await.unwrap_err();
        assert!(
            matches!(&error, Error::Invalid(message) if message == "git config failed"),
            "got {error:?}"
        );
    }

    #[test]
    fn a_missing_git_is_told_from_one_that_cannot_be_started() {
        let missing = spawn_error(std::io::ErrorKind::NotFound.into());
        assert!(
            missing.to_string().contains("git is not installed"),
            "{missing}"
        );
        let denied = spawn_error(std::io::ErrorKind::PermissionDenied.into()).to_string();
        assert!(denied.starts_with("could not run git: "), "{denied}");
    }
}
