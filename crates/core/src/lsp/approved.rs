//! The repositories in which the user said language servers may run.
//!
//! Kept in `data_dir/lsp/approved.json`, by repository id, with what tells
//! that repository from another put at the same path later
//! ([`main_identity`]). A repository taken off the list and added again has a
//! new id, so it is asked about again.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard};

use workspace_protocol::worktrees::Repo;

use crate::worktrees::main_identity;
use crate::{Error, Result};

pub(super) struct Store {
    file: PathBuf,
    /// Repository id to its identity when the user said yes.
    approved: Mutex<HashMap<String, String>>,
}

impl Store {
    /// A file that is missing or cannot be read means nothing is approved;
    /// the latter is reported in the log.
    pub fn load(file: PathBuf) -> Self {
        let approved = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(std::io::Error::from),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(error) => Err(error),
        };
        let approved = approved.unwrap_or_else(|error| {
            tracing::warn!(path = %file.display(), %error, "lsp: ignoring unreadable approvals");
            HashMap::new()
        });
        Self {
            file,
            approved: Mutex::new(approved),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, String>> {
        self.approved
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn is_approved(&self, repo: &Repo) -> bool {
        let kept = self.lock().get(&repo.id).cloned();
        kept.is_some() && kept == main_identity(&repo.path)
    }

    /// Records the answer for `repo`, and drops what was kept for
    /// repositories that are no longer in `known`.
    pub fn set(&self, repo: &Repo, approved: bool, known: &[String]) -> Result<()> {
        let mut kept = self.lock();
        let before = kept.clone();
        kept.retain(|id, _| known.contains(id));
        match approved {
            true => {
                let identity = main_identity(&repo.path).ok_or_else(|| {
                    Error::other(format!(
                        "{} could not be told from another repository",
                        repo.path
                    ))
                })?;
                kept.insert(repo.id.clone(), identity);
            }
            false => {
                kept.remove(&repo.id);
            }
        }
        let saved = (|| -> std::io::Result<()> {
            if let Some(folder) = self.file.parent() {
                std::fs::create_dir_all(folder)?;
            }
            let temporary = self.file.with_extension("json.tmp");
            std::fs::write(&temporary, serde_json::to_vec_pretty(&*kept)?)?;
            std::fs::rename(&temporary, &self.file)
        })();
        if let Err(error) = saved {
            *kept = before;
            return Err(error.into());
        }
        Ok(())
    }
}
