//! Asking git about many folders, for many askers at once.
//!
//! A window asks for the list of worktrees after nearly every change, and
//! that asks git about every repository. Questions about the same folder that
//! wait together get one answer, and only so many are looked at in the same
//! moment.

use std::collections::HashMap;
use std::future::Future;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use futures_util::future::Shared;
use futures_util::FutureExt;
use tokio::sync::{oneshot, Semaphore};

/// A look that takes longer no longer keeps the next one waiting, so a few
/// folders where git hangs (a dead network mount) do not hold up the rest.
const TURN: Duration = Duration::from_secs(1);

type Answer<T> = Shared<oneshot::Receiver<T>>;

/// One kind of question; `T` is the answer.
pub(super) struct Looks<T> {
    /// The looks that have not begun. Whoever asks meanwhile gets the same
    /// answer. One that has begun may have missed a change made just before
    /// the question, so it is not here any more.
    pub(super) waiting: Mutex<HashMap<PathBuf, Answer<T>>>,
    pub(super) turns: Semaphore,
}

impl<T: Clone + Send + Sync + 'static> Looks<T> {
    pub(super) fn new() -> Arc<Self> {
        let cores = std::thread::available_parallelism().map_or(4, usize::from);
        // Fewer make one listing slower, more only make the rest wait.
        Self::at_once(cores.max(2))
    }

    pub(super) fn at_once(looks: usize) -> Arc<Self> {
        Arc::new(Self {
            waiting: Mutex::new(HashMap::new()),
            turns: Semaphore::new(looks),
        })
    }

    pub(super) fn lock(&self) -> MutexGuard<'_, HashMap<PathBuf, Answer<T>>> {
        self.waiting
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// What `look` finds at `path`, never older than the question. Askers of
    /// the same path share it, so they must all pass the same `look`. `None`
    /// only if it panicked.
    pub(super) async fn ask<F>(
        self: &Arc<Self>,
        path: &Path,
        look: impl FnOnce(PathBuf) -> F + Send + 'static,
    ) -> Option<T>
    where
        F: Future<Output = T> + Send + 'static,
    {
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
                        let _ = tell.send(looks.take_turn(path, look).await);
                    });
                    answer
                }
            }
        };
        answer.await.ok()
    }

    async fn take_turn<F: Future<Output = T>>(
        &self,
        path: PathBuf,
        look: impl FnOnce(PathBuf) -> F,
    ) -> T {
        // Never closed.
        let turn = self.turns.acquire().await;
        self.lock().remove(&path);
        let look = look(path);
        tokio::pin!(look);
        match tokio::time::timeout(TURN, &mut look).await {
            Ok(answer) => answer,
            Err(_) => {
                drop(turn);
                look.await
            }
        }
    }
}
