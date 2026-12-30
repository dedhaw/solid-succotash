//! Files under `data_dir/notify/`.

use std::collections::VecDeque;
use std::io;
use std::path::{Path, PathBuf};

use serde::{de::DeserializeOwned, Serialize};
use workspace_protocol::notify::{Notification, Settings};

pub(super) struct Store {
    dir: PathBuf,
}

impl Store {
    pub(super) fn new(dir: PathBuf) -> Self {
        Self { dir }
    }

    /// Saved settings, or the defaults if there are none or they are unreadable.
    pub(super) fn load_settings(&self) -> Settings {
        self.load("settings.json").unwrap_or_default()
    }

    pub(super) fn save_settings(&self, settings: &Settings) -> io::Result<()> {
        self.save("settings.json", settings)
    }

    /// Saved history, oldest first; empty if there is none or it is unreadable.
    pub(super) fn load_history(&self) -> Vec<Notification> {
        self.load("history.json").unwrap_or_default()
    }

    pub(super) fn save_history(&self, history: &VecDeque<Notification>) -> io::Result<()> {
        self.save("history.json", history)
    }

    fn load<T: DeserializeOwned>(&self, name: &str) -> Option<T> {
        let path = self.dir.join(name);
        let bytes = match std::fs::read(&path) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return None,
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "notify: could not read");
                return None;
            }
        };
        match serde_json::from_slice(&bytes) {
            Ok(value) => Some(value),
            Err(error) => {
                tracing::warn!(path = %path.display(), %error, "notify: ignoring unreadable file");
                None
            }
        }
    }

    /// Writes to a temporary file and renames it, so a crash mid-write never
    /// leaves a half-written file behind.
    fn save<T: Serialize>(&self, name: &str, value: &T) -> io::Result<()> {
        std::fs::create_dir_all(&self.dir)?;
        let path = self.dir.join(name);
        let tmp = tmp_path(&path);
        std::fs::write(&tmp, serde_json::to_vec_pretty(value)?)?;
        std::fs::rename(&tmp, &path)
    }
}

fn tmp_path(path: &Path) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(".tmp");
    path.with_file_name(name)
}
