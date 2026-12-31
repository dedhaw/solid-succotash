//! Making a new worktree ready to work in: ignored files (`.env`,
//! `node_modules`) are copied into it from the main worktree.
//!
//! Which files is said in two places, taken together: `.worktreeinclude` in
//! the main worktree, for everyone who works on the repository, and patterns
//! the daemon keeps in `data_dir/worktrees/setup.json`, for this user alone.
//!
//! It is done once for each worktree made through the app
//! ([`Service::create`]) or by an agent of the app
//! ([`Service::show_joining`]), and never for any other.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use workspace_protocol::worktrees::{ChangeRepoSetup, CopyMatch, Repo, RepoSetup, WorktreeCopied};

use super::copy::{self, Item, Patterns, Report};
use super::{identity, message, Inner, Service};
use crate::{Error, Result};

/// Names the ignored files to copy, in gitignore syntax. Claude Code and
/// Conductor read the same file.
const INCLUDE: &str = ".worktreeinclude";
/// More than anybody writes by hand.
const MAX_TEXT_BYTES: usize = 64 * 1024;
/// How many matches [`Service::repo_setup`] names.
const MAX_MATCHES: usize = 50;
/// How long making a worktree waits for its files. Folders are cloned or
/// small as a rule; where they are not, copying goes on by itself.
const COPY_WAIT: Duration = Duration::from_secs(10);

/// What the user set for one repository.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
struct Settings {
    #[serde(default)]
    copy: String,
}

pub(super) struct Store {
    file: PathBuf,
    /// By repository id.
    settings: Mutex<HashMap<String, Settings>>,
    /// The worktrees done or being done since the daemon started, by path
    /// and identity, so that none is done twice.
    begun: Mutex<HashSet<(String, Option<String>)>>,
}

impl Store {
    /// A file that is missing or cannot be read means no settings; the
    /// latter is reported in the log.
    pub fn load(file: PathBuf) -> Self {
        let settings = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).map_err(std::io::Error::from),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(HashMap::new()),
            Err(error) => Err(error),
        };
        let settings = settings.unwrap_or_else(|error| {
            tracing::warn!(path = %file.display(), %error, "worktrees: ignoring unreadable setup settings");
            HashMap::new()
        });
        Self {
            file,
            settings: Mutex::new(settings),
            begun: Mutex::new(HashSet::new()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, HashMap<String, Settings>> {
        self.settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn get(&self, repo: &str) -> Settings {
        self.lock().get(repo).cloned().unwrap_or_default()
    }

    fn change(&self, repo: &str, change: ChangeRepoSetup) -> Result<()> {
        let mut settings = self.lock();
        let mut next = settings.clone();
        let entry = next.entry(repo.to_string()).or_default();
        if let Some(copy) = change.copy {
            entry.copy = copy;
        }
        if *entry == Settings::default() {
            next.remove(repo);
        }
        self.save(&next)?;
        *settings = next;
        Ok(())
    }

    /// Its settings go with a repository, so that another one registered at
    /// the same path later does not get them.
    pub fn forget_repo(&self, repo: &str) {
        let mut settings = self.lock();
        if settings.remove(repo).is_some() {
            if let Err(error) = self.save(&settings) {
                tracing::warn!(%error, "worktrees: could not save the setup settings");
            }
        }
    }

    fn save(&self, settings: &HashMap<String, Settings>) -> Result<()> {
        if let Some(dir) = self.file.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let temporary = self.file.with_extension("json.tmp");
        let text = serde_json::to_vec_pretty(settings).map_err(Error::other)?;
        std::fs::write(&temporary, text)?;
        Ok(std::fs::rename(&temporary, &self.file)?)
    }

    /// Whether the worktree is still to be done. True once.
    fn begin(&self, path: &str) -> bool {
        let mut begun = self
            .begun
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        begun.insert((path.to_string(), identity(path)))
    }
}

impl Service {
    /// What new worktrees of a repository get, and what is wrong with it.
    pub async fn repo_setup(&self, id: &str) -> Result<RepoSetup> {
        let repo = self.repo(id)?;
        let root = Path::new(&repo.path);
        let copy = self.inner.setup.get(id).copy;
        let mut problems = Vec::new();
        let include = include_text(root).unwrap_or_else(|problem| {
            problems.push(problem);
            None
        });
        let patterns = Patterns::new(&[include.as_deref().unwrap_or_default(), &copy]);
        problems.extend(
            patterns
                .bad
                .iter()
                .map(|line| format!("“{line}” is not a pattern")),
        );
        let items = copy::select(root, patterns).await.unwrap_or_else(|error| {
            problems.push(message(error));
            Vec::new()
        });
        Ok(RepoSetup {
            copy,
            include,
            matches_total: items.len(),
            matches: items
                .into_iter()
                .take(MAX_MATCHES)
                .map(|item| CopyMatch {
                    path: item.path.to_string_lossy().into_owned(),
                    dir: item.dir,
                })
                .collect(),
            problems,
        })
    }

    pub async fn change_setup(&self, id: &str, change: ChangeRepoSetup) -> Result<RepoSetup> {
        self.repo(id)?;
        if change
            .copy
            .as_ref()
            .is_some_and(|text| text.len() > MAX_TEXT_BYTES)
        {
            return Err(Error::Invalid("that is too long".into()));
        }
        self.inner.setup.change(id, change)?;
        self.repo_setup(id).await
    }
}

impl Inner {
    /// Makes a new worktree ready to work in, once. Goes on by itself, also
    /// when the returned handle is dropped.
    pub(super) fn prepare(
        self: &Arc<Self>,
        repo: &Repo,
        path: &str,
    ) -> Option<tokio::task::JoinHandle<()>> {
        if !self.setup.begin(path) {
            return None;
        }
        let (inner, repo, path) = (self.clone(), repo.clone(), path.to_string());
        Some(tokio::spawn(
            async move { inner.copy_into(&repo, &path).await },
        ))
    }

    /// [`Inner::prepare`], waiting a while for it to be done.
    pub(super) async fn prepare_soon(self: &Arc<Self>, repo: &Repo, path: &str) {
        if let Some(work) = self.prepare(repo, path) {
            let _ = tokio::time::timeout(COPY_WAIT, work).await;
        }
    }

    async fn copy_into(&self, repo: &Repo, path: &str) {
        let copied = self.copy_files(repo, path).await;
        let (report, error) = match copied {
            Ok(None) => return,
            Ok(Some(report)) => (report, None),
            Err(error) => (Report::default(), Some(message(error))),
        };
        // Counts only: a name can say something too.
        tracing::info!(
            worktree = %path,
            copied = report.copied,
            skipped = report.skipped_total,
            failed = error.is_some(),
            "worktrees: copied ignored files into a new worktree"
        );
        self.ctx.events.publish(
            "worktrees",
            "copied",
            WorktreeCopied {
                repo: repo.path.clone(),
                repo_id: repo.id.clone(),
                path: path.to_string(),
                copied: report.copied,
                skipped: report.skipped,
                skipped_total: report.skipped_total,
                error,
            },
        );
    }

    /// `None` when there is nothing to copy.
    async fn copy_files(&self, repo: &Repo, path: &str) -> Result<Option<Report>> {
        let root = PathBuf::from(&repo.path);
        let include = include_text(&root).map_err(Error::Other)?;
        let settings = self.setup.get(&repo.id);
        let patterns = Patterns::new(&[include.as_deref().unwrap_or_default(), &settings.copy]);
        let items: Vec<Item> = copy::select(&root, patterns).await?;
        if items.is_empty() {
            return Ok(None);
        }
        let to = PathBuf::from(path);
        // Copies nothing if git cannot say.
        let (items, left_out) = copy::ignored_there(&root, &to, items).await?;
        tokio::task::spawn_blocking(move || {
            let mut report = copy::copy(&root, &to, &items);
            left_out.into_iter().for_each(|path| report.skip(path));
            Some(report)
        })
        .await
        .map_err(Error::other)
    }
}

/// The text of the repository's `.worktreeinclude`, or why it is not used.
/// A link is not followed: it could name any file, whose text would then be
/// shown.
fn include_text(root: &Path) -> std::result::Result<Option<String>, String> {
    let file = root.join(INCLUDE);
    let found = match file.symlink_metadata() {
        Ok(found) => found,
        Err(_) => return Ok(None),
    };
    if !found.is_file() {
        return Err(format!("{INCLUDE} is not a plain file, so it is not used"));
    }
    if found.len() > MAX_TEXT_BYTES as u64 {
        return Err(format!("{INCLUDE} is too long, so it is not used"));
    }
    match std::fs::read(&file) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) => Err(format!("{INCLUDE} cannot be read: {error}")),
    }
}
