//! Git worktrees: registered repositories, and listing, creating and
//! removing the worktrees of each.
//!
//! Registered repositories are persisted in `data_dir/worktrees/repos.json`.
//! Everything else is read from git on demand, so the daemon never disagrees
//! with what `git worktree list` says. Which agents run in a worktree is not
//! stored here: clients join on the `worktree` field of agent sessions.
//!
//! Every mutation publishes `worktrees` / `changed` with `{ repo }`, where
//! `repo` is the repository's path.

pub(crate) mod git;
mod porcelain;

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use futures_util::future::join_all;
use serde_json::json;
use workspace_protocol::worktrees::{
    CreateWorktree, RemoveWorktree, Repo, RepoWorktrees, Worktree,
};

use crate::{Context, Error, Result};

pub struct Service {
    ctx: Context,
    /// Loaded once at start; every change is written back to `repos.json`.
    repos: Mutex<Vec<Repo>>,
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        let repos = match load(&store_path(&ctx)) {
            Ok(repos) => repos,
            Err(error) => {
                tracing::warn!(%error, "could not read registered repositories; starting with none");
                Vec::new()
            }
        };
        Self {
            ctx,
            repos: Mutex::new(repos),
        }
    }

    /// Every registered repository, in the order they were added.
    pub fn repos(&self) -> Vec<Repo> {
        self.lock().clone()
    }

    /// The path of the repository that contains `path`, or an `Invalid` error
    /// explaining why `path` is not inside a git repository.
    ///
    /// For a path inside a linked worktree this is the main worktree, so a
    /// repository is registered once however the user points at it.
    pub async fn repo_root(&self, path: &str) -> Result<String> {
        let path = absolute(path, "repository path")?;
        if !path.is_dir() {
            return Err(Error::Invalid(format!(
                "{} is not a directory on this machine",
                path.display()
            )));
        }
        let entries = list_entries(&path).await.map_err(|error| match error {
            Error::Invalid(_) => {
                Error::Invalid(format!("{} is not a git repository", path.display()))
            }
            other => other,
        })?;
        entries
            .into_iter()
            .next()
            .map(|entry| entry.path)
            .ok_or_else(|| Error::Invalid(format!("{} is not a git repository", path.display())))
    }

    /// Registers the repository containing `path`. Registering one that is
    /// already known returns the existing entry.
    pub async fn add_repo(&self, path: &str) -> Result<Repo> {
        let root = self.repo_root(path).await?;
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
            if let Err(error) = save(&store_path(&self.ctx), &repos) {
                repos.pop();
                return Err(error);
            }
            repo
        };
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
            if let Err(error) = save(&store_path(&self.ctx), &repos) {
                repos.insert(index, repo);
                return Err(error);
            }
            repo
        };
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
        git::run(root, args).await?;
        self.changed(&repo);

        worktrees_of(&repo)
            .await?
            .into_iter()
            .find(|worktree| same_path(&worktree.path, &path))
            .ok_or_else(|| Error::other("git created the worktree but does not list it"))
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
        git::run(root, args).await?;
        self.changed(&repo);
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
        // The guarded list is always left consistent, so a panic elsewhere
        // while holding the lock does not make it unusable.
        self.repos
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn changed(&self, repo: &Repo) {
        self.ctx
            .events
            .publish("worktrees", "changed", json!({ "repo": repo.path }));
    }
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

async fn list_entries(dir: &Path) -> Result<Vec<porcelain::Entry>> {
    let text = git::run(dir, ["worktree", "list", "--porcelain", "-z"]).await?;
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
                let dirty =
                    !entry.bare && !entry.prunable && is_dirty(Path::new(&entry.path)).await;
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
async fn is_dirty(path: &Path) -> bool {
    match git::output(path, ["status", "--porcelain"]).await {
        Ok(output) => output.success && !output.stdout.trim().is_empty(),
        Err(_) => false,
    }
}

#[cfg(test)]
mod tests;
