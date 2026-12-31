//! Git worktrees: registered repositories, and listing, creating and
//! removing the worktrees of each.
//!
//! Registered repositories are persisted in `data_dir/worktrees/repos.json`.
//! Everything else is read from git on demand, so the daemon never disagrees
//! with what `git worktree list` says. Which agents run in a worktree is not
//! stored here: clients join on the `worktree` field of agent sessions.
//! The pull request of each worktree's branch comes from the `gh` CLI: see
//! `pulls`.
//!
//! Every mutation publishes `worktrees` / `changed` with `{ repo }`, where
//! `repo` is the repository's path. A worktree that appears also publishes
//! `created`, and one that goes away `removed`. That holds for worktrees made
//! or removed outside this service too (an agent running `git worktree add`,
//! say): `watch` notices them.

pub(crate) mod git;
mod porcelain;
mod pulls;
mod watch;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::join_all;
use serde_json::json;
use workspace_protocol::worktrees::{
    CreateWorktree, Origin, RemoveWorktree, Repo, RepoWorktrees, Worktree, WorktreeCreated,
    WorktreeRemoved,
};

use crate::{Context, Error, Result};

/// How long `git status` gets to say whether a worktree has changes.
const DIRTY_LIMIT: Duration = Duration::from_secs(5);

pub struct Service {
    inner: Arc<Inner>,
    /// Pull requests of each repository, as `gh` last reported them.
    pulls: pulls::Lookup,
    /// After `inner`, so the task wakes once the state is gone.
    _stop: StopWatching,
}

/// Wakes the watching task when the service is dropped, so it sees that
/// the service is gone and ends.
struct StopWatching(Arc<tokio::sync::Notify>);

impl Drop for StopWatching {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}

/// Shared with the task that watches for worktrees made outside the service.
struct Inner {
    ctx: Context,
    /// Loaded once at start; every change is written back to `repos.json`.
    repos: Mutex<Vec<Repo>>,
    /// What each repository's worktrees were when last looked at, by
    /// repository id. `None` until the first look.
    seen: Mutex<HashMap<String, Arc<Seen>>>,
    /// Tells the watching task that the list of repositories changed.
    wake: Arc<tokio::sync::Notify>,
}

/// Held while a repository's worktrees are compared with the last look, and
/// while this service changes them, so one change is never reported twice.
type Seen = tokio::sync::Mutex<Option<Vec<Known>>>;

/// What is remembered about a worktree between looks.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Known {
    path: String,
    branch: Option<String>,
    detached: bool,
    locked: bool,
    prunable: bool,
}

/// What one look at a repository found.
#[derive(Debug, Default, Clone, Copy)]
struct Look {
    /// Something differed and events were published.
    published: bool,
    /// Git is still creating a worktree: look again shortly.
    settling: bool,
}

impl Service {
    /// Loads the registered repositories and starts watching them. Call from
    /// inside a Tokio runtime; without one the service still works but does
    /// not notice worktrees made outside it.
    pub fn new(ctx: Context) -> Self {
        Self::with_options(ctx, watch::Options::default())
    }

    fn with_options(ctx: Context, options: watch::Options) -> Self {
        let repos = match load(&store_path(&ctx)) {
            Ok(repos) => repos,
            Err(error) => {
                tracing::warn!(%error, "could not read registered repositories; starting with none");
                Vec::new()
            }
        };
        let inner = Arc::new(Inner {
            ctx,
            repos: Mutex::new(repos),
            seen: Mutex::new(HashMap::new()),
            wake: Arc::new(tokio::sync::Notify::new()),
        });
        watch::start(&inner, options);
        Self {
            _stop: StopWatching(inner.wake.clone()),
            pulls: pulls::Lookup::new(pulls::Options::default()),
            inner,
        }
    }

    /// Every registered repository, in the order they were added.
    pub fn repos(&self) -> Vec<Repo> {
        self.inner.repos()
    }

    /// The path of the repository that contains `path`, or an `Invalid` error
    /// explaining why `path` is not inside a git repository.
    ///
    /// For a path inside a linked worktree this is the main worktree, so a
    /// repository is registered once however the user points at it.
    pub async fn repo_root(&self, path: &str) -> Result<String> {
        Ok(root_entries(path).await?.0)
    }

    /// Registers the repository containing `path`. Registering one that is
    /// already known returns the existing entry.
    pub async fn add_repo(&self, path: &str) -> Result<Repo> {
        let (root, entries) = root_entries(path).await?;
        let repo = {
            let mut repos = self.lock();
            if let Some(existing) = repos.iter().find(|repo| repo.path == root) {
                return Ok(existing.clone());
            }
            let repo = Repo {
                id: uuid::Uuid::new_v4().simple().to_string(),
                name: display_name(&root),
                path: root,
            };
            repos.push(repo.clone());
            if let Err(error) = save(&store_path(&self.inner.ctx), &repos) {
                repos.pop();
                return Err(error);
            }
            // The worktrees it has now are not news; later ones are.
            self.inner.lock_seen().insert(
                repo.id.clone(),
                Arc::new(tokio::sync::Mutex::new(Some(known(&entries)))),
            );
            repo
        };
        self.inner.wake.notify_one();
        self.changed(&repo);
        Ok(repo)
    }

    /// Forgets a repository. Nothing on disk is touched.
    pub fn remove_repo(&self, id: &str) -> Result<()> {
        let repo = {
            let mut repos = self.lock();
            let index = repos
                .iter()
                .position(|repo| repo.id == id)
                .ok_or_else(|| unknown_repo(id))?;
            let repo = repos.remove(index);
            if let Err(error) = save(&store_path(&self.inner.ctx), &repos) {
                repos.insert(index, repo);
                return Err(error);
            }
            self.inner.lock_seen().remove(&repo.id);
            repo
        };
        self.pulls.forget(&repo.id);
        self.inner.wake.notify_one();
        self.changed(&repo);
        Ok(())
    }

    /// Worktrees of one repository, or of every registered repository.
    ///
    /// A repository that cannot be listed (deleted from disk, say) does not
    /// fail the call: it comes back with `error` set, so one broken
    /// repository cannot hide the others.
    pub async fn list(&self, repo: Option<&str>) -> Result<Vec<RepoWorktrees>> {
        let repos = match repo {
            Some(id) => vec![self.repo(id)?],
            None => self.repos(),
        };
        Ok(join_all(repos.into_iter().map(|repo| async move {
            match worktrees_of(&repo).await {
                Ok(worktrees) => RepoWorktrees {
                    repo,
                    worktrees,
                    error: None,
                },
                Err(error) => RepoWorktrees {
                    repo,
                    worktrees: Vec::new(),
                    error: Some(message(error)),
                },
            }
        }))
        .await)
    }

    /// Worktrees of one repository; fails if git cannot list them.
    pub async fn worktrees(&self, repo: &str) -> Result<Vec<Worktree>> {
        worktrees_of(&self.repo(repo)?).await
    }

    /// Adds a worktree and returns it.
    pub async fn create(&self, request: CreateWorktree) -> Result<Worktree> {
        let repo = self.repo(&request.repo)?;
        let root = Path::new(&repo.path);

        let branch = request.branch.trim();
        valid_branch(root, branch).await?;
        let base = request
            .base
            .as_deref()
            .map(str::trim)
            .filter(|base| !base.is_empty());
        if let Some(base) = base {
            not_an_option(base, "base")?;
        }
        let path = match request
            .path
            .as_deref()
            .map(str::trim)
            .filter(|path| !path.is_empty())
        {
            Some(path) => absolute(path, "worktree path")?,
            None => default_path(root, branch)?,
        };

        let new_branch = match request.new_branch {
            Some(choice) => choice,
            None => !branch_exists(root, branch).await?,
        };
        // A name that was not asked to be new, and that exactly one remote
        // has, means that remote's branch: check it out and track it rather
        // than start an unrelated branch of the same name from HEAD.
        let upstream = if request.new_branch.is_none() && new_branch && base.is_none() {
            remote_branch(root, branch).await?
        } else {
            None
        };

        let mut args: Vec<&std::ffi::OsStr> = vec!["worktree".as_ref(), "add".as_ref()];
        if let Some(upstream) = &upstream {
            let track: [&std::ffi::OsStr; 5] = [
                "--track".as_ref(),
                "-b".as_ref(),
                branch.as_ref(),
                path.as_os_str(),
                upstream.as_ref(),
            ];
            args.extend(track);
        } else if new_branch {
            args.extend(["-b".as_ref(), branch.as_ref(), path.as_os_str()]);
            args.extend(base.map(std::ffi::OsStr::new));
        } else {
            args.extend([path.as_os_str(), branch.as_ref()]);
        }
        let failed = {
            let seen = self.inner.seen(&repo.id);
            let mut seen = seen.lock().await;
            self.inner.first_look(&repo, &mut seen).await;
            let failed = match git::run(root, args).await {
                Ok(_) => None,
                Err(error) => {
                    // Git can fail after it made the worktree (a
                    // `post-checkout` hook that exits non-zero, say). The
                    // worktree is then there to stay, so it is reported like
                    // any other.
                    if !made_anyway(root, &path, seen.as_deref()).await {
                        return Err(error);
                    }
                    tracing::warn!(repo = %repo.path, path = %path.display(), %error, "worktrees: git failed after creating the worktree");
                    Some(error)
                }
            };
            self.inner.report(&repo, &mut seen, Some(&path)).await;
            failed
        };

        // The worktree exists and was announced: nothing from here on may
        // turn that into an error.
        created(worktrees_of(&repo).await, &repo, &path, branch, failed)
    }

    /// Removes a linked worktree. The main worktree is never removed.
    pub async fn remove(&self, request: RemoveWorktree) -> Result<()> {
        let repo = self.repo(&request.repo)?;
        let root = Path::new(&repo.path);
        let wanted = absolute(&request.path, "worktree path")?;

        // Only paths git itself lists are accepted, so this can never be
        // pointed at an arbitrary directory.
        let worktrees = worktrees_of(&repo).await?;
        let worktree = worktrees
            .iter()
            .find(|worktree| same_path(&worktree.path, &wanted))
            .ok_or_else(|| {
                Error::NotFound(format!(
                    "{} is not a worktree of {}",
                    wanted.display(),
                    repo.name
                ))
            })?;
        if worktree.main {
            return Err(Error::Invalid(
                "the main worktree cannot be removed; remove the repository instead".into(),
            ));
        }

        let mut args = vec!["worktree", "remove"];
        if request.force {
            // Once overrides uncommitted changes, twice also overrides a lock.
            args.extend(["--force", "--force"]);
        }
        args.push(&worktree.path);
        let seen = self.inner.seen(&repo.id);
        let mut seen = seen.lock().await;
        self.inner.first_look(&repo, &mut seen).await;
        git::run(root, args).await?;
        self.inner.report(&repo, &mut seen, None).await;
        Ok(())
    }

    /// Checks that `path` is a worktree of a registered repository and
    /// returns its path as git reports it.
    ///
    /// This is the gate for features that run git in, or read from, a
    /// directory a client names: only the root of a worktree git lists for a
    /// repository the user registered is accepted, never a folder inside one
    /// or any other directory.
    pub async fn worktree_root(&self, path: &str) -> Result<PathBuf> {
        let wanted = absolute(path, "worktree path")?;
        let not_ours = || {
            Error::NotFound(format!(
                "{} is not a worktree of a registered repository",
                wanted.display()
            ))
        };
        if !wanted.is_dir() {
            return Err(not_ours());
        }
        // Asked of the directory itself: one git call however many
        // repositories are registered. The first entry is the main worktree,
        // which is what a repository is registered as.
        let entries = list_entries(&wanted).await.map_err(|error| match error {
            Error::Invalid(_) => not_ours(),
            other => other,
        })?;
        let registered = entries.first().is_some_and(|main| {
            self.lock()
                .iter()
                .any(|repo| same_path(&repo.path, Path::new(&main.path)))
        });
        entries
            .into_iter()
            .filter(|entry| registered && !entry.bare && !entry.prunable)
            .find(|entry| same_path(&entry.path, &wanted))
            .map(|entry| PathBuf::from(entry.path))
            .ok_or_else(not_ours)
    }

    fn repo(&self, id: &str) -> Result<Repo> {
        self.lock()
            .iter()
            .find(|repo| repo.id == id)
            .cloned()
            .ok_or_else(|| unknown_repo(id))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Repo>> {
        self.inner.lock()
    }

    fn changed(&self, repo: &Repo) {
        self.inner.changed(repo);
    }
}

impl Inner {
    fn repos(&self) -> Vec<Repo> {
        self.lock().clone()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Vec<Repo>> {
        // The guarded list is always left consistent, so a panic elsewhere
        // while holding the lock does not make it unusable.
        self.repos
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn lock_seen(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Seen>>> {
        self.seen
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The last look at a repository's worktrees.
    fn seen(&self, repo: &str) -> Arc<Seen> {
        self.lock_seen()
            .entry(repo.to_string())
            .or_default()
            .clone()
    }

    /// Drops what is remembered about repositories that are no longer
    /// registered.
    ///
    /// Checked against the list as it is now, with the list held (then
    /// `seen`, the order `add_repo` takes them in): against a copy taken
    /// earlier, a repository added since would lose what `add_repo` just
    /// remembered, and its next worktree would not be announced.
    fn forget_removed(&self) {
        let repos = self.lock();
        self.lock_seen()
            .retain(|id, _| repos.iter().any(|repo| repo.id == *id));
    }

    fn changed(&self, repo: &Repo) {
        self.ctx
            .events
            .publish("worktrees", "changed", json!({ "repo": repo.path }));
    }

    /// Remembers the repository's worktrees if they were never looked at, so
    /// that the ones already there are not reported as new.
    async fn first_look(&self, repo: &Repo, seen: &mut Option<Vec<Known>>) {
        if seen.is_none() {
            if let Ok(entries) = list_entries(Path::new(&repo.path)).await {
                *seen = Some(known(&entries));
            }
        }
    }

    /// Looks after this service changed a worktree itself. `changed` is
    /// published even if the look fails or finds nothing new.
    async fn report(&self, repo: &Repo, seen: &mut Option<Vec<Known>>, made: Option<&Path>) {
        let published = match self.look(repo, seen, made).await {
            Ok(look) => look.published,
            Err(_) => false,
        };
        if !published {
            self.changed(repo);
        }
    }

    /// Compares the repository's worktrees with the last look and publishes
    /// `created` and `removed` for the differences, then `changed`.
    ///
    /// `made` is the path of a worktree this service just created: it is
    /// reported with origin `app`, anything else new with `external`.
    async fn look(
        &self,
        repo: &Repo,
        seen: &mut Option<Vec<Known>>,
        made: Option<&Path>,
    ) -> Result<Look> {
        let entries = list_entries(Path::new(&repo.path)).await?;
        let now = known(&entries);
        let settling = entries.iter().any(|entry| entry.initializing);
        let Some(before) = seen.replace(now.clone()) else {
            return Ok(Look {
                published: false,
                settling,
            });
        };
        // Removed while git was running: nobody is listening for it any more.
        if before == now || !self.lock().iter().any(|known| known.id == repo.id) {
            return Ok(Look {
                published: false,
                settling,
            });
        }

        let paths: Vec<String> = now.iter().map(|worktree| worktree.path.clone()).collect();
        for worktree in &now {
            if before.iter().any(|old| old.path == worktree.path) {
                continue;
            }
            let ours = made.is_some_and(|made| same_path(&worktree.path, made));
            self.ctx.events.publish(
                "worktrees",
                "created",
                WorktreeCreated {
                    repo: repo.path.clone(),
                    repo_id: repo.id.clone(),
                    path: worktree.path.clone(),
                    branch: worktree.branch.clone(),
                    origin: if ours { Origin::App } else { Origin::External },
                    worktrees: paths.clone(),
                },
            );
        }
        for worktree in &before {
            if now.iter().any(|new| new.path == worktree.path) {
                continue;
            }
            self.ctx.events.publish(
                "worktrees",
                "removed",
                WorktreeRemoved {
                    repo: repo.path.clone(),
                    repo_id: repo.id.clone(),
                    path: worktree.path.clone(),
                },
            );
        }
        self.changed(repo);
        Ok(Look {
            published: true,
            settling,
        })
    }
}

/// The main worktree of the repository containing `path`, and everything git
/// lists for that repository.
async fn root_entries(path: &str) -> Result<(String, Vec<porcelain::Entry>)> {
    let path = absolute(path, "repository path")?;
    if !path.is_dir() {
        return Err(Error::Invalid(format!(
            "{} is not a directory on this machine",
            path.display()
        )));
    }
    let not_git = || Error::Invalid(format!("{} is not a git repository", path.display()));
    let entries = list_entries(&path).await.map_err(|error| match error {
        Error::Invalid(_) => not_git(),
        other => other,
    })?;
    let root = entries.first().map(|entry| entry.path.clone());
    Ok((root.ok_or_else(not_git)?, entries))
}

/// What to remember of a listing. A worktree git is still creating is left
/// out, so it is reported once it is ready, with its branch.
fn known(entries: &[porcelain::Entry]) -> Vec<Known> {
    entries
        .iter()
        .filter(|entry| !entry.initializing)
        .map(|entry| Known {
            path: entry.path.clone(),
            branch: entry.branch.clone(),
            detached: entry.detached,
            locked: entry.locked,
            prunable: entry.prunable,
        })
        .collect()
}

fn unknown_repo(id: &str) -> Error {
    Error::NotFound(format!("no registered repository with id {id}"))
}

/// The text of an error without the variant's own prefix.
fn message(error: Error) -> String {
    match error {
        Error::Invalid(message) | Error::NotFound(message) | Error::Other(message) => message,
        other => other.to_string(),
    }
}

fn store_path(ctx: &Context) -> PathBuf {
    ctx.data_dir.join("worktrees").join("repos.json")
}

fn load(path: &Path) -> Result<Vec<Repo>> {
    match std::fs::read(path) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(Error::other),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(error) => Err(error.into()),
    }
}

/// Writes to a temporary file and renames it, so a crash never leaves a
/// half-written list.
fn save(path: &Path, repos: &[Repo]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = path.with_extension("json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec_pretty(repos).map_err(Error::other)?,
    )?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

fn display_name(path: &str) -> String {
    Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| path.to_string())
}

/// An absolute path from what the user typed. A leading `~` is the home
/// directory of the user the daemon runs as, as it would be in a shell.
fn absolute(path: &str, what: &str) -> Result<PathBuf> {
    expand(path, what, dirs::home_dir().as_deref())
}

fn expand(path: &str, what: &str, home: Option<&Path>) -> Result<PathBuf> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err(Error::Invalid(format!("{what} is empty")));
    }
    if let Some(rest) = trimmed.strip_prefix('~') {
        // `~name` is another user's home, which is not looked up.
        if !(rest.is_empty() || rest.starts_with('/')) {
            return Err(Error::Invalid(format!(
                "{what} can start with ~/ for your own home directory, but not with another user's (~name), got {trimmed}"
            )));
        }
        let home = home.filter(|home| home.is_absolute()).ok_or_else(|| {
            Error::Invalid(format!(
                "{what} starts with ~ but the daemon's home directory is unknown; use an absolute path"
            ))
        })?;
        return Ok(home.join(rest.trim_start_matches('/')));
    }
    let path = PathBuf::from(trimmed);
    if !path.is_absolute() {
        return Err(Error::Invalid(format!(
            "{what} must be an absolute path (or start with ~/), got {trimmed}"
        )));
    }
    Ok(path)
}

/// Rejects a value git would read as a command-line option.
fn not_an_option(value: &str, what: &str) -> Result<()> {
    if value.starts_with('-') {
        return Err(Error::Invalid(format!("{what} cannot start with '-'")));
    }
    Ok(())
}

async fn valid_branch(root: &Path, branch: &str) -> Result<()> {
    if branch.is_empty() {
        return Err(Error::Invalid("branch name is empty".into()));
    }
    not_an_option(branch, "branch name")?;
    let check = git::output(root, ["check-ref-format", "--branch", branch]).await?;
    if !check.success {
        return Err(Error::Invalid(format!(
            "'{branch}' is not a valid branch name"
        )));
    }
    Ok(())
}

async fn branch_exists(root: &Path, branch: &str) -> Result<bool> {
    let reference = format!("refs/heads/{branch}");
    Ok(
        git::output(root, ["show-ref", "--verify", "--quiet", &reference])
            .await?
            .success,
    )
}

/// The remote-tracking ref for `branch` (`refs/remotes/<remote>/<branch>`)
/// when exactly one remote has a branch of that name. With none there is
/// nothing to check out, and with several there is no telling which is meant.
async fn remote_branch(root: &Path, branch: &str) -> Result<Option<String>> {
    let remotes = git::run(root, ["remote"]).await?;
    let mut found = Vec::new();
    for remote in remotes
        .lines()
        .map(str::trim)
        .filter(|name| !name.is_empty())
    {
        let reference = format!("refs/remotes/{remote}/{branch}");
        if git::output(root, ["show-ref", "--verify", "--quiet", &reference])
            .await?
            .success
        {
            found.push(reference);
        }
    }
    Ok(if found.len() == 1 { found.pop() } else { None })
}

/// `<parent of the repository>/<repository name>-<branch>`, with anything
/// awkward in the branch name (such as `/`) turned into `-`.
fn default_path(root: &Path, branch: &str) -> Result<PathBuf> {
    let parent = root.parent().ok_or_else(|| {
        Error::Invalid("the repository has no parent directory; choose a worktree path".into())
    })?;
    let name = root
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_else(|| "worktree".into());
    let name = name.strip_suffix(".git").unwrap_or(&name);
    let slug: String = branch
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-') {
                c
            } else {
                '-'
            }
        })
        .collect();
    Ok(parent.join(format!("{name}-{slug}")))
}

/// Whether two paths name the same directory, seeing through symlinks when
/// both exist (on macOS `/tmp` and `/private/tmp` are the same place).
fn same_path(listed: &str, wanted: &Path) -> bool {
    let listed = Path::new(listed);
    if listed == wanted {
        return true;
    }
    match (listed.canonicalize(), wanted.canonicalize()) {
        (Ok(a), Ok(b)) => a == b,
        _ => false,
    }
}

/// Whether a `git worktree add` that failed left a worktree at `path` all the
/// same: git lists one there now, and did not at the look before (`before`).
async fn made_anyway(root: &Path, path: &Path, before: Option<&[Known]>) -> bool {
    let Some(before) = before else {
        return false;
    };
    if before.iter().any(|known| same_path(&known.path, path)) {
        return false;
    }
    list_entries(root).await.is_ok_and(|entries| {
        entries
            .iter()
            .any(|entry| !entry.initializing && !entry.prunable && same_path(&entry.path, path))
    })
}

/// What `create` returns for the worktree git made at `path`: its entry in
/// `listing`, the list read afterwards. When that list could not be read the
/// worktree is described from the request instead, without a commit, since
/// it exists and has been announced. `failed` is git's own error, if it
/// reported one even though the worktree was made.
fn created(
    listing: Result<Vec<Worktree>>,
    repo: &Repo,
    path: &Path,
    branch: &str,
    failed: Option<Error>,
) -> Result<Worktree> {
    match listing {
        Ok(worktrees) => worktrees
            .into_iter()
            .find(|worktree| same_path(&worktree.path, path))
            .ok_or_else(|| {
                failed.unwrap_or_else(|| {
                    Error::other("git created the worktree but does not list it")
                })
            }),
        Err(error) => {
            tracing::warn!(repo = %repo.path, %error, "worktrees: could not list after creating a worktree");
            Ok(Worktree {
                repo: repo.id.clone(),
                path: path.to_string_lossy().into_owned(),
                branch: Some(branch.to_string()),
                head: None,
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
                main: false,
                dirty: false,
            })
        }
    }
}

async fn list_entries(dir: &Path) -> Result<Vec<porcelain::Entry>> {
    let text = git::run(dir, ["worktree", "list", "--porcelain", "-z"]).await?;
    Ok(porcelain::parse(&text))
}

/// [`list_entries`] for a caller that must not wait long.
async fn list_entries_within(dir: &Path, limit: Duration) -> Result<Vec<porcelain::Entry>> {
    let text = git::run_within(dir, ["worktree", "list", "--porcelain", "-z"], limit).await?;
    Ok(porcelain::parse(&text))
}

async fn worktrees_of(repo: &Repo) -> Result<Vec<Worktree>> {
    let entries = list_entries(Path::new(&repo.path)).await?;
    Ok(join_all(
        entries
            .into_iter()
            .enumerate()
            .map(|(index, entry)| async move {
                // Nothing to inspect in a bare repository or a missing directory.
                let dirty = !entry.bare
                    && !entry.prunable
                    && is_dirty(Path::new(&entry.path), DIRTY_LIMIT).await;
                Worktree {
                    repo: repo.id.clone(),
                    path: entry.path,
                    branch: entry.branch,
                    head: entry.head,
                    detached: entry.detached,
                    bare: entry.bare,
                    locked: entry.locked,
                    prunable: entry.prunable,
                    main: index == 0,
                    dirty,
                }
            }),
    )
    .await)
}

/// Uncommitted or untracked changes. A worktree that cannot be inspected
/// counts as clean: the flag is a hint, not a guarantee.
///
/// `limit` is how long git gets: every listing asks this of every worktree,
/// so one where `git status` hangs (a dead network mount, a huge tree) must
/// not hold up the list of every repository.
async fn is_dirty(path: &Path, limit: Duration) -> bool {
    match git::output_within(path, ["status", "--porcelain"], limit).await {
        Ok(output) => output.success && !output.stdout.trim().is_empty(),
        Err(error) => {
            tracing::debug!(path = %path.display(), %error, "worktrees: could not tell whether it has changes");
            false
        }
    }
}

#[cfg(test)]
mod tests;
