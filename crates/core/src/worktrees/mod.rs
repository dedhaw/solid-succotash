//! Git worktrees: registered repositories, and listing, creating and
//! removing the worktrees of each.
//!
//! Registered repositories are persisted in `data_dir/worktrees/repos.json`.
//! Everything else is read from git on demand, so the daemon never disagrees
//! with what `git worktree list` says. Which agents run in a worktree is not
//! stored here: clients join on the `worktree` field of agent sessions.
//! The pull request of each worktree's branch comes from the `gh` CLI: see
//! `pulls`, and `feedback` for its failed checks and comments.
//!
//! Every mutation publishes `worktrees` / `changed` with `{ repo }`, where
//! `repo` is the repository's path. A worktree that appears also publishes
//! `created`, and one that goes away `removed`. That holds for worktrees made
//! or removed outside this service too (an agent running `git worktree add`,
//! say): `watch` notices them. What happened while nobody was looking (the
//! daemon was stopped, the repository was not registered) is not announced
//! one by one: the first look at a repository publishes `listed` with all of
//! its worktrees, so that whoever remembers paths can reconcile.
//!
//! Git lists every worktree, whoever made it. Which of them are the user's
//! worktrees is this service's own record: see `shown`. How those are
//! grouped into workspaces (several worktrees, one unit of work) is too: see
//! `groups`. A worktree an agent of the app made joins the workspace of the
//! agent's home ([`Service::show_joining`]). Every change to a group
//! publishes `changed` as well.
//!
//! A worktree the app or an agent of it made is made ready to work in: see
//! `setup`. One made outside the app is never touched.

mod copy;
mod feedback;
pub(crate) mod git;
mod groups;
mod looks;
mod open;
mod porcelain;
mod pulls;
mod run;
mod setup;
mod shown;
mod uncommitted;
mod watch;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::future::join_all;
use serde_json::json;
use workspace_protocol::worktrees::{
    ChangeOpenRepos, CreateWorktree, MoveWorktree, OpenRepos, Origin, RemoveWorktree,
    RenameWorkspace, Repo, RepoWorktrees, WorkspaceGroup, Worktree, WorktreeCreated,
    WorktreeRemoved, WorktreesListed,
};

use crate::{Context, Error, Result};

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
    /// Looks for uncommitted changes.
    looks: Arc<looks::Looks<bool>>,
    /// Looks for the worktrees of a repository.
    listings: Arc<looks::Looks<Listing>>,
    /// Which linked worktrees are the user's workspaces.
    shown: shown::Store,
    /// Which repositories are open in the app on a computer.
    open: open::Store,
    /// Which workspace each of them is in.
    groups: groups::Store,
    /// What new worktrees of each repository get.
    setup: setup::Store,
    /// How the setup command of each worktree stands.
    runs: run::Runs,
}

/// The worktrees git names, or why it did not. Shared, so the error is too.
type Listing = Result<Vec<porcelain::Entry>, Arc<Error>>;

/// Held while a repository's worktrees are compared with the last look, and
/// while this service changes them, so one change is never reported twice.
type Seen = tokio::sync::Mutex<Option<Vec<Known>>>;

/// What is remembered about a worktree between looks.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Known {
    path: String,
    /// What tells this worktree from another made later at the same path.
    /// `None` for the main worktree and when it cannot be told.
    id: Option<String>,
    branch: Option<String>,
    detached: bool,
    locked: bool,
    prunable: bool,
}

/// A worktree this service is making, as [`Inner::look`] is told of it.
#[derive(Debug, Clone, Copy)]
struct Made<'a> {
    path: &'a Path,
    /// The workspace it joins. `None`: one of its own.
    workspace: Option<&'a str>,
}

/// Whether a listing says which worktrees have uncommitted changes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Changes {
    /// Ask `git status` in each worktree.
    Look,
    /// Do not ask: [`Worktree::dirty`] is false on every worktree.
    Skip,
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
        let mut repos = match load(&store_path(&ctx)) {
            Ok(repos) => repos,
            Err(error) => {
                tracing::warn!(%error, "could not read registered repositories; starting with none");
                Vec::new()
            }
        };
        // One repository is one entry, however often the file names it.
        let loaded = repos.len();
        let mut kept: Vec<Repo> = Vec::with_capacity(loaded);
        for repo in repos.drain(..) {
            let twice = |known: &Repo| {
                known.id == repo.id
                    || known.path == repo.path
                    || same_path(&known.path, Path::new(&repo.path))
            };
            if !kept.iter().any(twice) {
                kept.push(repo);
            }
        }
        if kept.len() != loaded {
            if let Err(error) = save(&store_path(&ctx), &kept) {
                tracing::warn!(%error, "could not save the registered repositories");
            }
        }
        let inner = Arc::new(Inner {
            shown: shown::Store::load(ctx.data_dir.join("worktrees").join("shown.json")),
            open: open::Store::load(ctx.data_dir.join("worktrees").join("open.json")),
            groups: groups::Store::load(ctx.data_dir.join("worktrees").join("workspaces.json")),
            setup: setup::Store::load(ctx.data_dir.join("worktrees").join("setup.json")),
            runs: run::Runs::load(ctx.data_dir.join("worktrees").join("runs.json")),
            ctx,
            repos: Mutex::new(kept),
            seen: Mutex::new(HashMap::new()),
            looks: looks::Looks::new(),
            listings: looks::Looks::new(),
            wake: Arc::new(tokio::sync::Notify::new()),
        });
        listen(&inner);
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
        let now = known(&entries);
        let (repo, existing) = {
            let mut repos = self.lock();
            // The same directory under another spelling (through a symlink,
            // or after a parent was moved) is the same repository.
            let existing = repos
                .iter()
                .find(|repo| repo.path == root || same_path(&repo.path, Path::new(&root)))
                .cloned();
            match existing {
                Some(existing) => (existing, true),
                None => {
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
                        Arc::new(tokio::sync::Mutex::new(Some(now.clone()))),
                    );
                    (repo, false)
                }
            }
        };
        if existing {
            // Registered under an older spelling: it is brought up to date.
            return Ok(match self.inner.resolved(&repo, &entries) {
                Some(repo) => repo,
                None => self
                    .repos()
                    .into_iter()
                    .find(|known| known.path == entries[0].path)
                    .unwrap_or(repo),
            });
        }
        self.inner.wake.notify_one();
        self.inner.first_seen(&repo, &now);
        self.changed(&repo);
        Ok(repo)
    }

    /// The repositories open in the Workspace app on a computer, the one
    /// opened last first. `None` when no app has ever said.
    pub fn open_repos(&self) -> Option<Vec<String>> {
        let known = self.repos();
        let mut open = self.inner.open.get()?;
        open.retain(|path| known.iter().any(|repo| &repo.path == path));
        Some(open)
    }

    /// The app on a computer opened and closed these. Ones that are not
    /// registered are passed over.
    pub fn change_open_repos(&self, change: &ChangeOpenRepos) -> Option<Vec<String>> {
        let known = self.repos();
        let registered = |paths: &[String]| -> Vec<String> {
            paths
                .iter()
                .filter_map(|path| {
                    let found = known.iter().find(|repo| {
                        &repo.path == path || same_path(&repo.path, Path::new(path))
                    })?;
                    Some(found.path.clone())
                })
                .collect()
        };
        // One that was removed meanwhile is still to be taken off the list.
        let mut closed = registered(&change.closed);
        closed.extend(change.closed.iter().cloned());
        let changed = self.inner.open.change(&registered(&change.opened), &closed);
        let open = self.open_repos();
        if changed.is_some() {
            self.inner.ctx.events.publish(
                "worktrees",
                "open",
                OpenRepos {
                    paths: open.clone(),
                },
            );
        }
        open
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
        self.inner.groups.forget_repo(&repo.id);
        self.inner.setup.forget_repo(&repo.id);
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
        self.list_with(repo, Changes::Look).await
    }

    /// [`Service::list`], saying whether to look for uncommitted changes.
    /// That is one `git status` per worktree of every repository, against one
    /// git command per repository for all the rest.
    pub async fn list_with(
        &self,
        repo: Option<&str>,
        changes: Changes,
    ) -> Result<Vec<RepoWorktrees>> {
        let repos = match repo {
            Some(id) => vec![self.repo(id)?],
            None => self.repos(),
        };
        let inner = &self.inner;
        let listed = join_all(repos.into_iter().map(|repo| async move {
            match inner.listing_of(&repo, changes).await {
                Ok(Some((repo, worktrees, workspaces))) => Some(RepoWorktrees {
                    repo,
                    worktrees,
                    error: None,
                    workspaces,
                }),
                // Found to be a second entry for another repository.
                Ok(None) => None,
                Err(error) => Some(RepoWorktrees {
                    repo,
                    worktrees: Vec::new(),
                    error: Some(message(error)),
                    workspaces: Vec::new(),
                }),
            }
        }))
        .await;
        Ok(listed.into_iter().flatten().collect())
    }

    /// Worktrees of one repository; fails if git cannot list them.
    pub async fn worktrees(&self, repo: &str) -> Result<Vec<Worktree>> {
        let repo = self.repo(repo)?;
        match self.inner.worktrees_of(&repo).await? {
            Some((_, worktrees)) => Ok(worktrees),
            None => Err(unknown_repo(&repo.id)),
        }
    }

    /// Makes the worktree at `path` one of the user's workspaces
    /// ([`Worktree::shown`]) and returns it.
    pub async fn show(&self, path: &str) -> Result<Worktree> {
        self.set_shown(path, true).await
    }

    /// Stops showing the worktree at `path` as a workspace. Nothing on disk
    /// changes, and it stays listed. A main worktree is always shown.
    pub async fn hide(&self, path: &str) -> Result<Worktree> {
        self.set_shown(path, false).await
    }

    async fn set_shown(&self, path: &str, shown: bool) -> Result<Worktree> {
        let wanted = absolute(path, "worktree path")?;
        for repo in self.repos() {
            let Ok(Some((repo, worktrees))) = self.inner.worktrees_of(&repo).await else {
                continue;
            };
            let Some(mut worktree) = worktrees
                .into_iter()
                .find(|worktree| same_path(&worktree.path, &wanted))
            else {
                continue;
            };
            if worktree.main {
                if shown {
                    return Ok(worktree);
                }
                return Err(Error::Invalid(
                    "the main worktree is always shown; remove the repository instead".into(),
                ));
            }
            let changed = if shown {
                let id = identity(&worktree.path);
                let changed = self
                    .inner
                    .shown
                    .show(&worktree.path, &repo.path, id.clone());
                let (group, grouped) = self.inner.ensure_group(&repo, &worktree.path, id);
                worktree.workspace = Some(group);
                changed || grouped
            } else {
                worktree.workspace = None;
                let left = self.inner.groups.leave(&worktree.path);
                self.inner.shown.hide(&worktree.path) || left
            };
            worktree.shown = shown;
            if changed {
                self.inner.changed(&repo);
            }
            return Ok(worktree);
        }
        Err(Error::NotFound(format!(
            "{} is not a worktree of a registered repository",
            wanted.display()
        )))
    }

    /// Adds a worktree and returns it, normally with its ignored files in
    /// place (see `setup`).
    pub async fn create(&self, request: CreateWorktree) -> Result<Worktree> {
        let repo = self.up_to_date(self.repo(&request.repo)?).await?;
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
        if let Some(workspace) = &request.workspace {
            self.inner.groups.joinable(&repo.id, workspace)?;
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
        {
            let made = Made {
                path: &path,
                workspace: request.workspace.as_deref(),
            };
            let seen = self.inner.seen(&repo.id);
            let mut seen = seen.lock().await;
            self.inner.first_look(&repo, &mut seen).await;
            if let Err(error) = git::run(root, args).await {
                // Git may have made it all the same (it ran out of time
                // checking out, say). If so it is still the app's, and must
                // not be noticed later as somebody else's.
                let _ = self.inner.look(&repo, &mut seen, Some(made)).await;
                return Err(error);
            }
            self.inner.report(&repo, &mut seen, Some(made)).await;
        }

        // The worktree exists and was announced: a list that cannot be read
        // now must not turn that into an error.
        let (repo, listing) = match self.inner.worktrees_of(&repo).await {
            Ok(Some((repo, worktrees))) => (repo, Ok(worktrees)),
            Ok(None) => return Err(unknown_repo(&repo.id)),
            Err(error) => (repo, Err(error)),
        };
        let mut worktree = created(listing, &repo, &path, branch)?;
        if worktree.main {
            return Ok(worktree);
        }
        let id = identity(&worktree.path);
        // Normally done when it was announced; this covers a look that failed.
        if !worktree.shown {
            self.inner
                .shown
                .show(&worktree.path, &repo.path, id.clone());
            worktree.shown = true;
        }
        let joined = request.workspace.as_deref().and_then(|workspace| {
            match self
                .inner
                .groups
                .put(&repo.id, &worktree.path, id.clone(), Some(workspace))
            {
                Ok((group, changed)) => Some((group.id, changed)),
                // The workspace went while git worked: the worktree is
                // there all the same, in a workspace of its own.
                Err(error) => {
                    tracing::warn!(%workspace, %error, "worktrees: could not join the workspace asked for");
                    None
                }
            }
        });
        let (group, changed) =
            joined.unwrap_or_else(|| self.inner.ensure_group(&repo, &worktree.path, id));
        worktree.workspace = Some(group);
        if changed {
            self.inner.changed(&repo);
        }
        self.inner.prepare_soon(&repo, &worktree.path).await;
        let of = self.inner.runs.of(&[(worktree.path.as_str(), None)]).await;
        worktree.setup = of.into_iter().next().flatten();
        Ok(worktree)
    }

    /// Removes a linked worktree. The main worktree is never removed.
    pub async fn remove(&self, request: RemoveWorktree) -> Result<()> {
        let repo = self.repo(&request.repo)?;
        let wanted = absolute(&request.path, "worktree path")?;

        // Only paths git itself lists are accepted, so this can never be
        // pointed at an arbitrary directory.
        let (repo, worktrees) = self
            .inner
            .worktrees_of(&repo)
            .await?
            .ok_or_else(|| unknown_repo(&repo.id))?;
        let root = Path::new(&repo.path);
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

    /// Moves a shown linked worktree into the workspace `workspace` of the
    /// same repository, or with `None` into a new workspace of its own (one
    /// already alone in its workspace stays there). The main worktree never
    /// moves, and nothing moves into the main workspace. A workspace left
    /// empty is deleted. Returns the workspace the worktree is in now.
    pub async fn move_worktree(&self, request: MoveWorktree) -> Result<WorkspaceGroup> {
        let repo = self.repo(&request.repo)?;
        let wanted = absolute(&request.path, "worktree path")?;
        let (repo, worktrees, _) = self
            .inner
            .listing_of(&repo, Changes::Skip)
            .await?
            .ok_or_else(|| unknown_repo(&repo.id))?;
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
                "the main worktree is always in the main workspace".into(),
            ));
        }
        if !worktree.shown {
            return Err(Error::Invalid(format!(
                "{} is not one of your workspaces; show it first",
                worktree.path
            )));
        }
        let (group, changed) = self.inner.groups.put(
            &repo.id,
            &worktree.path,
            identity(&worktree.path),
            request.workspace.as_deref(),
        )?;
        if changed {
            self.inner.changed(&repo);
        }
        Ok(group)
    }

    /// Names a workspace, or with `None` (or blanks) takes its name away,
    /// so that clients show its first worktree's branch again.
    pub fn rename_workspace(&self, id: &str, request: RenameWorkspace) -> Result<WorkspaceGroup> {
        let unknown = || Error::NotFound(format!("no workspace with id {id}"));
        let repo = self.inner.groups.repo_of(id).ok_or_else(unknown)?;
        let repo = self.repo(&repo).map_err(|_| unknown())?;
        let (group, changed) =
            self.inner
                .groups
                .rename(&repo.id, &repo.path, id, request.name.as_deref())?;
        if changed {
            self.inner.changed(&repo);
        }
        Ok(group)
    }

    /// Shows the worktree at `path`, which the agent `agent` (`<kind>:<id>`)
    /// made, and puts it into the agent's workspace: the one holding `home`,
    /// the worktree the agent is at home in. For an agent at home in the
    /// main worktree, that is the workspace its first worktree started.
    /// Returns the id of the workspace it joined.
    pub async fn show_joining(&self, path: &str, home: &str, agent: &str) -> Result<String> {
        let wanted = absolute(path, "worktree path")?;
        for repo in self.repos() {
            let Ok(Some((repo, worktrees, _))) = self.inner.listing_of(&repo, Changes::Skip).await
            else {
                continue;
            };
            let Some(worktree) = worktrees
                .iter()
                .find(|worktree| same_path(&worktree.path, &wanted))
            else {
                continue;
            };
            if worktree.main {
                return Ok(groups::main_id(&repo.id));
            }
            let id = identity(&worktree.path);
            let shown = self
                .inner
                .shown
                .show(&worktree.path, &repo.path, id.clone());
            let home_group = Path::new(home)
                .is_absolute()
                .then(|| {
                    worktrees
                        .iter()
                        .find(|other| same_path(&other.path, Path::new(home)))
                })
                .flatten()
                .and_then(|home| home.workspace.clone());
            let (group, grouped) = self.inner.groups.put_for_agent(
                &repo.id,
                &worktree.path,
                id,
                home_group.as_deref(),
                agent,
            );
            if shown || grouped {
                self.inner.changed(&repo);
            }
            // Not waited for: the agent is at work in it already.
            // Asked first: that an agent made it is worked out, not known.
            let start = run::Start {
                ask: true,
                credited: true,
            };
            self.inner.prepare(&repo, &worktree.path, start);
            return Ok(group.id);
        }
        Err(Error::NotFound(format!(
            "{} is not a worktree of a registered repository",
            wanted.display()
        )))
    }

    /// Checks that `path` is a worktree of a registered repository and
    /// returns its path as git reports it.
    ///
    /// This is the gate for features that run git in, or read from, a
    /// directory a client names: only the root of a worktree git lists for a
    /// repository the user registered is accepted, never a folder inside one
    /// or any other directory.
    pub async fn worktree_root(&self, path: &str) -> Result<PathBuf> {
        Ok(self.worktree_of(path).await?.1)
    }

    /// [`Service::worktree_root`], and the registered repository the worktree
    /// belongs to: for what the user allowed for one repository and no other.
    pub async fn worktree_of(&self, path: &str) -> Result<(Repo, PathBuf)> {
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
        let repo = entries
            .first()
            .and_then(|main| {
                self.lock()
                    .iter()
                    .find(|repo| same_path(&repo.path, Path::new(&main.path)))
                    .cloned()
            })
            .ok_or_else(not_ours)?;
        entries
            .into_iter()
            .filter(|entry| !entry.bare && !entry.prunable)
            .find(|entry| same_path(&entry.path, &wanted))
            .map(|entry| (repo, PathBuf::from(entry.path)))
            .ok_or_else(not_ours)
    }

    /// The entry that stands for `repo` once its path is brought up to date:
    /// the other one when it turns out to be a second entry for a repository.
    /// One git cannot list is returned as it is.
    async fn up_to_date(&self, repo: Repo) -> Result<Repo> {
        let Ok(entries) = list_entries(Path::new(&repo.path)).await else {
            return Ok(repo);
        };
        self.inner
            .resolved(&repo, &entries)
            .or_else(|| {
                let main = entries.first()?;
                self.repos()
                    .into_iter()
                    .find(|known| known.path == main.path)
            })
            .ok_or_else(|| unknown_repo(&repo.id))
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

    /// Puts a worktree the app just made into the workspace `workspace`, or
    /// with `None` (or when that workspace went while git worked) into one of
    /// its own.
    fn join(&self, repo: &Repo, path: &str, id: Option<String>, workspace: Option<&str>) {
        if let Some(workspace) = workspace {
            match self.groups.put(&repo.id, path, id.clone(), Some(workspace)) {
                Ok(_) => return,
                Err(error) => {
                    tracing::warn!(%workspace, %error, "worktrees: could not join the workspace asked for");
                }
            }
        }
        self.ensure_group(repo, path, id);
    }

    /// Puts a shown linked worktree that is in no workspace into one of its
    /// own. Returns the workspace it is in, and whether that changed.
    fn ensure_group(&self, repo: &Repo, path: &str, id: Option<String>) -> (String, bool) {
        if let Some(group) = self.groups.group_of(&repo.id, path, id.as_deref()) {
            return (group, false);
        }
        match self.groups.put(&repo.id, path, id, None) {
            Ok((group, changed)) => (group.id, changed),
            Err(error) => {
                // Only a workspace asked for can be missing, and none was.
                tracing::warn!(%error, "worktrees: could not give a worktree a workspace");
                (String::new(), false)
            }
        }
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
                let now = known(&entries);
                self.first_seen(repo, &now);
                *seen = Some(now);
            }
        }
    }

    /// The first look at a repository: what went away while nobody watched
    /// is no longer shown, and `listed` lets others reconcile too.
    fn first_seen(&self, repo: &Repo, now: &[Known]) {
        let listed: Vec<(&str, Option<&str>)> = now
            .iter()
            .map(|worktree| (worktree.path.as_str(), worktree.id.as_deref()))
            .collect();
        self.shown.keep_only(&repo.path, &listed);
        self.groups.keep_only(&repo.id, &listed);
        self.ctx.events.publish(
            "worktrees",
            "listed",
            WorktreesListed {
                repo: repo.path.clone(),
                repo_id: repo.id.clone(),
                worktrees: now.iter().map(|worktree| worktree.path.clone()).collect(),
            },
        );
    }

    /// Looks after this service changed a worktree itself. `changed` is
    /// published even if the look fails or finds nothing new.
    async fn report(&self, repo: &Repo, seen: &mut Option<Vec<Known>>, made: Option<Made<'_>>) {
        let published = match self.look(repo, seen, made).await {
            Ok(look) => look.published,
            Err(_) => false,
        };
        if !published {
            self.changed(repo);
        }
    }

    /// Compares the repository's worktrees with the last look and publishes
    /// `removed` and `created` for the differences, then `changed`. A
    /// worktree that was removed and made again at the same path in between
    /// is both.
    ///
    /// `made` is the path of a worktree this service just created: it is
    /// reported with origin `app`, anything else new with `external`.
    async fn look(
        &self,
        repo: &Repo,
        seen: &mut Option<Vec<Known>>,
        made: Option<Made<'_>>,
    ) -> Result<Look> {
        let entries = list_entries(Path::new(&repo.path)).await?;
        let quiet = Look {
            published: false,
            settling: entries.iter().any(|entry| entry.initializing),
        };
        // Removed while git was running (nobody is listening for it any
        // more), or found to be a second entry for another repository.
        let Some(repo) = self.resolved(repo, &entries) else {
            return Ok(quiet);
        };
        let repo = &repo;
        let mut now = known(&entries);
        let Some(before) = seen.take() else {
            self.first_seen(repo, &now);
            *seen = Some(now);
            return Ok(quiet);
        };
        // A worktree whose identity cannot be read at the moment (its
        // directory is gone) is still the one it was.
        for worktree in now.iter_mut().filter(|worktree| worktree.id.is_none()) {
            if let Some(old) = before.iter().find(|old| old.path == worktree.path) {
                worktree.id = old.id.clone();
            }
        }
        *seen = Some(now.clone());
        if before == now {
            return Ok(quiet);
        }

        let same = |old: &Known, new: &Known| {
            old.path == new.path
                && match (&old.id, &new.id) {
                    (Some(old), Some(new)) => old == new,
                    _ => true,
                }
        };
        // Removals first: whoever was linked to a worktree that was replaced
        // lets go of it before hearing of the new one.
        for worktree in &before {
            if now.iter().any(|new| same(worktree, new)) {
                continue;
            }
            self.shown.hide(&worktree.path);
            self.groups.leave(&worktree.path);
            self.runs.forget(&worktree.path).await;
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
        let paths: Vec<String> = now.iter().map(|worktree| worktree.path.clone()).collect();
        for worktree in &now {
            if before.iter().any(|old| same(old, worktree)) {
                continue;
            }
            let ours = made.filter(|made| same_path(&worktree.path, made.path));
            if let Some(made) = ours {
                self.shown
                    .show(&worktree.path, &repo.path, worktree.id.clone());
                self.join(repo, &worktree.path, worktree.id.clone(), made.workspace);
            }
            let ours = ours.is_some();
            self.ctx.events.publish(
                "worktrees",
                "created",
                WorktreeCreated {
                    repo: repo.path.clone(),
                    repo_id: repo.id.clone(),
                    path: worktree.path.clone(),
                    branch: worktree.branch.clone(),
                    origin: if ours { Origin::App } else { Origin::External },
                    shown: self.shown.is_shown(&worktree.path, worktree.id.as_deref()),
                    worktrees: paths.clone(),
                },
            );
        }
        self.changed(repo);
        Ok(Look {
            published: true,
            settling: quiet.settling,
        })
    }

    /// The repository as it is registered now, after bringing its path up to
    /// date with where git says its main worktree is (`entries`, listed from
    /// the registered path). The two differ once the directory answers to
    /// another path: a parent was moved and a symlink left behind, say, or
    /// only the case of a name changed.
    ///
    /// `None` when the repository is not registered, or when another entry
    /// already is that repository: this one is then dropped, so one
    /// repository is never listed twice.
    fn resolved(&self, repo: &Repo, entries: &[porcelain::Entry]) -> Option<Repo> {
        let mut repos = self.lock();
        let index = repos.iter().position(|known| known.id == repo.id)?;
        let Some(main) = entries.first() else {
            return Some(repos[index].clone());
        };
        // Only ever moved to a real main worktree, never to a git folder
        // whose checkout could not be worked out this time.
        let real = main.bare || Path::new(&main.path).join(".git").exists();
        if repos[index].path == main.path || !real {
            return Some(repos[index].clone());
        }
        let old = repos[index].path.clone();
        let before = repos.clone();
        let merged = repos
            .iter()
            .any(|other| other.id != repo.id && other.path == main.path);
        if merged {
            repos.remove(index);
        } else {
            repos[index].path = main.path.clone();
            repos[index].name = display_name(&main.path);
        }
        if let Err(error) = save(&store_path(&self.ctx), &repos) {
            tracing::warn!(%error, "could not save the registered repositories");
            *repos = before;
            return Some(repos[index].clone());
        }
        let now = (!merged).then(|| repos[index].clone());
        drop(repos);
        self.shown.moved(&old, &main.path);
        if merged {
            self.groups.forget_repo(&repo.id);
            self.setup.forget_repo(&repo.id);
            self.lock_seen().remove(&repo.id);
            self.wake.notify_one();
        }
        for path in [&old, &main.path] {
            self.ctx
                .events
                .publish("worktrees", "changed", json!({ "repo": path }));
        }
        now
    }

    /// The repository's worktrees as clients get them, with the repository
    /// as it is registered now. `None` as for [`Inner::resolved`].
    async fn worktrees_of(&self, repo: &Repo) -> Result<Option<(Repo, Vec<Worktree>)>> {
        Ok(self
            .listing_of(repo, Changes::Look)
            .await?
            .map(|(repo, worktrees, _)| (repo, worktrees)))
    }

    /// [`list_entries`], shared with whoever asks for the same repository
    /// before git is started for it.
    async fn entries(&self, dir: &Path) -> Result<Vec<porcelain::Entry>> {
        let listing = self
            .listings
            .ask(dir, |dir| async move {
                list_entries(&dir).await.map_err(Arc::new)
            })
            .await;
        match listing {
            Some(Ok(entries)) => Ok(entries),
            // Everyone who shares the listing gets the error.
            Some(Err(error)) => Err(match &*error {
                Error::Invalid(message) => Error::Invalid(message.clone()),
                other => Error::other(other),
            }),
            None => Err(Error::other("could not list the worktrees")),
        }
    }

    /// [`Inner::worktrees_of`] with the repository's workspaces, main first.
    /// A shown worktree in no workspace gets one of its own here, and one
    /// that is gone or hidden leaves its own.
    async fn listing_of(
        &self,
        repo: &Repo,
        changes: Changes,
    ) -> Result<Option<(Repo, Vec<Worktree>, Vec<WorkspaceGroup>)>> {
        // Before git is asked: what joins a workspace from here on may be missing below.
        let asof = self.groups.moment();
        let entries = self.entries(Path::new(&repo.path)).await?;
        let Some(repo) = self.resolved(repo, &entries) else {
            return Ok(None);
        };
        let id = &repo.id;
        let worktrees = join_all(entries.into_iter().enumerate().map(
            |(index, entry)| async move {
                // Nothing to inspect in a bare repository or a missing directory.
                let dirty = changes == Changes::Look
                    && !entry.bare
                    && !entry.prunable
                    && self.looks.is_dirty(Path::new(&entry.path)).await;
                let main = index == 0;
                let shown = main
                    || self
                        .shown
                        .is_shown(&entry.path, identity(&entry.path).as_deref());
                Worktree {
                    repo: id.clone(),
                    path: entry.path,
                    branch: entry.branch,
                    head: entry.head,
                    detached: entry.detached,
                    bare: entry.bare,
                    locked: entry.locked,
                    prunable: entry.prunable,
                    main,
                    dirty,
                    shown,
                    workspace: None,
                    setup: None,
                }
            },
        ))
        .await;
        let mut worktrees = worktrees;
        let identities: Vec<Option<String>> = worktrees
            .iter()
            .map(|worktree| (!worktree.main).then(|| identity(&worktree.path)).flatten())
            .collect();
        let listed: Vec<groups::Listed<'_>> = worktrees
            .iter()
            .zip(&identities)
            .filter(|(worktree, _)| !worktree.main)
            .map(|(worktree, id)| groups::Listed {
                path: &worktree.path,
                id: id.as_deref(),
                shown: worktree.shown,
            })
            .collect();
        let main_path = worktrees
            .iter()
            .find(|worktree| worktree.main)
            .map_or(repo.path.clone(), |main| main.path.clone());
        let assigned = self.groups.assign(&repo.id, &main_path, &listed, asof);
        drop(listed);
        for worktree in worktrees.iter_mut().filter(|worktree| worktree.shown) {
            worktree.workspace = assigned
                .workspaces
                .iter()
                .find(|group| group.worktrees.contains(&worktree.path))
                .map(|group| group.id.clone());
        }
        let known: Vec<(&str, Option<&str>)> = worktrees
            .iter()
            .zip(&identities)
            .map(|(worktree, id)| (worktree.path.as_str(), id.as_deref()))
            .collect();
        let setups = self.runs.of(&known).await;
        for (worktree, setup) in worktrees.iter_mut().zip(setups) {
            worktree.setup = setup;
        }
        if assigned.changed {
            self.changed(&repo);
        }
        Ok(Some((repo, worktrees, assigned.workspaces)))
    }

    /// An agent started in the app made a worktree (`agents` /
    /// `worktree_spawned`): it is one of the user's workspaces.
    fn spawned(&self, payload: &serde_json::Value) {
        let (Some(path), Some(repo)) = (payload["path"].as_str(), payload["repo"].as_str()) else {
            return;
        };
        if self.shown.show(path, repo, identity(path)) {
            self.ctx
                .events
                .publish("worktrees", "changed", json!({ "repo": repo }));
        }
    }
}

/// Follows the agents service's news of worktrees its agents made, and the
/// terminals setup commands run in. Ends when
/// the bus closes, or with the first event after the service is dropped.
fn listen(inner: &Arc<Inner>) {
    let Ok(runtime) = tokio::runtime::Handle::try_current() else {
        return;
    };
    // Subscribed before returning, so nothing published after is missed.
    let mut events = inner.ctx.events.subscribe();
    let inner = Arc::downgrade(inner);
    runtime.spawn(async move {
        use tokio::sync::broadcast::error::RecvError;
        loop {
            let event = match events.recv().await {
                Ok(event) => event,
                Err(RecvError::Lagged(_)) => {
                    let Some(inner) = inner.upgrade() else { break };
                    inner.check_terminals().await;
                    continue;
                }
                Err(RecvError::Closed) => break,
            };
            let Some(inner) = inner.upgrade() else { break };
            if event.topic == "agents" && event.kind == "worktree_spawned" {
                inner.spawned(&event.payload);
            }
            if event.topic == "terminal" && event.kind == "exited" {
                let code = event.payload["exit_code"].as_i64();
                let code = code.and_then(|code| i32::try_from(code).ok());
                if let Some(id) = event.payload["id"].as_str() {
                    inner.terminal_exited(id, code).await;
                }
            }
        }
    });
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
            id: identity(&entry.path),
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

/// What `create` returns for the worktree git made at `path`: its entry in
/// `listing`, the list read afterwards. When that list could not be read the
/// worktree is described from the request instead, without a commit, since
/// it exists and has been announced.
fn created(
    listing: Result<Vec<Worktree>>,
    repo: &Repo,
    path: &Path,
    branch: &str,
) -> Result<Worktree> {
    match listing {
        Ok(worktrees) => worktrees
            .into_iter()
            .find(|worktree| same_path(&worktree.path, path))
            .ok_or_else(|| Error::other("git created the worktree but does not list it")),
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
                shown: false,
                workspace: None,
                setup: None,
            })
        }
    }
}

async fn list_entries(dir: &Path) -> Result<Vec<porcelain::Entry>> {
    list_entries_within(dir, git::TIMEOUT).await
}

/// [`list_entries`] for a caller that must not wait long: each git command
/// gets `limit`.
async fn list_entries_within(dir: &Path, limit: Duration) -> Result<Vec<porcelain::Entry>> {
    let text = git::run_within(dir, ["worktree", "list", "--porcelain", "-z"], limit).await?;
    let mut entries = porcelain::parse(&text);
    // Git names the main worktree after the repository's git folder. That
    // is the checkout only when the folder is `<checkout>/.git`: not for a
    // submodule (`<outer>/.git/modules/<name>`) or a repository made with
    // `--separate-git-dir`.
    if let Some(main) = entries.first_mut() {
        if !main.bare && !Path::new(&main.path).join(".git").exists() {
            if let Some(checkout) = checkout_of(dir, Path::new(&main.path), limit).await {
                main.path = checkout;
            }
        }
    }
    Ok(entries)
}

/// The main checkout of the repository whose git folder is `git_dir`, asked
/// from `dir` (a directory in one of its worktrees). `None` when it cannot
/// be told: from a linked worktree of a repository that does not record
/// where its checkout is.
async fn checkout_of(dir: &Path, git_dir: &Path, limit: Duration) -> Option<String> {
    let line = |text: &str| {
        let line = text.lines().next().unwrap_or_default();
        (!line.is_empty()).then(|| line.to_string())
    };
    // A submodule records its checkout (`core.worktree`).
    if git_dir.is_dir() {
        if let Ok(text) = git::run_within(git_dir, ["rev-parse", "--show-toplevel"], limit).await {
            return line(&text);
        }
    }
    // Otherwise only the checkout itself knows that it is the main one.
    let text = git::run_within(
        dir,
        [
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
            "--git-common-dir",
            "--show-toplevel",
        ],
        limit,
    )
    .await
    .ok()?;
    let mut lines = text.lines();
    let (own, common, top) = (lines.next()?, lines.next()?, lines.next()?);
    (own == common && !top.is_empty()).then(|| top.to_string())
}

/// What tells the linked worktree at `path` from another made later at the
/// same path: the folder git keeps for it (`<git folder>/worktrees/<name>`)
/// is made anew each time. `None` for a main worktree, and for a worktree
/// whose directory is gone.
fn identity(path: &str) -> Option<String> {
    let path = Path::new(path);
    // A linked worktree's `.git` is a file: `gitdir: <folder>`.
    let text = std::fs::read_to_string(path.join(".git")).ok()?;
    stamp(&path.join(text.strip_prefix("gitdir:")?.trim()))
}

/// The same for the main worktree at `path`: another repository put there
/// later has a git folder of its own.
pub(crate) fn main_identity(path: &str) -> Option<String> {
    let folder = Path::new(path).join(".git");
    match folder.symlink_metadata().ok()?.is_dir() {
        true => stamp(&folder),
        false => identity(path),
    }
}

/// Tells a folder from another made later at the same path.
fn stamp(folder: &Path) -> Option<String> {
    let metadata = std::fs::metadata(folder).ok()?;
    let born = metadata
        .created()
        .ok()
        .and_then(|at| at.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_nanos());
    #[cfg(unix)]
    let number = std::os::unix::fs::MetadataExt::ino(&metadata);
    #[cfg(not(unix))]
    let number = 0u64;
    Some(format!("{number}-{born}"))
}

#[cfg(test)]
mod tests;
