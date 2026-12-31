//! Service tests against real git repositories in temporary directories.

use std::path::{Path, PathBuf};
use std::process::Command;

use super::*;
use crate::EventBus;

/// Runs git for test setup, ignoring the user's and the system's git config.
fn git(dir: &Path, args: &[&str]) {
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
}

struct Fixture {
    _tmp: tempfile::TempDir,
    /// Canonical, because git reports canonical paths.
    root: PathBuf,
    worktrees: Arc<worktrees::Service>,
    service: Service,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: root.join("data"),
        };
        let worktrees = Arc::new(worktrees::Service::new(ctx.clone()));
        Self {
            service: Service::new(ctx, worktrees.clone()),
            worktrees,
            root,
            _tmp: tmp,
        }
    }

    /// A repository with no commit, not registered.
    fn empty_repo(&self, name: &str) -> PathBuf {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "--quiet", "--initial-branch=main"]);
        dir
    }

    /// A registered repository with one commit holding `files`.
    async fn repo(&self, files: &[(&str, &str)]) -> PathBuf {
        let dir = self.empty_repo("repo");
        for (path, content) in files {
            write(&dir, path, content);
        }
        std::fs::write(dir.join(".gitignore"), "ignored/\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "--quiet", "-m", "first"]);
        self.worktrees
            .add_repo(dir.to_str().unwrap())
            .await
            .unwrap();
        dir
    }

    async fn list(&self, dir: &Path) -> Changes {
        self.service
            .list(dir.to_str().unwrap(), Against::Head)
            .await
            .unwrap()
    }

    async fn list_branch(&self, dir: &Path) -> Changes {
        self.service
            .list(dir.to_str().unwrap(), Against::Branch)
            .await
            .unwrap()
    }

    async fn diff(&self, dir: &Path, path: &str) -> FileDiff {
        self.service
            .diff(dir.to_str().unwrap(), path, None, None)
            .await
            .unwrap()
    }
}

fn write(dir: &Path, path: &str, content: &str) {
    let file = dir.join(path);
    std::fs::create_dir_all(file.parent().unwrap()).unwrap();
    std::fs::write(file, content).unwrap();
}

/// `(path, status, added, removed)` of every file, for compact assertions.
fn summary(changes: &Changes) -> Vec<(&str, ChangeStatus, u32, u32)> {
    changes
        .files
        .iter()
        .map(|file| (file.path.as_str(), file.status, file.added, file.removed))
        .collect()
}

#[tokio::test]
async fn a_clean_worktree_has_no_changes() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    let changes = fixture.list(&dir).await;
    assert!(changes.files.is_empty());
    assert_eq!(changes.totals, Totals::default());
    assert!(!changes.truncated);
    assert_eq!(changes.worktree, dir.to_string_lossy());
}

#[tokio::test]
async fn staged_unstaged_and_untracked_changes_are_listed_together_with_counts() {
    let fixture = Fixture::new();
    let dir = fixture
        .repo(&[
            ("app/page.tsx", "a\nb\nc\n"),
            ("app/layout.tsx", "x\ny\n"),
            ("gone.txt", "bye\n"),
            ("staged.txt", "1\n"),
        ])
        .await;

    // Unstaged edit: one line changed, two added.
    write(&dir, "app/page.tsx", "a\nB\nc\nd\ne\n");
    // Staged edit, then edited again: both count, as one file.
    write(&dir, "staged.txt", "1\n2\n");
    git(&dir, &["add", "staged.txt"]);
    write(&dir, "staged.txt", "1\n2\n3\n");
    // Deleted without telling git.
    std::fs::remove_file(dir.join("gone.txt")).unwrap();
    // New and staged.
    write(&dir, "components/cart/totals.tsx", "t1\nt2\n");
    git(&dir, &["add", "components"]);
    // New and not staged; the last line has no newline.
    write(&dir, "notes/todo.md", "one\ntwo\nthree");
    // Ignored: never listed.
    write(&dir, "ignored/build.log", "noise\n");

    let changes = fixture.list(&dir).await;
    assert_eq!(
        summary(&changes),
        vec![
            ("app/page.tsx", ChangeStatus::Modified, 3, 1),
            ("components/cart/totals.tsx", ChangeStatus::Added, 2, 0),
            ("gone.txt", ChangeStatus::Deleted, 0, 1),
            ("notes/todo.md", ChangeStatus::Untracked, 3, 0),
            ("staged.txt", ChangeStatus::Modified, 2, 0),
        ]
    );
    assert_eq!(
        changes.totals,
        Totals {
            files: 5,
            added: 10,
            removed: 2
        }
    );
    assert!(changes.files.iter().all(|file| !file.binary));
}

#[tokio::test]
async fn a_staged_rename_names_both_paths() {
    let fixture = Fixture::new();
    let dir = fixture
        .repo(&[("old/name.rs", "1\n2\n3\n4\n5\n6\n7\n8\n")])
        .await;
    git(&dir, &["mv", "old/name.rs", "new name.rs"]);
    write(&dir, "new name.rs", "1\n2\n3\n4\n5\n6\n7\n8\n9\n");

    let changes = fixture.list(&dir).await;
    assert_eq!(changes.files.len(), 1, "{:?}", changes.files);
    let file = &changes.files[0];
    assert_eq!(file.status, ChangeStatus::Renamed);
    assert_eq!(file.path, "new name.rs");
    assert_eq!(file.old_path.as_deref(), Some("old/name.rs"));
    assert_eq!((file.added, file.removed), (1, 0));

    let diff = fixture
        .service
        .diff(
            dir.to_str().unwrap(),
            "new name.rs",
            Some("old/name.rs"),
            None,
        )
        .await
        .unwrap();
    assert!(
        diff.diff.contains("rename from old/name.rs"),
        "{}",
        diff.diff
    );
    assert!(diff.diff.contains("+9"), "{}", diff.diff);
}

#[tokio::test]
async fn binary_files_are_flagged_and_count_no_lines() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    std::fs::write(dir.join("tracked.bin"), [0u8, 1, 2, 3]).unwrap();
    git(&dir, &["add", "tracked.bin"]);
    std::fs::write(dir.join("loose.bin"), [9u8, 0, 9]).unwrap();

    let changes = fixture.list(&dir).await;
    assert_eq!(
        summary(&changes),
        vec![
            ("loose.bin", ChangeStatus::Untracked, 0, 0),
            ("tracked.bin", ChangeStatus::Added, 0, 0),
        ]
    );
    assert!(changes.files.iter().all(|file| file.binary));

    for path in ["tracked.bin", "loose.bin"] {
        let diff = fixture.diff(&dir, path).await;
        assert!(diff.binary, "{path}: {}", diff.diff);
        assert!(diff.diff.contains("Binary files"), "{path}: {}", diff.diff);
    }
}

#[tokio::test]
async fn a_repository_without_a_commit_lists_staged_files_as_added() {
    let fixture = Fixture::new();
    let dir = fixture.empty_repo("fresh");
    fixture
        .worktrees
        .add_repo(dir.to_str().unwrap())
        .await
        .unwrap();
    write(&dir, "staged.txt", "1\n2\n");
    git(&dir, &["add", "staged.txt"]);
    write(&dir, "loose.txt", "1\n");

    let changes = fixture.list(&dir).await;
    assert_eq!(
        summary(&changes),
        vec![
            ("loose.txt", ChangeStatus::Untracked, 1, 0),
            ("staged.txt", ChangeStatus::Added, 2, 0),
        ]
    );
    assert!(fixture.diff(&dir, "staged.txt").await.diff.contains("+2"));
}

#[tokio::test]
async fn a_merge_conflict_is_listed_once_as_conflicted() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "base\n")]).await;
    git(&dir, &["checkout", "--quiet", "-b", "other"]);
    write(&dir, "a.txt", "theirs\n");
    git(&dir, &["commit", "--quiet", "-am", "theirs"]);
    git(&dir, &["checkout", "--quiet", "main"]);
    write(&dir, "a.txt", "ours\n");
    git(&dir, &["commit", "--quiet", "-am", "ours"]);
    // The merge stops with a conflict, which is a failing exit code.
    let merge = Command::new("git")
        .arg("-C")
        .arg(&dir)
        .args(["-c", "user.name=T", "-c", "user.email=t@example.invalid"])
        .args(["merge", "other"])
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .output()
        .unwrap();
    assert!(!merge.status.success());

    let changes = fixture.list(&dir).await;
    assert_eq!(changes.files.len(), 1, "{:?}", changes.files);
    assert_eq!(changes.files[0].path, "a.txt");
    assert_eq!(changes.files[0].status, ChangeStatus::Conflicted);
}

#[tokio::test]
async fn linked_worktrees_are_inspected_separately() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    let linked = fixture.root.join("linked");
    git(
        &dir,
        &[
            "worktree",
            "add",
            "--quiet",
            "-b",
            "feature",
            linked.to_str().unwrap(),
        ],
    );
    write(&linked, "a.txt", "one\ntwo\n");

    assert!(fixture.list(&dir).await.files.is_empty());
    assert_eq!(
        summary(&fixture.list(&linked).await),
        vec![("a.txt", ChangeStatus::Modified, 1, 0)]
    );
}

#[tokio::test]
async fn only_worktree_roots_of_registered_repositories_are_accepted() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("sub/a.txt", "one\n")]).await;
    let stranger = fixture.empty_repo("stranger");
    let plain = fixture.root.join("plain");
    std::fs::create_dir_all(&plain).unwrap();

    for path in [
        stranger.clone(),
        plain,
        dir.join("sub"),
        fixture.root.join("missing"),
    ] {
        let error = fixture
            .service
            .list(path.to_str().unwrap(), Against::Head)
            .await
            .unwrap_err();
        assert!(
            matches!(&error, Error::NotFound(message) if message.contains("not a worktree of a registered repository")),
            "{}: {error:?}",
            path.display()
        );
        let error = fixture
            .service
            .diff(path.to_str().unwrap(), "a.txt", None, None)
            .await
            .unwrap_err();
        assert!(matches!(error, Error::NotFound(_)), "{error:?}");
    }

    let error = fixture
        .service
        .list("relative/path", Against::Head)
        .await
        .unwrap_err();
    assert!(matches!(error, Error::Invalid(_)), "{error:?}");
}

#[tokio::test]
async fn the_diff_of_a_modified_file_is_a_plain_unified_diff() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("app/page.tsx", "a\nb\nc\n")]).await;
    // Settings that would change what git prints must not leak in.
    git(&dir, &["config", "color.ui", "always"]);
    git(&dir, &["config", "diff.noprefix", "true"]);
    git(&dir, &["config", "diff.external", "false"]);
    write(&dir, "app/page.tsx", "a\nB\nc\n");

    let diff = fixture.diff(&dir, "app/page.tsx").await;
    assert_eq!(diff.path, "app/page.tsx");
    assert!(!diff.binary);
    assert!(!diff.truncated);
    assert!(
        diff.diff
            .starts_with("diff --git a/app/page.tsx b/app/page.tsx\n"),
        "{}",
        diff.diff
    );
    assert!(diff.diff.contains("\n-b\n+B\n"), "{}", diff.diff);
    assert!(!diff.diff.contains('\u{1b}'), "no colour codes");
}

#[tokio::test]
async fn the_diff_of_an_untracked_file_shows_it_as_new() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    write(&dir, "notes/new file.md", "hello\nworld\n");

    let diff = fixture.diff(&dir, "notes/new file.md").await;
    assert!(diff.diff.contains("new file mode"), "{}", diff.diff);
    assert!(diff.diff.contains("--- /dev/null"), "{}", diff.diff);
    assert!(diff.diff.contains("+hello\n+world\n"), "{}", diff.diff);
}

#[tokio::test]
async fn the_diff_of_a_deleted_file_shows_its_lines_removed() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("gone.txt", "bye\n")]).await;
    std::fs::remove_file(dir.join("gone.txt")).unwrap();
    let diff = fixture.diff(&dir, "gone.txt").await;
    assert!(diff.diff.contains("deleted file mode"), "{}", diff.diff);
    assert!(diff.diff.contains("-bye"), "{}", diff.diff);
}

#[tokio::test]
async fn unchanged_ignored_and_missing_files_have_an_empty_diff() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    write(&dir, "ignored/secret.env", "KEY=1\n");
    for path in ["a.txt", "ignored/secret.env", "nothing/here.txt"] {
        let diff = fixture.diff(&dir, path).await;
        assert_eq!(diff.diff, "", "{path}");
        assert!(!diff.binary && !diff.truncated);
    }
}

#[tokio::test]
async fn a_long_diff_is_cut_at_a_line_and_flagged() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    let line = "x".repeat(99) + "\n";
    write(&dir, "big.txt", &line.repeat(MAX_DIFF_BYTES / 100 + 500));
    write(&dir, "a.txt", &line.repeat(MAX_DIFF_BYTES / 100 + 500));

    for path in ["big.txt", "a.txt"] {
        let diff = fixture.diff(&dir, path).await;
        assert!(diff.truncated, "{path}");
        assert!(diff.diff.len() <= MAX_DIFF_BYTES, "{path}");
        assert!(diff.diff.ends_with('\n'), "{path}");
        assert!(diff.diff.starts_with("diff --git"), "{path}");
    }
}

#[tokio::test]
async fn diff_paths_cannot_leave_the_worktree_or_act_as_patterns_or_options() {
    let fixture = Fixture::new();
    let dir = fixture
        .repo(&[("a.txt", "one\n"), ("b.txt", "two\n")])
        .await;
    write(&dir, "a.txt", "ONE\n");
    write(&dir, "b.txt", "TWO\n");
    std::fs::write(fixture.root.join("outside.txt"), "secret\n").unwrap();

    for path in ["../outside.txt", "/etc/hosts", "", "."] {
        let error = fixture
            .service
            .diff(dir.to_str().unwrap(), path, None, None)
            .await
            .unwrap_err();
        assert!(matches!(error, Error::Invalid(_)), "{path:?}: {error:?}");
    }
    // A pattern matches nothing: it is a file name, and there is no such file.
    assert_eq!(fixture.diff(&dir, "*.txt").await.diff, "");
    assert_eq!(fixture.diff(&dir, ":(glob)*").await.diff, "");
    // Something shaped like an option is a file name too.
    assert_eq!(fixture.diff(&dir, "--output=pwned").await.diff, "");
    assert!(!dir.join("pwned").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn untracked_links_are_described_and_never_followed() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    std::fs::write(fixture.root.join("outside.txt"), "secret\nlines\nhere\n").unwrap();
    std::os::unix::fs::symlink(fixture.root.join("outside.txt"), dir.join("link.txt")).unwrap();

    let changes = fixture.list(&dir).await;
    assert_eq!(
        summary(&changes),
        vec![("link.txt", ChangeStatus::Untracked, 1, 0)]
    );
    let diff = fixture.diff(&dir, "link.txt").await;
    assert!(diff.diff.contains("new file mode 120000"), "{}", diff.diff);
    assert!(diff.diff.contains("outside.txt"), "{}", diff.diff);
    assert!(!diff.diff.contains("secret"), "{}", diff.diff);
}

#[tokio::test]
async fn untracked_files_too_large_to_read_count_no_lines() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    let file = std::fs::File::create(dir.join("huge.log")).unwrap();
    // Sparse: no real disk space is used.
    file.set_len(MAX_UNTRACKED_BYTES + 1).unwrap();

    let changes = fixture.list(&dir).await;
    assert_eq!(
        summary(&changes),
        vec![("huge.log", ChangeStatus::Untracked, 0, 0)]
    );
    assert!(changes.files[0].binary);
}

#[tokio::test]
async fn a_repository_git_cannot_read_is_an_error_not_a_clean_worktree() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    write(&dir, "a.txt", "ONE\n");
    std::fs::write(dir.join(".git/index"), "this is not an index").unwrap();
    let worktree = dir.to_str().unwrap();

    for error in [
        fixture
            .service
            .list(worktree, Against::Head)
            .await
            .unwrap_err(),
        fixture
            .service
            .diff(worktree, "a.txt", None, None)
            .await
            .unwrap_err(),
    ] {
        match error {
            Error::Invalid(message) => assert!(
                message.contains("index") && !message.contains("fatal:"),
                "{message}"
            ),
            other => panic!("expected git's explanation, got {other:?}"),
        }
    }
}

#[test]
fn a_failure_git_did_not_explain_still_says_something() {
    assert_eq!(failure("", "git diff failed"), "git diff failed");
    assert_eq!(
        failure("hint: try this\n", "git diff failed"),
        "git diff failed"
    );
    assert_eq!(
        failure("fatal: bad object\n", "git diff failed"),
        "bad object"
    );
}

#[tokio::test]
async fn a_repository_inside_the_worktree_is_one_untracked_entry() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    let nested = fixture.empty_repo("repo/nested");
    write(&nested, "inner.txt", "1\n2\n");
    git(&nested, &["add", "."]);
    git(&nested, &["commit", "--quiet", "-m", "inner"]);

    let changes = fixture.list(&dir).await;
    assert_eq!(
        summary(&changes),
        vec![("nested/", ChangeStatus::Untracked, 0, 0)]
    );
    assert!(!changes.files[0].binary);
}

#[cfg(unix)]
#[tokio::test]
async fn an_untracked_file_that_cannot_be_read_is_listed_and_its_diff_says_why() {
    use std::os::unix::fs::PermissionsExt;
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    write(&dir, "locked.txt", "1\n2\n");
    let locked = dir.join("locked.txt");
    std::fs::set_permissions(&locked, std::fs::Permissions::from_mode(0o000)).unwrap();
    if std::fs::File::open(&locked).is_ok() {
        // Root reads it all the same.
        return;
    }

    assert_eq!(
        summary(&fixture.list(&dir).await),
        vec![("locked.txt", ChangeStatus::Untracked, 0, 0)]
    );
    let error = fixture
        .service
        .diff(dir.to_str().unwrap(), "locked.txt", None, None)
        .await
        .unwrap_err();
    assert!(
        matches!(&error, Error::Invalid(message) if message.contains("locked.txt")),
        "{error:?}"
    );
}

fn commit_all(dir: &Path, message: &str) {
    git(dir, &["add", "."]);
    git(dir, &["commit", "--quiet", "-m", message]);
}

fn head(dir: &Path) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["rev-parse", "HEAD"])
        .output()
        .unwrap();
    String::from_utf8(output.stdout).unwrap().trim().to_string()
}

#[tokio::test]
async fn a_branch_is_compared_with_where_it_left_the_default_branch() {
    let fixture = Fixture::new();
    let dir = fixture
        .repo(&[("a.txt", "one\n"), ("b.txt", "one\n")])
        .await;
    let start = head(&dir);
    git(&dir, &["checkout", "--quiet", "-b", "feature"]);
    write(&dir, "a.txt", "one\ntwo\n");
    write(&dir, "new.txt", "new\n");
    commit_all(&dir, "work");
    write(&dir, "a.txt", "one\ntwo\nthree\n");
    write(&dir, "loose.txt", "loose\n");
    // Work that main got since is not the branch's.
    git(&dir, &["stash", "--quiet"]);
    git(&dir, &["checkout", "--quiet", "main"]);
    write(&dir, "b.txt", "one\nmain\n");
    git(&dir, &["commit", "--quiet", "-am", "main goes on"]);
    git(&dir, &["checkout", "--quiet", "feature"]);
    git(&dir, &["stash", "pop", "--quiet"]);

    assert_eq!(
        summary(&fixture.list(&dir).await),
        vec![
            ("a.txt", ChangeStatus::Modified, 1, 0),
            ("loose.txt", ChangeStatus::Untracked, 1, 0),
        ]
    );
    assert_eq!(fixture.list(&dir).await.base, None);

    let branch = fixture.list_branch(&dir).await;
    assert_eq!(
        summary(&branch),
        vec![
            ("a.txt", ChangeStatus::Modified, 2, 0),
            ("loose.txt", ChangeStatus::Untracked, 1, 0),
            ("new.txt", ChangeStatus::Added, 1, 0),
        ]
    );
    let base = branch.base.expect("there is a main");
    assert_eq!(
        (base.name.as_str(), base.commit.as_str()),
        ("main", &*start)
    );

    let diff = fixture
        .service
        .diff(dir.to_str().unwrap(), "a.txt", None, Some(&base.commit))
        .await
        .unwrap();
    assert!(diff.diff.contains("+two\n+three\n"), "{}", diff.diff);
}

#[tokio::test]
async fn the_later_of_the_local_and_the_pushed_default_branch_is_the_base() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    let pushed = head(&dir);
    git(&dir, &["update-ref", "refs/remotes/origin/main", &pushed]);
    write(&dir, "a.txt", "one\ntwo\n");
    commit_all(&dir, "not pushed");
    let local = head(&dir);

    // The default branch itself: what was not pushed.
    let main = fixture.list_branch(&dir).await;
    assert_eq!(
        summary(&main),
        vec![("a.txt", ChangeStatus::Modified, 1, 0)]
    );
    assert_eq!(
        main.base.map(|base| (base.name, base.commit)),
        Some(("origin/main".to_string(), pushed.clone()))
    );

    // A branch made from the local one: main's own commit is not the branch's.
    git(&dir, &["checkout", "--quiet", "-b", "feature"]);
    let feature = fixture.list_branch(&dir).await;
    assert!(feature.files.is_empty());
    assert_eq!(
        feature.base.map(|base| (base.name, base.commit)),
        Some(("main".to_string(), local.clone()))
    );

    // The local one is behind.
    git(&dir, &["update-ref", "refs/remotes/origin/main", &local]);
    git(&dir, &["update-ref", "refs/heads/main", &pushed]);
    let feature = fixture.list_branch(&dir).await;
    assert_eq!(
        feature.base.map(|base| (base.name, base.commit)),
        Some(("main".to_string(), local))
    );
}

#[tokio::test]
async fn origin_says_which_branch_is_the_default() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    git(&dir, &["checkout", "--quiet", "-b", "develop"]);
    write(&dir, "a.txt", "one\ntwo\n");
    commit_all(&dir, "develop");
    let develop = head(&dir);
    git(
        &dir,
        &["update-ref", "refs/remotes/origin/develop", &develop],
    );
    git(
        &dir,
        &[
            "symbolic-ref",
            "refs/remotes/origin/HEAD",
            "refs/remotes/origin/develop",
        ],
    );
    git(&dir, &["checkout", "--quiet", "-b", "feature"]);
    let base = fixture.list_branch(&dir).await.base.unwrap();
    assert_eq!((base.name.as_str(), base.commit), ("develop", develop));
}

#[tokio::test]
async fn without_a_default_branch_only_uncommitted_work_is_listed() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    write(&dir, "a.txt", "two\n");
    // Main, never pushed.
    let main = fixture.list_branch(&dir).await;
    assert_eq!(main.base, None);
    assert_eq!(main.files.len(), 1);
    // No branch called main or master.
    git(&dir, &["branch", "--quiet", "-m", "trunk"]);
    assert_eq!(fixture.list_branch(&dir).await.base, None);
}

#[tokio::test]
async fn a_base_must_be_a_full_commit_id() {
    let fixture = Fixture::new();
    let dir = fixture.repo(&[("a.txt", "one\n")]).await;
    for base in ["main", "HEAD~1", "--output=/tmp/x", "abc123"] {
        let error = fixture
            .service
            .diff(dir.to_str().unwrap(), "a.txt", None, Some(base))
            .await
            .unwrap_err();
        assert!(matches!(error, Error::Invalid(_)), "{base}: {error}");
    }
    // A well-formed id of nothing is git's to refuse.
    let nothing = "0123456789012345678901234567890123456789";
    assert!(fixture
        .service
        .diff(dir.to_str().unwrap(), "a.txt", None, Some(nothing))
        .await
        .is_err());
}
