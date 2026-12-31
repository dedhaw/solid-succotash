//! The `command` backend: run a program, read the result from its stdout.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncReadExt};
use tokio::process::Command;

use super::ModelError;

/// Most transcript text we keep. Anything beyond is read and thrown away so
/// the program is never blocked on a full pipe.
pub(super) const STDOUT_CAP: usize = 1024 * 1024;
const STDERR_CAP: usize = 64 * 1024;
/// How much of stderr goes into an error message.
const STDERR_SHOWN: usize = 600;

/// What `{language}` becomes when the caller did not ask for a language.
pub(super) const AUTO_LANGUAGE: &str = "auto";

/// Replaces the placeholders in one argument. Arguments are passed to the
/// program as they are, one each: no shell ever sees them.
pub(super) fn substitute(arg: &str, input: &Path, language: Option<&str>) -> String {
    // Language first: it is validated and cannot contain a placeholder, while
    // a path could in theory contain the text "{language}".
    arg.replace("{language}", language.unwrap_or(AUTO_LANGUAGE))
        .replace("{input}", &input.to_string_lossy())
}

/// Where `program` is. A bare name is looked up in `search_path`, which is
/// wider than the daemon's own `PATH` (see [`crate::path::search_path`]);
/// anything with a directory in it is used as written.
pub(super) fn resolve(program: &str, search_path: &OsStr) -> Result<PathBuf, ModelError> {
    if Path::new(program).components().count() > 1 {
        return Ok(PathBuf::from(program));
    }
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("/"));
    which::which_in(program, Some(search_path), cwd)
        .map_err(|_| ModelError::ProgramNotFound(program.to_string()))
}

/// Runs `program` and returns what it printed. The program is found on
/// `search_path` and runs with it as its `PATH`, so a wrapper script can call
/// `ffmpeg` and friends by name too.
pub(super) async fn run(
    program: &str,
    args: &[String],
    input: &Path,
    language: Option<&str>,
    search_path: &OsStr,
    timeout: Duration,
    stdout_cap: usize,
) -> Result<String, ModelError> {
    let mut command = Command::new(resolve(program, search_path)?);
    command
        .args(args.iter().map(|arg| substitute(arg, input, language)))
        .env("PATH", search_path)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let mut child = crate::process::spawn(&mut command).map_err(|error| match error.kind() {
        std::io::ErrorKind::NotFound => ModelError::ProgramNotFound(program.to_string()),
        std::io::ErrorKind::PermissionDenied => ModelError::Backend(format!(
            "{program} cannot be run: permission denied. Is it executable?"
        )),
        _ => ModelError::Backend(format!("{program} could not be started: {error}")),
    })?;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let finished = tokio::time::timeout(timeout, async {
        tokio::join!(
            read_capped(stdout, stdout_cap),
            read_capped(stderr, STDERR_CAP),
            child.wait(),
        )
    })
    .await;

    let (stdout, stderr, status) = match finished {
        Ok(done) => done,
        Err(_) => {
            let _ = child.start_kill();
            let _ = child.wait().await;
            return Err(ModelError::Timeout {
                secs: timeout.as_secs(),
            });
        }
    };
    let status =
        status.map_err(|error| ModelError::Backend(format!("{program} failed: {error}")))?;

    if !status.success() {
        let code = match status.code() {
            Some(code) => format!("exit code {code}"),
            None => "a signal".to_string(),
        };
        return Err(ModelError::CommandFailed {
            code,
            stderr: tail(&String::from_utf8_lossy(&stderr), STDERR_SHOWN),
        });
    }
    Ok(String::from_utf8_lossy(&stdout).trim().to_string())
}

/// Reads to the end, keeping at most `cap` bytes.
async fn read_capped(reader: Option<impl AsyncRead + Unpin>, cap: usize) -> Vec<u8> {
    let mut kept = Vec::new();
    let Some(mut reader) = reader else {
        return kept;
    };
    let mut buffer = [0u8; 8192];
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => return kept,
            Ok(read) => {
                let room = cap.saturating_sub(kept.len());
                kept.extend_from_slice(&buffer[..read.min(room)]);
            }
        }
    }
}

/// The last `max` characters of `text`, trimmed: the end of stderr is where
/// programs say what went wrong.
pub(super) fn tail(text: &str, max: usize) -> String {
    let text = text.trim();
    let count = text.chars().count();
    if count <= max {
        return text.to_string();
    }
    let kept: String = text.chars().skip(count - max).collect();
    format!("…{kept}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholders_are_replaced_inside_arguments() {
        let input = Path::new("/tmp/a b.wav");
        assert_eq!(substitute("{input}", input, None), "/tmp/a b.wav");
        assert_eq!(
            substitute("--file={input}", input, None),
            "--file=/tmp/a b.wav"
        );
        assert_eq!(substitute("{language}", input, Some("de")), "de");
        assert_eq!(substitute("{language}", input, None), "auto");
        assert_eq!(substitute("-nt", input, Some("de")), "-nt");
    }

    #[test]
    fn tail_keeps_the_end() {
        assert_eq!(tail("  short  ", 10), "short");
        assert_eq!(tail("0123456789", 4), "…6789");
    }
}
