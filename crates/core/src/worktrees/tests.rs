//! Service tests against real git repositories in temporary directories.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use tokio::sync::broadcast::Receiver;
use workspace_protocol::worktrees::{PullChecks, PullRequest, PullReview, PullState, RepoPulls};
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

struct Fixture {
    _tmp: tempfile::TempDir,
    /// Canonical, because git reports canonical paths.
    root: PathBuf,
    service: Service,
    ctx: Context,
}

impl Fixture {
    fn new() -> Self {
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

    async fn registered(&self, name: &str) -> (PathBuf, Repo) {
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
    tokio::time::timeout(Duration::from_secs(5), async {
        while seen.lock().await.is_none() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    })
    .await
    .expect("a first look within 5s");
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
/// folder and notes every time it is run.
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
if [ -f "$dir/delay" ]; then sleep "$(cat "$dir/delay")"; fi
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

    fn set(&self, file: &str, text: &str) {
        std::fs::write(self.dir.join(file), text).unwrap();
    }

    fn unset(&self, file: &str) {
        std::fs::remove_file(self.dir.join(file)).unwrap();
    }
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
                "{}|11|unset|pr list --state open --limit 100 --json {fields},mergeable,reviewDecision,statusCheckRollup,autoMergeRequest",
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
async fn an_answer_that_is_too_old_is_asked_for_again() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install_with(&mut fx, "[]", "[]", |options| {
        options.keep = Duration::ZERO;
    });
    pulls_of(&fx, &repo, false).await;
    pulls_of(&fx, &repo, false).await;
    assert_eq!(gh.lookups(), 2);
}

#[tokio::test]
async fn calls_that_arrive_together_share_one_lookup_even_fresh_ones() {
    let mut fx = Fixture::new();
    let (_dir, repo) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, &format!("[{}]", open_pull(3, "main")), "[]");
    gh.set("delay", "0.1");

    let (a, b, c) = tokio::join!(
        pulls_of(&fx, &repo, false),
        pulls_of(&fx, &repo, true),
        pulls_of(&fx, &repo, true),
    );
    for found in [a, b, c] {
        assert_eq!(found.pulls.len(), 1);
        assert_eq!(found.pulls[0].pull.number, 3);
    }
    assert_eq!(gh.lookups(), 1);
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

    gh.set("open.json", "Welcome to GitHub CLI!");
    assert_eq!(
        pulls_of(&fx, &repo, true).await.unavailable.as_deref(),
        Some("gh printed something other than a list of pull requests")
    );
}

#[tokio::test]
async fn a_missing_or_stuck_gh_is_a_reason_not_an_error() {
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

    let gh = FakeGh::install_with(&mut fx, "[]", "[]", |options| {
        options.timeout = Duration::from_millis(50);
    });
    gh.set("delay", "1");
    assert_eq!(
        pulls_of(&fx, &repo, false).await.unavailable.as_deref(),
        Some("gh did not answer in time")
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
