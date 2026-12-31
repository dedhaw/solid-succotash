//! Where `tracing` output goes: to stderr, as always, and to a log file in
//! the data directory, `<data dir>/logs/workspace.log`, so that what the
//! daemon decided can be read after the fact even when nobody watched the
//! terminal (the desktop app is usually not started from one).
//!
//! The file is opened after the subscriber is installed ([`open_file`]):
//! the desktop app only learns its data directory once Tauri is set up.
//! Lines from before that go to stderr only. A file that cannot be opened is
//! reported and left out; it never stops the app.
//!
//! The file is kept small: past [`MAX_LOG_BYTES`] when it is opened, it
//! becomes `workspace.log.1` (replacing an older one) and a new file starts.

use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use tracing_subscriber::fmt::MakeWriter;
use tracing_subscriber::layer::SubscriberExt as _;
use tracing_subscriber::util::SubscriberInitExt as _;
use tracing_subscriber::{EnvFilter, Layer as _};

/// The log file's name, in `<data dir>/logs/`.
pub const LOG_FILE: &str = "workspace.log";
/// Past this size when it is opened, the log file is rotated.
pub const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

/// Our crates say what they do (`info`); dependencies only what goes wrong.
/// `RUST_LOG` replaces this.
pub const DEFAULT_FILTER: &str = "warn,workspace_core=info,workspace_daemon=info,workspaced=info,\
     workspace_desktop_lib=info,workspace_relay=info";

/// The log file, once [`open_file`] has opened it.
static FILE: Mutex<Option<File>> = Mutex::new(None);

/// Installs the subscriber: stderr, and the log file once it is open. The
/// filter is `RUST_LOG`, else [`DEFAULT_FILTER`]. A second call does nothing
/// (tests, or an embedder that set its own subscriber).
pub fn init() {
    let filter =
        || EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(DEFAULT_FILTER));
    let _ = tracing_subscriber::registry()
        .with(tracing_subscriber::fmt::layer().with_filter(filter()))
        .with(
            tracing_subscriber::fmt::layer()
                .with_ansi(false)
                .with_writer(LogFile)
                .with_filter(filter()),
        )
        .try_init();
}

/// Opens `<data_dir>/logs/workspace.log` for the subscriber [`init`]
/// installed, rotating it first if it is too big. Returns the file's path.
/// Failing is reported on stderr's log and changes nothing else.
pub fn open_file(data_dir: &Path) -> Option<PathBuf> {
    let path = data_dir.join("logs").join(LOG_FILE);
    match open_rotated(&path, MAX_LOG_BYTES) {
        Ok(file) => {
            *FILE.lock().unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(file);
            tracing::info!(path = %path.display(), "logging to a file");
            Some(path)
        }
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "cannot write the log file; logging to stderr only");
            None
        }
    }
}

/// Opens `path` to append to, creating it and its directory. When it is
/// already larger than `max_bytes` it is first renamed to `<path>.1`,
/// replacing that, so that one older file is kept.
pub fn open_rotated(path: &Path, max_bytes: u64) -> io::Result<File> {
    if let Some(dir) = path.parent() {
        fs::create_dir_all(dir)?;
    }
    if fs::metadata(path).is_ok_and(|metadata| metadata.len() > max_bytes) {
        let mut old = path.as_os_str().to_owned();
        old.push(".1");
        fs::rename(path, PathBuf::from(old))?;
    }
    OpenOptions::new().create(true).append(true).open(path)
}

/// Writes to the log file if one is open, else nowhere.
#[derive(Clone, Copy)]
struct LogFile;

impl<'a> MakeWriter<'a> for LogFile {
    type Writer = LogFile;

    fn make_writer(&'a self) -> Self::Writer {
        LogFile
    }
}

impl Write for LogFile {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let mut file = FILE.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        match file.as_mut() {
            // A line that cannot be written is lost, not an error for the
            // code that logged it.
            Some(file) => {
                let _ = file.write_all(buf);
                Ok(buf.len())
            }
            None => Ok(buf.len()),
        }
    }

    fn flush(&mut self) -> io::Result<()> {
        match FILE
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .as_mut()
        {
            Some(file) => file.flush(),
            None => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_log_file_is_made_with_its_directory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("logs").join(LOG_FILE);
        let mut file = open_rotated(&path, 100).unwrap();
        file.write_all(b"one\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\n");
    }

    #[test]
    fn a_small_log_file_is_appended_to() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(LOG_FILE);
        fs::write(&path, "old\n").unwrap();
        let mut file = open_rotated(&path, 100).unwrap();
        file.write_all(b"new\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "old\nnew\n");
        assert!(!dir.path().join("workspace.log.1").exists());
    }

    #[test]
    fn a_big_log_file_is_rotated_and_one_old_file_kept() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(LOG_FILE);
        let old = dir.path().join("workspace.log.1");
        fs::write(&old, "oldest\n").unwrap();
        fs::write(&path, "x".repeat(101)).unwrap();
        let mut file = open_rotated(&path, 100).unwrap();
        file.write_all(b"fresh\n").unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "fresh\n");
        assert_eq!(fs::read_to_string(&old).unwrap(), "x".repeat(101));
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 2);
    }

    #[test]
    fn a_log_file_that_cannot_be_made_is_an_error_not_a_panic() {
        let dir = tempfile::tempdir().unwrap();
        // A file where the directory should be.
        fs::write(dir.path().join("logs"), "").unwrap();
        assert!(open_file(dir.path()).is_none());
    }
}
