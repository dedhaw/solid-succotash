//! Which repositories are open in the Workspace app on a computer, kept in
//! `data_dir/worktrees/open.json`. The app says what it opens and closes. A
//! phone, which opens none itself, lists these.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub(super) struct Store {
    path: PathBuf,
    /// Paths as the repositories are registered, the one opened last first.
    /// `None`: no app has ever said.
    open: Mutex<Option<Vec<String>>>,
}

impl Store {
    pub(super) fn load(path: PathBuf) -> Self {
        let open = match std::fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .inspect_err(
                    |error| tracing::warn!(%error, "could not read which repositories are open"),
                )
                .ok(),
            Err(_) => None,
        };
        Self {
            path,
            open: Mutex::new(open),
        }
    }

    pub(super) fn get(&self) -> Option<Vec<String>> {
        self.lock().clone()
    }

    /// Returns the new list if it differs.
    pub(super) fn change(&self, opened: &[String], closed: &[String]) -> Option<Vec<String>> {
        let mut open = self.lock();
        let before = open.clone().unwrap_or_default();
        let mut next: Vec<String> = Vec::with_capacity(before.len() + opened.len());
        // Said again, one that is open stays where it is.
        for path in opened.iter().filter(|path| !before.contains(path)) {
            if !next.contains(path) {
                next.push(path.clone());
            }
        }
        next.extend(before);
        next.retain(|path| !closed.contains(path));
        if open.as_ref() == Some(&next) {
            return None;
        }
        // Not on disk, it is still right until the daemon ends.
        if let Err(error) = save(&self.path, &next) {
            tracing::warn!(%error, "could not save which repositories are open");
        }
        *open = Some(next.clone());
        Some(next)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Option<Vec<String>>> {
        self.open
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn save(path: &Path, open: &[String]) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = path.with_extension("json.tmp");
    std::fs::write(&temporary, serde_json::to_vec_pretty(open)?)?;
    std::fs::rename(&temporary, path)
}
