//! One daemon at a time owns a data directory.
//!
//! A daemon loads its state when it starts, keeps it in memory and writes
//! whole files. Two on one directory undo each other's saves, and both carry
//! on the same chats. See `docs/adr/019-one-daemon-owns-a-data-directory.md`.

use std::fs::{File, OpenOptions, TryLockError};
use std::io::{Error, ErrorKind, Read, Result, Seek, Write};
use std::path::Path;
use std::time::{Duration, Instant};

const FILE: &str = "daemon.lock";

/// How long a new daemon waits for the old one to go. More than the old one
/// takes at most: see `Core::quit`.
const WAIT: Duration = Duration::from_secs(5);
const LOOK_EVERY: Duration = Duration::from_millis(20);

/// Makes this process the owner of `data_dir` (created if missing) until it
/// ends. Call it before anything reads or writes there. While another process
/// owns the directory this waits a few seconds, and then fails.
///
/// The system holds the lock for the process and drops it however the process
/// ends, so the file that stays behind means nothing. There is no way to give
/// the lock back earlier: a daemon that is quitting may still be writing.
pub fn own(data_dir: &Path) -> Result<()> {
    // Never closed, so locked until the process is gone.
    std::mem::forget(lock(data_dir, WAIT)?);
    Ok(())
}

fn lock(data_dir: &Path, wait: Duration) -> Result<File> {
    std::fs::create_dir_all(data_dir)?;
    // Not passed on to terminals and agents, which can outlive the daemon: the
    // standard library opens every file as close-on-exec.
    let path = data_dir.join(FILE);
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(&path)
        .map_err(|error| Error::new(error.kind(), format!("{}: {error}", path.display())))?;
    let started = Instant::now();
    let mut told = false;
    loop {
        match file.try_lock() {
            Ok(()) => break,
            Err(TryLockError::WouldBlock) if started.elapsed() >= wait => {
                return Err(taken(&mut file, data_dir));
            }
            Err(TryLockError::WouldBlock) => {
                if !told {
                    tracing::info!("waiting for another daemon to leave the data directory");
                    told = true;
                }
                std::thread::sleep(LOOK_EVERY);
            }
            // Some network disks know no locks. That must not keep the daemon
            // from starting there.
            Err(TryLockError::Error(error)) => {
                tracing::warn!(%error, "cannot lock the data directory; do not start a second daemon on it");
                return Ok(file);
            }
        }
    }
    // Only for the message another daemon shows, so failing is no harm.
    let _ = file
        .set_len(0)
        .and_then(|()| write!(file, "{}", std::process::id()));
    Ok(file)
}

fn taken(file: &mut File, data_dir: &Path) -> Error {
    let mut owner = String::new();
    let _ = file.rewind().and_then(|()| file.read_to_string(&mut owner));
    let owner = match owner.trim().parse::<u32>() {
        Ok(pid) => format!("another Workspace (process {pid})"),
        Err(_) => "another Workspace".into(),
    };
    Error::new(
        ErrorKind::WouldBlock,
        format!(
            "{owner} is using the data directory {}. Quit it and try again: only one can use it at a time.",
            data_dir.display()
        ),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: Duration = Duration::ZERO;

    #[test]
    fn one_at_a_time_and_the_other_is_told_who_has_it() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("not/there/yet");
        let first = lock(&data, NOW).unwrap();
        let error = lock(&data, NOW).unwrap_err().to_string();
        let pid = format!("(process {})", std::process::id());
        assert!(error.contains(&pid), "{error}");
        assert!(error.contains(&data.display().to_string()), "{error}");
        // Another directory is another matter.
        lock(&tmp.path().join("other"), NOW).unwrap();

        drop(first);
        lock(&data, NOW).unwrap();
    }

    #[test]
    fn what_an_earlier_daemon_left_in_the_file_does_not_matter() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join(FILE), "4294967295 and more").unwrap();
        let _owner = lock(tmp.path(), NOW).unwrap();
        let written = std::fs::read_to_string(tmp.path().join(FILE)).unwrap();
        assert_eq!(written, std::process::id().to_string());
    }

    #[test]
    fn a_file_that_cannot_be_opened_is_named() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir(tmp.path().join(FILE)).unwrap();
        let error = lock(tmp.path(), NOW).unwrap_err().to_string();
        assert!(error.contains(FILE), "{error}");
    }

    #[test]
    fn it_waits_for_the_one_before() {
        let tmp = tempfile::tempdir().unwrap();
        let first = lock(tmp.path(), NOW).unwrap();
        let data = tmp.path().to_path_buf();
        let second = std::thread::spawn(move || lock(&data, Duration::from_secs(20)).is_ok());
        std::thread::sleep(Duration::from_millis(100));
        assert!(!second.is_finished());
        drop(first);
        assert!(second.join().unwrap());
    }
}
