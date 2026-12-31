//! Making a new worktree ready to work in: ignored files (`.env`,
//! `node_modules`) are copied into it from the main worktree.
//!
//! Which files is said in two places, taken together: `.worktreeinclude` in
//! the main worktree, for everyone who works on the repository, and patterns
//! the daemon keeps in `data_dir/worktrees/setup.json`, for this user alone.
//!
//! It is done once for each worktree made through the app
//! ([`Service::create`]) or by an agent of the app
//! ([`Service::show_joining`]), and never for any other. Then the setup
//! command runs: see `run`.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock, Mutex, MutexGuard};
use std::time::Duration;

use regex::Regex;
use serde::{Deserialize, Serialize};
use workspace_protocol::worktrees::{ChangeRepoSetup, CopyMatch, Repo, RepoSetup, WorktreeCopied};

use super::copy::{self, Item, Patterns, Report};
use super::run::Start;
use super::{identity, main_identity, message, Inner, Service};
use crate::{Error, Result};

/// Names the ignored files to copy, in gitignore syntax. Claude Code and
/// Conductor read the same file.
const INCLUDE: &str = ".worktreeinclude";
/// The repository's setup command: a script for `sh`, all of it.
pub(super) const SCRIPT: &str = ".worktreesetup";
/// How many approved texts are kept per repository, the newest. Several, so
/// that going back and forth between branches does not ask each time.
const MAX_APPROVED: usize = 20;
/// More than anybody writes by hand.
const MAX_TEXT_BYTES: usize = 64 * 1024;
/// How many matches [`Service::repo_setup`] names.
const MAX_MATCHES: usize = 50;
/// How long making a worktree waits for its files. Folders are cloned or
/// small as a rule; where they are not, copying goes on by itself.
const COPY_WAIT: Duration = Duration::from_secs(10);

/// What the user set for one repository.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(super) struct Settings {
    #[serde(default)]
    copy: String,
    #[serde(default)]
    pub command: String,
    /// The texts of [`SCRIPT`] the user approved, whole: comparing them needs
    /// no hash, and the file says what was agreed to.
    #[serde(default)]
    approved: Vec<String>,
    /// Which repository this was set for ([`main_identity`]). Another one at
    /// the same path, under the same entry of the list, gets none of it.
    #[serde(default)]
    of: Option<String>,
}

impl Settings {
    fn is_empty(&self) -> bool {
        self.copy.is_empty() && self.command.is_empty() && self.approved.is_empty()
    }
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

    pub fn get(&self, repo: &Repo) -> Settings {
        Self::kept(&self.lock(), repo)
    }

    fn kept(settings: &HashMap<String, Settings>, repo: &Repo) -> Settings {
        let settings = settings.get(&repo.id).cloned().unwrap_or_default();
        match settings.of.is_some() && settings.of != main_identity(&repo.path) {
            true => Settings::default(),
            false => settings,
        }
    }

    pub fn is_approved(&self, repo: &Repo, script: &str) -> bool {
        let settings = self.get(repo);
        settings.of.is_some() && settings.approved.iter().any(|text| text == script)
    }

    pub fn approve(&self, repo: &Repo, script: &str) -> Result<()> {
        self.edit(repo, |entry| {
            entry.approved.retain(|text| text != script);
            entry.approved.push(script.to_string());
            let extra = entry.approved.len().saturating_sub(MAX_APPROVED);
            entry.approved.drain(..extra);
        })
    }

    fn change(&self, repo: &Repo, change: ChangeRepoSetup) -> Result<()> {
        self.edit(repo, |entry| {
            if let Some(copy) = change.copy {
                entry.copy = copy;
            }
            if let Some(command) = change.command {
                entry.command = command;
            }
        })
    }

    fn edit(&self, repo: &Repo, edit: impl FnOnce(&mut Settings)) -> Result<()> {
        let of = main_identity(&repo.path)
            .ok_or_else(|| Error::Invalid("the main worktree cannot be read".into()))?;
        let mut settings = self.lock();
        let mut entry = Self::kept(&settings, repo);
        edit(&mut entry);
        entry.of = Some(of);
        let mut next = settings.clone();
        match entry.is_empty() {
            true => next.remove(&repo.id),
            false => next.insert(repo.id.clone(), entry),
        };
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
        let Settings { copy, command, .. } = self.inner.setup.get(&repo);
        let mut problems = Vec::new();
        let mut text = |file| {
            read_text(root, file).unwrap_or_else(|problem| {
                problems.push(problem);
                None
            })
        };
        let include = text(INCLUDE);
        let script = text(SCRIPT);
        problems.extend(script.as_deref().and_then(|text| usable_script(text).err()));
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
            command,
            script_approved: script
                .as_deref()
                .is_some_and(|text| self.inner.setup.is_approved(&repo, text)),
            script,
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
        let repo = self.repo(id)?;
        for text in [&change.copy, &change.command].into_iter().flatten() {
            if text.len() > MAX_TEXT_BYTES {
                return Err(Error::Invalid("that is too long".into()));
            }
            if text.contains('\0') {
                return Err(Error::Invalid("that has a NUL byte in it".into()));
            }
        }
        self.inner.setup.change(&repo, change)?;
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
        start: Start,
    ) -> Option<tokio::task::JoinHandle<()>> {
        if !self.setup.begin(path) {
            return None;
        }
        let (inner, repo, path) = (self.clone(), repo.clone(), path.to_string());
        Some(tokio::spawn(async move {
            inner.copy_into(&repo, &path).await;
            inner.set_up(&repo, &path, start).await;
        }))
    }

    /// [`Inner::prepare`], waiting a while for it to be done.
    pub(super) async fn prepare_soon(self: &Arc<Self>, repo: &Repo, path: &str) {
        if let Some(work) = self.prepare(repo, path, Start::default()) {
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
        let include = read_text(&root, INCLUDE).map_err(Error::Other)?;
        let settings = self.setup.get(repo);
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

/// The text of a file at the root of a worktree, or why it is not used. A
/// link is not followed: it could name any file, whose text would then be
/// shown.
pub(super) fn read_text(root: &Path, name: &str) -> std::result::Result<Option<String>, String> {
    let file = root.join(name);
    let found = match file.symlink_metadata() {
        Ok(found) => found,
        Err(_) => return Ok(None),
    };
    if !found.is_file() {
        return Err(format!("{name} is not a plain file, so it is not used"));
    }
    if found.len() > MAX_TEXT_BYTES as u64 {
        return Err(format!("{name} is too long, so it is not used"));
    }
    match std::fs::read(&file) {
        Ok(bytes) => Ok(Some(String::from_utf8_lossy(&bytes).into_owned())),
        Err(error) => Err(format!("{name} cannot be read: {error}")),
    }
}

/// Refuses a script that would not look like what it does: characters that do
/// not show, that look like a space without being one, or that change the
/// order others are shown in.
pub(super) fn usable_script(text: &str) -> std::result::Result<(), String> {
    static HIDDEN: LazyLock<Regex> = LazyLock::new(|| {
        // `C`: controls, format characters, and what has no meaning (yet).
        // `Z`: every space. U+2800: a Braille pattern without dots.
        Regex::new(r"[[\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\x{2800}]--[ \n\t]]")
            .expect("the pattern is valid")
    });
    let Some(found) = HIDDEN.find(text) else {
        return Ok(());
    };
    let line = text[..found.start()].matches('\n').count() + 1;
    let code = found.as_str().chars().next().map_or(0, u32::from);
    let what = match code {
        0x0d => "Windows line ends".into(),
        _ => format!("a character that does not show (U+{code:04X})"),
    };
    Err(format!(
        "{SCRIPT} has {what} in line {line}, so it is not used"
    ))
}
