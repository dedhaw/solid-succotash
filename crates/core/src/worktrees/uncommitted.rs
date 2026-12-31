//! Which worktrees have uncommitted changes: one `git status` each.
//!
//! That is by far the most work in a listing, and every client asks for all
//! worktrees at once. Unbounded, five clients on 130 worktrees meant 650 at
//! the same time, and everything else the machine did waited for them.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::Shared;
use futures_util::FutureExt;
use tokio::sync::{oneshot, Semaphore};

use super::git;

/// How long `git status` gets to say whether a worktree has changes.
pub(super) const LIMIT: Duration = Duration::from_secs(5);
/// A look that takes longer no longer keeps the next one waiting, so a few
/// worktrees where git hangs (a dead network mount) do not hold up the rest.
const TURN: Duration = Duration::from_secs(1);

type Answer = Shared<oneshot::Receiver<bool>>;

pub(super) struct Looks {
    /// The looks that have not begun. Whoever asks meanwhile gets the same
    /// answer. One that has begun may have missed a change made just before
    /// the question, so it is not here any more.
    pub(super) waiting: Mutex<HashMap<PathBuf, Answer>>,
    pub(super) turns: Semaphore,
}

impl Looks {
    pub(super) fn new() -> Arc<Self> {
        let cores = std::thread::available_parallelism().map_or(4, usize::from);
        // Fewer make one listing slower, more only make the rest wait.
        Self::at_once(cores.max(2))
    }

    fn at_once(looks: usize) -> Arc<Self> {
        Arc::new(Self {
            waiting: Mutex::new(HashMap::new()),
            turns: Semaphore::new(looks),
        })
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<PathBuf, Answer>> {
        self.waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Whether the worktree at `path` has changes, never older than the
    /// question.
    pub(super) async fn is_dirty(self: &Arc<Self>, path: &Path) -> bool {
        let answer = {
            let mut waiting = self.lock();
            match waiting.get(path) {
                Some(answer) => answer.clone(),
                None => {
                    let (tell, told) = oneshot::channel();
                    let answer = told.shared();
                    waiting.insert(path.to_path_buf(), answer.clone());
                    // A task of its own: others may wait for it when the one
                    // who asked first no longer does.
                    let looks = self.clone();
                    let path = path.to_path_buf();
                    tokio::spawn(async move {
                        let _ = tell.send(looks.look(&path).await);
                    });
                    answer
                }
            }
        };
        answer.await.unwrap_or(false)
    }

    async fn look(&self, path: &Path) -> bool {
        // Never closed.
        let turn = self.turns.acquire().await;
        self.lock().remove(path);
        let status = is_dirty(path, LIMIT);
        tokio::pin!(status);
        match tokio::time::timeout(TURN, &mut status).await {
            Ok(dirty) => dirty,
            Err(_) => {
                drop(turn);
                status.await
            }
        }
    }
}

/// Uncommitted or untracked changes. A worktree that cannot be inspected
/// counts as clean: the flag is a hint, not a guarantee.
///
/// `limit` is how long git gets: every listing asks this of every worktree,
/// so one where `git status` hangs (a dead network mount, a huge tree) must
/// not hold up the list of every repository.
pub(super) async fn is_dirty(path: &Path, limit: Duration) -> bool {
    match git::output_within(path, ["status", "--porcelain"], limit).await {
        Ok(output) => output.success && !output.stdout.trim().is_empty(),
        Err(error) => {
            tracing::debug!(path = %path.display(), %error, "worktrees: could not tell whether it has changes");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A folder with a repository in it that has a change.
    fn changed() -> tempfile::TempDir {
        let tmp = tempfile::tempdir().unwrap();
        let init = std::process::Command::new("git")
            .args(["init", "-q"])
            .arg(tmp.path())
            .status();
        assert!(init.unwrap().success());
        std::fs::write(tmp.path().join("new.txt"), "new").unwrap();
        tmp
    }

    #[tokio::test]
    async fn who_asks_before_a_look_begins_shares_it_and_who_asks_later_does_not() {
        let tmp = changed();
        let looks = Looks::at_once(1);
        let busy = looks.turns.acquire().await.unwrap();
        let first = looks.is_dirty(tmp.path());
        let second = looks.is_dirty(tmp.path());
        tokio::pin!(first, second);
        assert!(futures_util::poll!(&mut first).is_pending());
        assert!(futures_util::poll!(&mut second).is_pending());
        let handle = looks.lock().get(tmp.path()).unwrap().strong_count();
        // The one in the list, and one for each who asked.
        assert_eq!(handle, Some(3));

        drop(busy);
        assert!(first.await);
        assert!(second.await);
        assert!(looks.lock().is_empty());

        // Asked again after a change, it looks again.
        std::fs::remove_file(tmp.path().join("new.txt")).unwrap();
        assert!(!looks.is_dirty(tmp.path()).await);
    }

    #[tokio::test]
    async fn an_answer_comes_also_when_the_first_who_asked_has_gone() {
        let tmp = changed();
        let looks = Looks::at_once(1);
        let busy = looks.turns.acquire().await.unwrap();
        {
            let gone = looks.is_dirty(tmp.path());
            tokio::pin!(gone);
            assert!(futures_util::poll!(&mut gone).is_pending());
        }
        let stays = looks.is_dirty(tmp.path());
        drop(busy);
        assert!(stays.await);
    }

    #[tokio::test]
    async fn more_worktrees_than_turns_are_all_looked_at() {
        let looks = Looks::at_once(2);
        let folders: Vec<_> = (0..7).map(|_| changed()).collect();
        let all = folders.iter().map(|folder| looks.is_dirty(folder.path()));
        let dirty = futures_util::future::join_all(all).await;
        assert_eq!(dirty, [true; 7]);
        assert_eq!(looks.turns.available_permits(), 2);
    }
}
