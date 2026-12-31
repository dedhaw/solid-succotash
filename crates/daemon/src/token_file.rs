//! The token of a daemon that was started without one.
//!
//! There is no "no authentication": a web page the user visits can send
//! requests to loopback, and whoever reaches `/api` can run commands.

use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Read, Write};
use std::path::{Path, PathBuf};

const FILE: &str = "daemon-token";

pub fn path(data_dir: &Path) -> PathBuf {
    data_dir.join(FILE)
}

/// The token saved in `data_dir`, made on the first call. It stays the same
/// across restarts, so clients that were given it keep working. Only the user
/// who runs the daemon can read the file.
pub fn load_or_create(data_dir: &Path) -> std::io::Result<String> {
    let path = path(data_dir);
    match OpenOptions::new().read(true).open(&path) {
        Ok(mut file) => {
            only_for_the_user(&file)?;
            let mut saved = String::new();
            file.read_to_string(&mut saved)?;
            let saved = saved.trim();
            if !saved.is_empty() {
                return Ok(saved.to_string());
            }
            // Cut short while it was written. An empty token would be none.
            fs::remove_file(&path)?;
        }
        Err(error) if error.kind() == ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }

    fs::create_dir_all(data_dir)?;
    let token = uuid::Uuid::new_v4().simple().to_string();
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(&path)?;
    writeln!(file, "{token}")?;
    Ok(token)
}

#[cfg(unix)]
fn only_for_the_user(file: &fs::File) -> std::io::Result<()> {
    use std::os::unix::fs::PermissionsExt;
    if file.metadata()?.permissions().mode() & 0o077 != 0 {
        file.set_permissions(fs::Permissions::from_mode(0o600))?;
    }
    Ok(())
}

#[cfg(not(unix))]
fn only_for_the_user(_: &fs::File) -> std::io::Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn is_made_once_and_kept() {
        let tmp = tempfile::tempdir().unwrap();
        let data = tmp.path().join("not/there/yet");
        let token = load_or_create(&data).unwrap();
        assert_eq!(token.len(), 32);
        assert_eq!(load_or_create(&data).unwrap(), token);
        let other = load_or_create(&tmp.path().join("other")).unwrap();
        assert_ne!(other, token);
    }

    #[test]
    fn an_empty_file_is_replaced_not_taken_for_no_token() {
        let tmp = tempfile::tempdir().unwrap();
        fs::write(path(tmp.path()), " \n").unwrap();
        let token = load_or_create(tmp.path()).unwrap();
        assert_eq!(token.len(), 32);
        assert_eq!(load_or_create(tmp.path()).unwrap(), token);
    }

    #[test]
    fn a_file_that_cannot_be_read_is_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        fs::create_dir(path(tmp.path())).unwrap();
        assert!(load_or_create(tmp.path()).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn only_the_user_can_read_it_even_if_others_could_before() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let mode = || fs::metadata(path(tmp.path())).unwrap().permissions().mode() & 0o777;
        load_or_create(tmp.path()).unwrap();
        assert_eq!(mode(), 0o600);
        fs::set_permissions(path(tmp.path()), fs::Permissions::from_mode(0o644)).unwrap();
        load_or_create(tmp.path()).unwrap();
        assert_eq!(mode(), 0o600);
    }
}
