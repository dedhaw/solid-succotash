//! Files dropped or pasted into the app, kept so that a program can read them.
//!
//! A terminal and an agent take a file as a path. The app may be running on
//! another machine than the daemon (a phone, a second laptop), where the
//! path the file had means nothing here. So the app sends the bytes, the
//! daemon keeps them under `data_dir/drops/`, and answers with the path on
//! this machine. Each file gets a directory of its own, so it keeps its name.

use std::fs;
use std::io::Write as _;
use std::path::Path;
use std::time::{Duration, SystemTime};

use workspace_protocol::fs::Dropped;

use crate::{Error, Result};

/// Largest file that can be dropped.
pub const MAX_DROP_BYTES: usize = 25 * 1024 * 1024;
/// A dropped file is for the prompt being written. After this long it is removed.
const KEEP_FOR: Duration = Duration::from_secs(7 * 24 * 60 * 60);
/// Longest name kept, in bytes; most file systems allow 255.
const MAX_NAME_BYTES: usize = 120;

/// The name to store a file under: its last path component, without anything
/// that could leave the directory or that a file system refuses.
fn safe_name(name: &str) -> String {
    let last = name.rsplit(['/', '\\']).next().unwrap_or_default();
    let mut clean: String = last
        .chars()
        .map(|c| if c.is_control() || c == ':' { '_' } else { c })
        .collect();
    clean = clean.trim().trim_start_matches('.').to_string();
    while clean.len() > MAX_NAME_BYTES {
        // Cut from the front, so the extension stays.
        let mut chars = clean.chars();
        chars.next();
        clean = chars.as_str().to_string();
    }
    if clean.is_empty() {
        "file".to_string()
    } else {
        clean
    }
}

/// Removes drops older than [`KEEP_FOR`]. Failures are ignored: a directory
/// that could not be removed is tried again with the next drop.
fn prune(dir: &Path, now: SystemTime) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|modified| now.duration_since(modified).ok())
            .is_some_and(|age| age > KEEP_FOR);
        if old {
            let _ = fs::remove_dir_all(entry.path());
        }
    }
}

/// Keeps `bytes` as a file called `name` and returns where it is.
pub(super) fn save(data_dir: &Path, name: &str, bytes: &[u8]) -> Result<Dropped> {
    if bytes.is_empty() {
        return Err(Error::Invalid("the file is empty".into()));
    }
    if bytes.len() > MAX_DROP_BYTES {
        return Err(Error::Invalid(format!(
            "the file is too large: the limit is {} MB",
            MAX_DROP_BYTES / (1024 * 1024)
        )));
    }
    let drops = data_dir.join("drops");
    fs::create_dir_all(&drops)?;
    prune(&drops, SystemTime::now());

    let dir = drops.join(uuid::Uuid::new_v4().simple().to_string());
    fs::create_dir(&dir)?;
    let name = safe_name(name);
    let path = dir.join(&name);
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&path)
        .and_then(|mut file| file.write_all(bytes));
    if let Err(error) = written {
        let _ = fs::remove_dir_all(&dir);
        return Err(error.into());
    }
    Ok(Dropped {
        path: path.to_string_lossy().into_owned(),
        name,
        size: bytes.len() as u64,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keeps_the_bytes_under_the_file_s_own_name() {
        let data = tempfile::tempdir().unwrap();
        let dropped = save(data.path(), "Screen Shot 1.png", b"\x89PNG\0\xff").unwrap();
        assert_eq!(dropped.name, "Screen Shot 1.png");
        assert_eq!(dropped.size, 6);
        let path = Path::new(&dropped.path);
        assert!(path.starts_with(data.path().join("drops")));
        assert!(path.ends_with("Screen Shot 1.png"));
        assert_eq!(fs::read(path).unwrap(), b"\x89PNG\0\xff");
    }

    #[test]
    fn two_files_with_one_name_do_not_overwrite_each_other() {
        let data = tempfile::tempdir().unwrap();
        let first = save(data.path(), "a.png", b"one").unwrap();
        let second = save(data.path(), "a.png", b"two").unwrap();
        assert_ne!(first.path, second.path);
        assert_eq!(fs::read(&first.path).unwrap(), b"one");
        assert_eq!(fs::read(&second.path).unwrap(), b"two");
    }

    #[test]
    fn a_name_cannot_leave_its_directory() {
        assert_eq!(safe_name("../../etc/passwd"), "passwd");
        assert_eq!(safe_name("C:\\Users\\me\\shot.png"), "shot.png");
        assert_eq!(safe_name(".."), "file");
        assert_eq!(safe_name(".bashrc"), "bashrc");
        assert_eq!(safe_name(""), "file");
        assert_eq!(safe_name("a\nb\0c.png"), "a_b_c.png");
        let long = format!("{}.png", "é".repeat(200));
        let kept = safe_name(&long);
        assert!(kept.len() <= MAX_NAME_BYTES);
        assert!(kept.ends_with(".png"));

        let data = tempfile::tempdir().unwrap();
        let dropped = save(data.path(), "../../escape.txt", b"x").unwrap();
        assert!(Path::new(&dropped.path).starts_with(data.path().join("drops")));
    }

    #[test]
    fn refuses_an_empty_file_and_one_over_the_limit() {
        let data = tempfile::tempdir().unwrap();
        assert!(matches!(
            save(data.path(), "a.png", b""),
            Err(Error::Invalid(_))
        ));
        let big = vec![0u8; MAX_DROP_BYTES + 1];
        assert!(matches!(
            save(data.path(), "a.png", &big),
            Err(Error::Invalid(_))
        ));
        assert!(save(data.path(), "a.png", &big[..MAX_DROP_BYTES]).is_ok());
    }

    #[test]
    fn removes_drops_older_than_a_week() {
        let data = tempfile::tempdir().unwrap();
        let old = save(data.path(), "old.png", b"old").unwrap();
        let new = save(data.path(), "new.png", b"new").unwrap();
        let later = SystemTime::now() + KEEP_FOR + Duration::from_secs(60);
        // Only the old one is older than a week at `later`, once the new one
        // is touched to that time.
        let new_dir = Path::new(&new.path).parent().unwrap();
        fs::File::open(new_dir)
            .and_then(|dir| dir.set_modified(later))
            .unwrap();
        prune(&data.path().join("drops"), later);
        assert!(!Path::new(&old.path).exists());
        assert!(Path::new(&new.path).exists());
    }
}
