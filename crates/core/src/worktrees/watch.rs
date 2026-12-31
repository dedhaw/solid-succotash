//! Notices worktrees that were added or removed without going through the
//! service: an agent or a person running `git worktree add`, say.
//!
//! One task watches the git folder of every registered repository. Git keeps
//! a folder per linked worktree in `<git folder>/worktrees/`, so a change
//! there means a worktree came or went. Each worktree's `HEAD` says which
//! branch it is on, and the folder's `gitdir` and `locked` where it is and
//! whether it is locked. The task then asks the service to
//! look, and the service publishes what differs. Every so often it looks at
//! every repository anyway, in case a change was missed or a folder could
//! not be watched.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::Duration;

use futures_util::future::join_all;
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use tokio::sync::mpsc;
use tokio::time::Instant;
use workspace_protocol::worktrees::Repo;

use super::{git, Inner};
use crate::blocking::blocking;

pub(super) struct Options {
    /// How long the git folder must be quiet before looking, so a worktree
    /// git is still writing is not read half-made.
    pub quiet: Duration,
    /// How often to look at every repository regardless.
    pub poll: Duration,
    /// Whether to watch folders at all. Off, only the regular look remains.
    pub watch: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            quiet: Duration::from_millis(75),
            poll: Duration::from_secs(10),
            watch: true,
        }
    }
}

/// Whether `<git folder>/worktrees` gets a watch of its own, next to the one
/// on the git folder.
///
/// On macOS it does not: adding a watch there restarts the whole stream, and
/// changes made during the restart were lost. One watch on everything under
/// the git folder costs nothing extra, since macOS reports whole trees
/// anyway. Elsewhere a watch per folder is cheap and a deep one is not (the
/// git folder has hundreds of folders of objects).
const WATCH_WORKTREES_FOLDER: bool = !cfg!(target_os = "macos");

/// A change is looked at after at most this many quiet periods, however busy
/// the folder stays.
const MAX_QUIET_PERIODS: u32 = 10;

/// Starts the task. It holds only a weak reference to the service's state
/// and ends when the service is dropped.
pub(super) fn start(inner: &Arc<Inner>, options: Options) {
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => {
            runtime.spawn(run(Arc::downgrade(inner), inner.wake.clone(), options));
        }
        Err(_) => {
            tracing::warn!("worktrees: no Tokio runtime, worktrees made elsewhere go unnoticed")
        }
    }
}

/// Paths that changed, or `None` when the watcher lost track and everything
/// should be looked at.
type Changed = Option<Vec<PathBuf>>;

/// The folders watched for one repository.
struct Watched {
    /// The repository's git folder. Watched to see `worktrees` come and go.
    common: PathBuf,
    /// `<git folder>/worktrees`: it exists only while there are linked
    /// worktrees. Watched to see worktrees come and go.
    worktrees: PathBuf,
    watching_worktrees: bool,
    /// The folders in `worktrees` that have a watch of their own, where
    /// folders are watched one by one.
    watching_entries: HashSet<PathBuf>,
}

struct Task {
    options: Options,
    changes: mpsc::UnboundedSender<Changed>,
    /// Made when the first repository is watched.
    watcher: Option<RecommendedWatcher>,
    /// By repository id.
    watched: HashMap<String, Watched>,
    /// Repositories to look at once their git folder is quiet.
    dirty: HashSet<String>,
    /// When to look at them, and when the wait began.
    due: Option<(Instant, Instant)>,
}

enum Woke {
    Changed(Changed),
    Due,
    Poll,
    Repos,
}

async fn run(inner: Weak<Inner>, wake: Arc<tokio::sync::Notify>, options: Options) {
    let (changes, mut changed) = mpsc::unbounded_channel();
    let mut poll = tokio::time::interval_at(Instant::now() + options.poll, options.poll);
    poll.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
    let mut task = Task {
        options,
        changes,
        watcher: None,
        watched: HashMap::new(),
        dirty: HashSet::new(),
        due: None,
    };

    // The first look, at the repositories loaded from disk. Taken here and
    // not at a first tick of `poll`: that one comes when the timer gets to
    // it, and could then look at a repository that was added meanwhile.
    if let Some(inner) = inner.upgrade() {
        task.follow(&inner).await;
        task.look(&inner, |_| true).await;
    }

    loop {
        let due = task.due.map(|(at, _)| at);
        let woke = tokio::select! {
            Some(paths) = changed.recv() => Woke::Changed(paths),
            _ = tokio::time::sleep_until(due.unwrap_or_else(Instant::now)), if due.is_some() => Woke::Due,
            _ = poll.tick() => Woke::Poll,
            _ = wake.notified() => Woke::Repos,
        };
        let Some(inner) = inner.upgrade() else { break };
        match woke {
            Woke::Changed(paths) => task.note(paths.as_deref()),
            Woke::Due => {
                let ids: Vec<String> = task.dirty.drain().collect();
                task.due = None;
                task.look(&inner, |repo| ids.contains(&repo.id)).await;
            }
            Woke::Poll => {
                task.follow(&inner).await;
                task.look(&inner, |_| true).await;
            }
            Woke::Repos => task.follow(&inner).await,
        }
    }
}

impl Task {
    /// Marks the repositories a change belongs to, and waits for quiet.
    fn note(&mut self, paths: Option<&[PathBuf]>) {
        let mut any = false;
        for (id, watched) in &mut self.watched {
            let hit = match paths {
                None => true,
                Some(paths) => paths.iter().any(|path| watched.concerns(path)),
            };
            if !hit {
                continue;
            }
            // The folder itself came or went: its watch has to be renewed.
            // Done now, not after the wait, so nothing made in it is missed.
            if paths.is_none_or(|paths| paths.contains(&watched.worktrees)) {
                watched.stop_watching_worktrees(self.watcher.as_mut());
                watched.watch_worktrees(self.watcher.as_mut());
            }
            self.dirty.insert(id.clone());
            any = true;
        }
        if any {
            self.wait();
        }
    }

    /// Puts off the look until the folder has been quiet, but not forever.
    fn wait(&mut self) {
        let now = Instant::now();
        let since = self.due.map_or(now, |(_, since)| since);
        let latest = since + self.options.quiet * MAX_QUIET_PERIODS;
        self.due = Some(((now + self.options.quiet).min(latest), since));
    }

    /// Looks at the registered repositories `wanted` picks.
    async fn look(&mut self, inner: &Inner, wanted: impl Fn(&Repo) -> bool) {
        let repos: Vec<Repo> = inner.repos().into_iter().filter(wanted).collect();
        // Watch before listing: what is made after the listing is then seen.
        for repo in &repos {
            if let Some(watched) = self.watched.get_mut(&repo.id) {
                watched.watch_worktrees(self.watcher.as_mut());
            }
        }
        let settling = join_all(repos.iter().map(|repo| async move {
            let seen = inner.seen(&repo.id);
            let mut seen = seen.lock().await;
            match inner.look(repo, &mut seen, None).await {
                Ok(look) => look.settling,
                Err(error) => {
                    tracing::debug!(repo = %repo.path, %error, "worktrees: could not list");
                    false
                }
            }
        }))
        .await;

        let mut again = false;
        for (repo, settling) in repos.iter().zip(settling) {
            // Git is still creating a worktree: come back for it.
            if settling {
                self.dirty.insert(repo.id.clone());
                again = true;
            }
        }
        if again {
            self.due = None;
            self.wait();
        }
    }

    /// Watches repositories that were added and lets go of removed ones.
    async fn follow(&mut self, inner: &Inner) {
        inner.forget_removed();
        let repos = inner.repos();
        let watcher = &mut self.watcher;
        self.watched.retain(|id, watched| {
            let keep = repos.iter().any(|repo| repo.id == *id);
            if !keep {
                watched.stop_watching_worktrees(watcher.as_mut());
                if let Some(watcher) = watcher.as_mut() {
                    // On macOS any change to what is watched stops the thread
                    // that watches and starts another, with the system's file
                    // event service in between.
                    let _ = blocking("stop watching a repository", || {
                        watcher.unwatch(&watched.common)
                    });
                }
            }
            keep
        });
        self.dirty
            .retain(|id| repos.iter().any(|repo| repo.id == *id));

        if !self.options.watch {
            return;
        }
        let mut added = false;
        for repo in &repos {
            if self.watched.contains_key(&repo.id) {
                continue;
            }
            // A repository that cannot be watched now (its folder is gone,
            // say) is tried again at the next regular look.
            let Some(common) = common_dir(repo).await else {
                continue;
            };
            let Some(watcher) = self.watcher() else {
                break;
            };
            let mode = if WATCH_WORKTREES_FOLDER {
                RecursiveMode::NonRecursive
            } else {
                RecursiveMode::Recursive
            };
            if let Err(error) = blocking("watch a repository", || watcher.watch(&common, mode)) {
                tracing::debug!(repo = %repo.path, %error, "worktrees: could not watch");
                continue;
            }
            let mut watched = Watched {
                worktrees: common.join("worktrees"),
                common,
                watching_worktrees: false,
                watching_entries: HashSet::new(),
            };
            watched.watch_worktrees(Some(watcher));
            self.watched.insert(repo.id.clone(), watched);
            added = true;
        }
        // A worktree may have been made before the watch was in place. The
        // other repositories are looked at too: on macOS a new watch
        // restarts the stream, and what changed meanwhile can be lost.
        if added {
            self.dirty.extend(self.watched.keys().cloned());
            self.wait();
        }
    }

    fn watcher(&mut self) -> Option<&mut RecommendedWatcher> {
        if self.watcher.is_none() {
            let changes = self.changes.clone();
            let made = notify::recommended_watcher(move |event: notify::Result<notify::Event>| {
                let changed = match event {
                    // Reading a folder is not a change. Without this, looking
                    // at a repository would itself ask for another look.
                    Ok(event) if matches!(event.kind, EventKind::Access(_)) => return,
                    Ok(event) if event.need_rescan() => None,
                    Ok(event) => Some(event.paths),
                    Err(_) => None,
                };
                let _ = changes.send(changed);
            });
            match made {
                Ok(watcher) => self.watcher = Some(watcher),
                Err(error) => {
                    tracing::debug!(%error, "worktrees: cannot watch folders, looking regularly instead")
                }
            }
        }
        self.watcher.as_mut()
    }
}

/// The files in a worktree's folder that say something a listing shows:
/// its branch, where it is, whether it is locked.
const WORKTREE_FILES: [&str; 3] = ["HEAD", "gitdir", "locked"];

impl Watched {
    /// Whether a changed path means the list of worktrees may differ: the
    /// `worktrees` folder itself, an entry directly in it, one of
    /// [`WORKTREE_FILES`] in an entry, or the main worktree's `HEAD`. Other
    /// paths change all the time (each worktree's index lives there).
    fn concerns(&self, path: &Path) -> bool {
        if path == self.common.join("HEAD") {
            return true;
        }
        let Ok(rest) = path.strip_prefix(&self.worktrees) else {
            return false;
        };
        let mut parts = rest.components();
        match (parts.next(), parts.next(), parts.next()) {
            (_, None, _) => true,
            (Some(_), Some(file), None) => WORKTREE_FILES
                .iter()
                .any(|name| file.as_os_str() == std::ffi::OsStr::new(name)),
            _ => false,
        }
    }

    fn watch_worktrees(&mut self, watcher: Option<&mut RecommendedWatcher>) {
        let Some(watcher) = watcher else { return };
        if !WATCH_WORKTREES_FOLDER {
            return;
        }
        if !self.worktrees.is_dir() {
            self.stop_watching_worktrees(Some(watcher));
            return;
        }
        if !self.watching_worktrees {
            self.watching_worktrees = watcher
                .watch(&self.worktrees, RecursiveMode::NonRecursive)
                .is_ok();
        }
        // Each worktree's folder too, for the files in it.
        let entries: HashSet<PathBuf> = std::fs::read_dir(&self.worktrees)
            .map(|entries| {
                entries
                    .flatten()
                    .map(|entry| entry.path())
                    .filter(|path| path.is_dir())
                    .collect()
            })
            .unwrap_or_default();
        for gone in self.watching_entries.difference(&entries) {
            // Fails when the folder is already gone, which is fine.
            let _ = watcher.unwatch(gone);
        }
        self.watching_entries.retain(|path| entries.contains(path));
        for entry in entries {
            if !self.watching_entries.contains(&entry)
                && watcher.watch(&entry, RecursiveMode::NonRecursive).is_ok()
            {
                self.watching_entries.insert(entry);
            }
        }
    }

    fn stop_watching_worktrees(&mut self, watcher: Option<&mut RecommendedWatcher>) {
        if let Some(watcher) = watcher {
            // These fail when the folder is already gone, which is fine.
            for entry in self.watching_entries.drain() {
                let _ = watcher.unwatch(&entry);
            }
            if self.watching_worktrees {
                let _ = watcher.unwatch(&self.worktrees);
            }
        }
        self.watching_entries.clear();
        self.watching_worktrees = false;
    }
}

/// The repository's git folder (`.git`, or the repository itself when bare),
/// with symlinks resolved so it matches the paths the watcher reports.
async fn common_dir(repo: &Repo) -> Option<PathBuf> {
    let root = Path::new(&repo.path);
    let text = git::run(root, ["rev-parse", "--git-common-dir"])
        .await
        .ok()?;
    root.join(text.trim_end_matches(['\n', '\r']))
        .canonicalize()
        .ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_worktrees_folder_and_its_entries_concern_a_repository() {
        let watched = Watched {
            common: "/repo/.git".into(),
            worktrees: "/repo/.git/worktrees".into(),
            watching_worktrees: false,
            watching_entries: HashSet::new(),
        };
        assert!(watched.concerns(Path::new("/repo/.git/HEAD")));
        assert!(watched.concerns(Path::new("/repo/.git/worktrees/feature/HEAD")));
        assert!(watched.concerns(Path::new("/repo/.git/worktrees/feature/gitdir")));
        assert!(watched.concerns(Path::new("/repo/.git/worktrees/feature/locked")));
        assert!(!watched.concerns(Path::new("/repo/.git/HEAD.lock")));
        assert!(!watched.concerns(Path::new("/repo/.git/logs/HEAD")));
        assert!(!watched.concerns(Path::new("/repo/.git/worktrees/feature/logs/HEAD")));
        assert!(watched.concerns(Path::new("/repo/.git/worktrees")));
        assert!(watched.concerns(Path::new("/repo/.git/worktrees/feature")));
        assert!(!watched.concerns(Path::new("/repo/.git/worktrees/feature/index")));
        assert!(!watched.concerns(Path::new("/repo/.git/index.lock")));
        assert!(!watched.concerns(Path::new("/repo/.git")));
        assert!(!watched.concerns(Path::new("/other/.git/worktrees/feature")));
    }

    fn watched(common: &str) -> Watched {
        Watched {
            common: common.into(),
            worktrees: Path::new(common).join("worktrees"),
            watching_worktrees: false,
            watching_entries: HashSet::new(),
        }
    }

    fn task(repos: &[&str]) -> Task {
        Task {
            options: Options::default(),
            changes: mpsc::unbounded_channel().0,
            watcher: None,
            watched: repos
                .iter()
                .map(|repo| (repo.to_string(), watched(&format!("/{repo}/.git"))))
                .collect(),
            dirty: HashSet::new(),
            due: None,
        }
    }

    #[test]
    fn a_change_asks_for_a_look_at_its_own_repository_only() {
        let mut task = task(&["one", "two"]);
        task.note(Some(&["/one/.git/index.lock".into()]));
        assert!(task.dirty.is_empty() && task.due.is_none());

        task.note(Some(&["/one/.git/worktrees/feature".into()]));
        assert_eq!(task.dirty, HashSet::from(["one".to_string()]));
        assert!(task.due.is_some());
    }

    #[test]
    fn every_repository_is_looked_at_when_the_watcher_lost_track() {
        let mut task = task(&["one", "two"]);
        task.note(None);
        assert_eq!(
            task.dirty,
            HashSet::from(["one".to_string(), "two".to_string()])
        );
        assert!(task.due.is_some());
    }

    #[test]
    fn a_folder_that_never_gets_quiet_is_looked_at_all_the_same() {
        let mut task = task(&["one"]);
        let quiet = task.options.quiet;
        task.wait();
        let (_, since) = task.due.unwrap();

        // Changes kept coming: the wait began almost the longest time ago.
        let since = since - quiet * MAX_QUIET_PERIODS + quiet / 2;
        task.due = Some((Instant::now(), since));
        task.wait();
        assert_eq!(
            task.due,
            Some((since + quiet * MAX_QUIET_PERIODS, since)),
            "not put off by another whole quiet period"
        );
    }
}
