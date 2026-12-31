//! Which linked worktrees are the user's workspaces.
//!
//! Git lists every worktree of a repository, whoever made it: the user, the
//! app, an agent's harness (`.claude/worktrees/agent-…`), some other tool.
//! Only the ones the user or the app (or an agent started in the app) made
//! are workspaces; the rest are still listed, flagged `shown: false`.
//!
//! The main worktree is always shown and never stored. The others are kept
//! in `data_dir/worktrees/shown.json`, with what identified the worktree when
//! it was shown: one that is removed and made again at the same path by
//! something else does not inherit the flag.

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
struct Shown {
    /// The worktree's path, as git lists it.
    path: String,
    /// Path of its repository's main worktree.
    repo: String,
    /// What [`super::identity`] said of it when it was shown.
    #[serde(default)]
    id: Option<String>,
}

impl Shown {
    /// Whether this entry is about the worktree now at `path`. With either
    /// identity unknown, the path decides.
    fn is(&self, path: &str, id: Option<&str>) -> bool {
        self.path == path
            && match (self.id.as_deref(), id) {
                (Some(then), Some(now)) => then == now,
                _ => true,
            }
    }
}

pub(super) struct Store {
    file: PathBuf,
    list: Mutex<Vec<Shown>>,
}

impl Store {
    /// A missing file means nothing but main worktrees is shown. So does one
    /// that cannot be read, which is reported in the log.
    pub fn load(file: PathBuf) -> Self {
        let list = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(path = %file.display(), %error, "ignoring an unreadable list of shown worktrees");
                Vec::new()
            }),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(error) => {
                tracing::warn!(path = %file.display(), %error, "cannot read which worktrees are shown");
                Vec::new()
            }
        };
        Self {
            file,
            list: Mutex::new(list),
        }
    }

    pub fn is_shown(&self, path: &str, id: Option<&str>) -> bool {
        self.lock().iter().any(|shown| shown.is(path, id))
    }

    /// Shows the worktree at `path`. Returns whether that changed anything.
    pub fn show(&self, path: &str, repo: &str, id: Option<String>) -> bool {
        let mut list = self.lock();
        if list.iter().any(|shown| shown.is(path, id.as_deref())) {
            return false;
        }
        // An entry for an earlier worktree at this path is replaced.
        list.retain(|shown| shown.path != path);
        list.push(Shown {
            path: path.to_string(),
            repo: repo.to_string(),
            id,
        });
        self.save(&list);
        true
    }

    /// Returns whether the worktree at `path` was shown.
    pub fn hide(&self, path: &str) -> bool {
        let mut list = self.lock();
        let before = list.len();
        list.retain(|shown| shown.path != path);
        let changed = list.len() != before;
        if changed {
            self.save(&list);
        }
        changed
    }

    /// Forgets the worktrees of `repo` that are not among `listed` (path and
    /// identity) any more.
    pub fn keep_only(&self, repo: &str, listed: &[(&str, Option<&str>)]) {
        let mut list = self.lock();
        let before = list.len();
        list.retain(|shown| {
            shown.repo != repo || listed.iter().any(|(path, id)| shown.is(path, *id))
        });
        if list.len() != before {
            self.save(&list);
        }
    }

    /// A repository's main worktree is now reached at another path.
    pub fn moved(&self, from: &str, to: &str) {
        let mut list = self.lock();
        let mut changed = false;
        for shown in list.iter_mut().filter(|shown| shown.repo == from) {
            shown.repo = to.to_string();
            changed = true;
        }
        if changed {
            self.save(&list);
        }
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Shown>> {
        self.list
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn save(&self, list: &[Shown]) {
        if let Err(error) = write(&self.file, list) {
            tracing::warn!(path = %self.file.display(), %error, "could not save which worktrees are shown");
        }
    }
}

fn write(file: &Path, list: &[Shown]) -> std::io::Result<()> {
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = file.with_extension("json.tmp");
    std::fs::write(&temporary, serde_json::to_vec_pretty(list)?)?;
    std::fs::rename(&temporary, file)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_list_that_cannot_be_read_shows_nothing_and_is_replaced_by_the_next_change() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("shown.json");
        std::fs::write(&file, "{ not a list").unwrap();
        let store = Store::load(file.clone());
        assert!(!store.is_shown("/code/a", None));

        assert!(store.show("/code/a", "/code/repo", None));
        assert!(Store::load(file).is_shown("/code/a", None));

        // Something that is no file at all is no reason to fail either.
        assert!(!Store::load(tmp.path().to_path_buf()).is_shown("/code/a", None));
    }

    #[test]
    fn a_choice_that_cannot_be_saved_still_counts_until_the_daemon_stops() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("shown.json");
        let store = Store::load(file.clone());
        // Where the list is written before it is renamed into place.
        let in_the_way = tmp.path().join("shown.json.tmp");
        std::fs::create_dir(&in_the_way).unwrap();

        assert!(store.show("/code/a", "/code/repo", None));
        assert!(store.is_shown("/code/a", None));
        assert!(!file.exists());

        // The next change that can be saved saves this one too.
        std::fs::remove_dir(&in_the_way).unwrap();
        assert!(store.show("/code/b", "/code/repo", None));
        let reloaded = Store::load(file);
        assert!(reloaded.is_shown("/code/a", None) && reloaded.is_shown("/code/b", None));
    }

    #[test]
    fn worktrees_follow_their_repository_to_its_new_path() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("shown.json");
        let store = Store::load(file.clone());
        store.show("/code/a", "/old", None);
        store.show("/code/other", "/elsewhere", None);
        store.moved("/old", "/new");

        // What is no longer listed for the repository at its new path is
        // forgotten, also after a restart; another repository's is not.
        let reloaded = Store::load(file);
        reloaded.keep_only("/old", &[]);
        assert!(reloaded.is_shown("/code/a", None));
        reloaded.keep_only("/new", &[]);
        assert!(!reloaded.is_shown("/code/a", None));
        assert!(reloaded.is_shown("/code/other", None));
    }
}
