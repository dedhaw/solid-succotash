//! `/api/worktrees` end to end: real git repositories in a temp directory,
//! driven through the daemon's router.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;

use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use workspace_core::Core;
use workspace_protocol::worktrees::{Repo, RepoPulls, RepoWorktrees, Worktree};
use workspace_protocol::ApiError;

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
        ])
        .args(["-c", "commit.gpgsign=false"])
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
    root: PathBuf,
    core: Arc<Core>,
    app: Router,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        // Git reports canonical paths (`/private/var/...` on macOS).
        let root = tmp.path().canonicalize().unwrap();
        let core = Arc::new(Core::new(root.join("data")).unwrap());
        Self {
            app: workspace_daemon::app(core.clone(), None),
            core,
            root,
            _tmp: tmp,
        }
    }

    fn repo(&self, name: &str) -> PathBuf {
        let dir = self.root.join(name);
        std::fs::create_dir_all(&dir).unwrap();
        git(&dir, &["init", "--quiet", "--initial-branch=main"]);
        std::fs::write(dir.join("README.md"), "hello\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "--quiet", "-m", "first"]);
        dir
    }

    async fn send(&self, method: Method, uri: &str, body: Option<Value>) -> (StatusCode, Vec<u8>) {
        let request = Request::builder().method(method).uri(uri);
        let request = match body {
            Some(body) => request
                .header("content-type", "application/json")
                .body(Body::from(body.to_string())),
            None => request.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, bytes.to_vec())
    }

    async fn ok<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> T {
        let (status, bytes) = self.send(method, uri, body).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{uri}: {}",
            String::from_utf8_lossy(&bytes)
        );
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn fails(
        &self,
        method: Method,
        uri: &str,
        body: Option<Value>,
        status: StatusCode,
    ) -> ApiError {
        let (actual, bytes) = self.send(method, uri, body).await;
        assert_eq!(actual, status, "{uri}: {}", String::from_utf8_lossy(&bytes));
        serde_json::from_slice(&bytes).expect("errors are JSON ApiError bodies")
    }

    async fn add_repo(&self, dir: &Path) -> Repo {
        self.ok(
            Method::POST,
            "/api/worktrees/repos",
            Some(json!({ "path": dir })),
        )
        .await
    }
}

/// The next `worktrees` event of `kind`. The limit only stops a test that
/// will never get one, so it is far longer than a busy machine needs.
async fn next_event(
    events: &mut tokio::sync::broadcast::Receiver<workspace_protocol::Event>,
    kind: &str,
) -> workspace_protocol::Event {
    tokio::time::timeout(std::time::Duration::from_secs(60), async {
        loop {
            let event = events.recv().await.expect("the bus stays open");
            if event.topic == "worktrees" && event.kind == kind {
                return event;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("a worktrees/{kind} event"))
}

/// Percent-encodes a query value: paths contain `/` and may contain spaces.
fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (byte as char).to_string()
            }
            other => format!("%{other:02X}"),
        })
        .collect()
}

#[tokio::test]
async fn repos_can_be_added_listed_and_removed() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");

    let empty: Vec<Repo> = fx.ok(Method::GET, "/api/worktrees/repos", None).await;
    assert!(empty.is_empty());
    let none: Vec<RepoWorktrees> = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert!(none.is_empty());

    let repo = fx.add_repo(&dir).await;
    assert_eq!(repo.name, "alpha");
    assert_eq!(repo.path, dir.to_str().unwrap());

    let listed: Vec<Repo> = fx.ok(Method::GET, "/api/worktrees/repos", None).await;
    assert_eq!(listed, vec![repo.clone()]);

    let (status, body) = fx
        .send(
            Method::DELETE,
            &format!("/api/worktrees/repos/{}", repo.id),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(body.is_empty());
    let listed: Vec<Repo> = fx.ok(Method::GET, "/api/worktrees/repos", None).await;
    assert!(listed.is_empty());
    assert!(dir.is_dir(), "forgetting a repository deletes nothing");

    let error = fx
        .fails(
            Method::DELETE,
            &format!("/api/worktrees/repos/{}", repo.id),
            None,
            StatusCode::NOT_FOUND,
        )
        .await;
    assert_eq!(error.code, "not_found");
}

#[tokio::test]
async fn worktrees_are_created_listed_and_removed() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let repo = fx.add_repo(&dir).await;
    let mut events = fx.core.ctx.events.subscribe();

    let created: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "feat/login" })),
        )
        .await;
    assert_eq!(created.branch.as_deref(), Some("feat/login"));
    assert_eq!(
        created.path,
        fx.root.join("alpha-feat-login").to_str().unwrap()
    );
    assert!(!created.main);
    assert!(Path::new(&created.path).join("README.md").is_file());

    let event = events.try_recv().unwrap();
    assert_eq!(
        (event.topic.as_str(), event.kind.as_str()),
        ("worktrees", "created")
    );
    assert_eq!(event.payload["path"], created.path);
    assert_eq!(event.payload["origin"], "app");
    let event = events.try_recv().unwrap();
    assert_eq!(
        (event.topic.as_str(), event.kind.as_str()),
        ("worktrees", "changed")
    );
    assert_eq!(event.payload, json!({ "repo": repo.path }));

    let all: Vec<RepoWorktrees> = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].repo, repo);
    assert_eq!(all[0].error, None);
    assert_eq!(all[0].worktrees.len(), 2);
    assert!(all[0].worktrees[0].main);
    assert_eq!(all[0].worktrees[0].branch.as_deref(), Some("main"));
    assert_eq!(all[0].worktrees[1], created);

    let one: Vec<RepoWorktrees> = fx
        .ok(
            Method::GET,
            &format!("/api/worktrees?repo={}", repo.id),
            None,
        )
        .await;
    assert_eq!(one, all);

    let uri = format!(
        "/api/worktrees?repo={}&path={}",
        repo.id,
        encode(&created.path)
    );
    let (status, _) = fx.send(Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!Path::new(&created.path).exists());
    let event = events.try_recv().unwrap();
    assert_eq!(event.kind, "removed");
    assert_eq!(event.payload["path"], created.path);
    assert_eq!(events.try_recv().unwrap().kind, "changed");

    let error = fx
        .fails(Method::DELETE, &uri, None, StatusCode::NOT_FOUND)
        .await;
    assert_eq!(error.code, "not_found");
}

#[tokio::test]
async fn removing_a_dirty_worktree_is_refused_until_forced() {
    let fx = Fixture::new();
    let repo = fx.add_repo(&fx.repo("alpha")).await;
    let created: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "wip" })),
        )
        .await;
    std::fs::write(Path::new(&created.path).join("notes.txt"), "wip\n").unwrap();

    let listed: Vec<RepoWorktrees> = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert!(listed[0].worktrees[1].dirty);
    // Without the look for changes: the same list, and nothing says dirty.
    let quick: Vec<RepoWorktrees> = fx.ok(Method::GET, "/api/worktrees?dirty=false", None).await;
    assert!(!quick[0].worktrees[1].dirty);
    let mut same = listed.clone();
    same[0].worktrees[1].dirty = false;
    assert_eq!(quick, same);
    let asked: Vec<RepoWorktrees> = fx.ok(Method::GET, "/api/worktrees?dirty=true", None).await;
    assert_eq!(asked, listed);

    let uri = format!(
        "/api/worktrees?repo={}&path={}",
        repo.id,
        encode(&created.path)
    );
    let error = fx
        .fails(Method::DELETE, &uri, None, StatusCode::BAD_REQUEST)
        .await;
    assert_eq!(error.code, "invalid");
    assert!(
        error.message.contains("modified or untracked files"),
        "{}",
        error.message
    );
    assert!(Path::new(&created.path).is_dir());

    let (status, _) = fx
        .send(Method::DELETE, &format!("{uri}&force=true"), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!Path::new(&created.path).exists());
}

#[tokio::test]
async fn mistakes_and_git_refusals_are_readable_invalid_errors() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let repo = fx.add_repo(&dir).await;
    let plain = fx.root.join("plain");
    std::fs::create_dir_all(&plain).unwrap();

    let bad = StatusCode::BAD_REQUEST;

    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees/repos",
            Some(json!({ "path": plain })),
            bad,
        )
        .await;
    assert_eq!(error.code, "invalid");
    assert!(
        error.message.contains("is not a git repository"),
        "{}",
        error.message
    );

    // A body that does not parse, and one missing a field.
    let error = fx
        .fails(Method::POST, "/api/worktrees/repos", Some(json!({})), bad)
        .await;
    assert_eq!(error.code, "invalid");
    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id })),
            bad,
        )
        .await;
    assert_eq!(error.code, "invalid");

    // Git's own refusal: `main` is already checked out in the main worktree.
    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "main" })),
            bad,
        )
        .await;
    assert_eq!(error.code, "invalid");
    assert!(error.message.contains("already"), "{}", error.message);
    assert!(!error.message.contains("fatal:"), "{}", error.message);

    // An option smuggled in as a branch name never reaches git.
    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "--force" })),
            bad,
        )
        .await;
    assert!(error.message.contains("cannot start with '-'"));

    // The main worktree is never removed, even with force.
    let uri = format!(
        "/api/worktrees?repo={}&path={}&force=true",
        repo.id,
        encode(dir.to_str().unwrap())
    );
    let error = fx.fails(Method::DELETE, &uri, None, bad).await;
    assert!(error.message.contains("main worktree"), "{}", error.message);
    assert!(dir.join("README.md").is_file());

    // A removal with no path at all.
    let error = fx
        .fails(
            Method::DELETE,
            &format!("/api/worktrees?repo={}", repo.id),
            None,
            bad,
        )
        .await;
    assert_eq!(error.code, "invalid");

    let error = fx
        .fails(
            Method::GET,
            "/api/worktrees?repo=nope",
            None,
            StatusCode::NOT_FOUND,
        )
        .await;
    assert_eq!(error.code, "not_found");
    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": "nope", "branch": "x" })),
            StatusCode::NOT_FOUND,
        )
        .await;
    assert_eq!(error.code, "not_found");
}

#[tokio::test]
async fn a_branch_only_the_remote_has_is_checked_out_and_tracked() {
    let fx = Fixture::new();
    let origin = fx.repo("origin");
    git(&origin, &["checkout", "--quiet", "-b", "shared"]);
    std::fs::write(origin.join("remote.txt"), "only on the remote\n").unwrap();
    git(&origin, &["add", "."]);
    git(&origin, &["commit", "--quiet", "-m", "remote work"]);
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
    let repo = fx.add_repo(&clone).await;

    let created: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "shared" })),
        )
        .await;

    assert_eq!(created.branch.as_deref(), Some("shared"));
    // The remote's commit is checked out, not a new branch from main.
    assert!(Path::new(&created.path).join("remote.txt").is_file());
    let config = std::fs::read_to_string(clone.join(".git/config")).unwrap();
    assert!(
        config.contains("[branch \"shared\"]") && config.contains("merge = refs/heads/shared"),
        "the new branch tracks origin/shared: {config}"
    );
}

#[tokio::test]
async fn a_tilde_path_means_the_daemon_users_home_directory() {
    let fx = Fixture::new();
    let name = "workspace-test-missing-3f9c1d7e";

    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees/repos",
            Some(json!({ "path": format!("~/{name}") })),
            StatusCode::BAD_REQUEST,
        )
        .await;
    // Expanded and then looked for, rather than refused as "not absolute".
    assert!(
        error.message.contains(name) && error.message.contains("is not a directory"),
        "{}",
        error.message
    );
    assert!(!error.message.contains('~'), "{}", error.message);

    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees/repos",
            Some(json!({ "path": "~someone/code" })),
            StatusCode::BAD_REQUEST,
        )
        .await;
    assert!(
        error.message.contains("another user's"),
        "{}",
        error.message
    );
}

#[tokio::test]
async fn worktree_routes_require_the_token() {
    let fx = Fixture::new();
    let app = workspace_daemon::app(fx.core.clone(), Some("secret".into()));

    let denied = Request::post("/api/worktrees/repos")
        .header("content-type", "application/json")
        .body(Body::from(json!({ "path": fx.root }).to_string()))
        .unwrap();
    assert_eq!(
        app.clone().oneshot(denied).await.unwrap().status(),
        StatusCode::UNAUTHORIZED
    );

    let allowed = Request::get("/api/worktrees/repos")
        .header("authorization", "Bearer secret")
        .body(Body::empty())
        .unwrap();
    assert_eq!(app.oneshot(allowed).await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn worktrees_made_through_the_api_and_outside_it_are_both_announced() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let repo = fx.add_repo(&dir).await;
    let mut events = fx.core.ctx.events.subscribe();

    let made: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "from-app" })),
        )
        .await;
    let created = next_event(&mut events, "created").await;
    assert_eq!(
        created.payload,
        json!({
            "repo": repo.path,
            "repo_id": repo.id,
            "path": made.path,
            "branch": "from-app",
            "origin": "app",
            "shown": true,
            "worktrees": [dir, made.path],
        })
    );

    // What an agent does in its terminal.
    let outside = fx.root.join("outside");
    git(
        &dir,
        &[
            "worktree",
            "add",
            "-b",
            "from-agent",
            outside.to_str().unwrap(),
        ],
    );
    let created = next_event(&mut events, "created").await;
    assert_eq!(
        created.payload,
        json!({
            "repo": repo.path,
            "repo_id": repo.id,
            "path": outside,
            "branch": "from-agent",
            "origin": "external",
            "shown": false,
            "worktrees": [dir, made.path, outside],
        })
    );
    assert_eq!(
        next_event(&mut events, "changed").await.payload,
        json!({ "repo": repo.path })
    );
}

#[tokio::test]
#[ignore = "slow"]
async fn worktrees_removed_through_the_api_and_outside_it_are_both_announced() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let repo = fx.add_repo(&dir).await;
    let made: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "from-app" })),
        )
        .await;
    let outside = fx.root.join("outside");
    git(
        &dir,
        &["worktree", "add", "--detach", outside.to_str().unwrap()],
    );
    let mut events = fx.core.ctx.events.subscribe();
    assert_eq!(
        next_event(&mut events, "created").await.payload["path"],
        json!(outside)
    );

    let (status, _) = fx
        .send(
            Method::DELETE,
            &format!(
                "/api/worktrees?repo={}&path={}",
                repo.id,
                encode(&made.path)
            ),
            None,
        )
        .await;
    assert!(status.is_success(), "{status}");
    assert_eq!(
        next_event(&mut events, "removed").await.payload,
        json!({ "repo": repo.path, "repo_id": repo.id, "path": made.path })
    );

    git(&dir, &["worktree", "remove", outside.to_str().unwrap()]);
    assert_eq!(
        next_event(&mut events, "removed").await.payload,
        json!({ "repo": repo.path, "repo_id": repo.id, "path": outside })
    );
}

#[tokio::test]
async fn pull_requests_answer_per_repository_and_never_fail_for_want_of_github() {
    let fx = Fixture::new();

    let none: Vec<RepoPulls> = fx.ok(Method::GET, "/api/worktrees/pulls", None).await;
    assert!(none.is_empty());

    let error = fx
        .fails(
            Method::GET,
            "/api/worktrees/pulls?repo=nope",
            None,
            StatusCode::NOT_FOUND,
        )
        .await;
    assert_eq!(error.code, "not_found");
    let error = fx
        .fails(
            Method::GET,
            "/api/worktrees/pulls?fresh=perhaps",
            None,
            StatusCode::BAD_REQUEST,
        )
        .await;
    assert_eq!(error.code, "invalid");

    // No worktree is on a branch, so there is nothing to ask gh about and it
    // is not run: this answer is the same on any machine.
    let dir = fx.repo("alpha");
    git(&dir, &["checkout", "--quiet", "--detach"]);
    let repo = fx.add_repo(&dir).await;
    let (status, bytes) = fx
        .send(
            Method::GET,
            &format!("/api/worktrees/pulls?repo={}&fresh=true", repo.id),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&bytes).unwrap(),
        json!([{ "repo": repo.id, "pulls": [], "unavailable": null }])
    );

    // On a branch, but with no remote. Whatever this machine has (no gh, gh
    // signed out, gh signed in) the lookup ends before anything is sent to
    // GitHub: gh finds the repository to ask about from the git remotes, and
    // there are none. The reason differs; that there is one does not.
    git(&dir, &["checkout", "--quiet", "main"]);
    let all: Vec<RepoPulls> = fx.ok(Method::GET, "/api/worktrees/pulls", None).await;
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].repo, repo.id);
    assert!(all[0].pulls.is_empty());
    let reason = all[0].unavailable.as_deref().expect("a reason");
    assert!(!reason.is_empty() && !reason.contains('\n'), "{reason:?}");

    // Reading one pull request's checks and comments does fail, with why.
    for what in ["failures", "comments"] {
        let route = format!("/api/worktrees/pulls/{what}");
        let error = fx
            .fails(
                Method::GET,
                &format!("{route}?path={}", dir.display()),
                None,
                StatusCode::BAD_GATEWAY,
            )
            .await;
        assert_eq!((&*error.code, &*error.message), ("unavailable", reason));
        let error = fx
            .fails(
                Method::GET,
                &format!("{route}?path=/nowhere"),
                None,
                StatusCode::NOT_FOUND,
            )
            .await;
        assert_eq!(error.code, "not_found");
        let error = fx
            .fails(Method::GET, &route, None, StatusCode::BAD_REQUEST)
            .await;
        assert_eq!(error.code, "invalid");
    }
}

#[tokio::test]
async fn worktrees_made_outside_the_app_are_listed_but_not_shown_until_asked() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let repo = fx.add_repo(&dir).await;
    let outside = fx.root.join("outside");
    git(
        &dir,
        &["worktree", "add", "-b", "theirs", outside.to_str().unwrap()],
    );
    let made: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "mine" })),
        )
        .await;
    assert!(made.shown);

    let shown = |listed: Vec<RepoWorktrees>| -> Vec<(String, bool)> {
        let worktrees = listed.into_iter().next().unwrap().worktrees;
        worktrees
            .into_iter()
            .map(|worktree| {
                let name = Path::new(&worktree.path).file_name().unwrap();
                (name.to_str().unwrap().to_string(), worktree.shown)
            })
            .collect()
    };
    let flags = |list: &[(&str, bool)]| -> Vec<(String, bool)> {
        list.iter()
            .map(|(name, shown)| (name.to_string(), *shown))
            .collect()
    };
    let listed = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert_eq!(
        shown(listed),
        flags(&[("alpha", true), ("alpha-mine", true), ("outside", false)])
    );

    let mut events = fx.core.ctx.events.subscribe();
    let now: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees/show",
            Some(json!({ "path": outside })),
        )
        .await;
    assert_eq!(
        (now.path.as_str(), now.shown),
        (outside.to_str().unwrap(), true)
    );
    let changed = next_event(&mut events, "changed").await;
    assert_eq!(changed.payload, json!({ "repo": repo.path }));
    let listed = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert_eq!(
        shown(listed),
        flags(&[("alpha", true), ("alpha-mine", true), ("outside", true)])
    );

    let now: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees/hide",
            Some(json!({ "path": made.path })),
        )
        .await;
    assert!(!now.shown);
    let listed = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert_eq!(
        shown(listed),
        flags(&[("alpha", true), ("alpha-mine", false), ("outside", true)])
    );

    // A main worktree is always shown; anything else is not a worktree.
    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees/hide",
            Some(json!({ "path": dir })),
            StatusCode::BAD_REQUEST,
        )
        .await;
    assert_eq!(error.code, "invalid");
    for route in ["/api/worktrees/show", "/api/worktrees/hide"] {
        let error = fx
            .fails(
                Method::POST,
                route,
                Some(json!({ "path": fx.root.join("nowhere") })),
                StatusCode::NOT_FOUND,
            )
            .await;
        assert_eq!(error.code, "not_found");
        fx.fails(
            Method::POST,
            route,
            Some(json!({})),
            StatusCode::BAD_REQUEST,
        )
        .await;
    }
}

#[tokio::test]
async fn workspaces_group_worktrees_and_can_be_moved_between_and_renamed() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let repo = fx.add_repo(&dir).await;
    let a: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "a" })),
        )
        .await;
    let workspace = a
        .workspace
        .clone()
        .expect("a shown worktree has a workspace");
    assert!(workspace.starts_with("ws_"), "{workspace}");
    let b: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "b", "workspace": workspace })),
        )
        .await;
    assert_eq!(b.workspace.as_deref(), Some(workspace.as_str()));

    // On the wire: main first, then the others; each shown worktree names
    // its workspace.
    let (status, bytes) = fx.send(Method::GET, "/api/worktrees", None).await;
    assert_eq!(status, StatusCode::OK);
    let listed: Value = serde_json::from_slice(&bytes).unwrap();
    let main = format!("main:{}", repo.id);
    assert_eq!(
        listed[0]["workspaces"],
        json!([
            { "id": main, "name": null, "worktrees": [dir], "created_ms": 0 },
            {
                "id": workspace,
                "name": null,
                "worktrees": [a.path, b.path],
                "created_ms": listed[0]["workspaces"][1]["created_ms"],
            },
        ])
    );
    assert!(listed[0]["workspaces"][1]["created_ms"].as_u64().unwrap() > 0);
    assert_eq!(listed[0]["worktrees"][0]["workspace"], json!(main));
    assert_eq!(listed[0]["worktrees"][1]["workspace"], json!(workspace));

    // Split b out, then move it back.
    let mut events = fx.core.ctx.events.subscribe();
    let split: Value = fx
        .ok(
            Method::POST,
            "/api/workspaces/move",
            Some(json!({ "repo": repo.id, "path": b.path, "workspace": null })),
        )
        .await;
    assert_ne!(split["id"], json!(workspace));
    assert_eq!(split["worktrees"], json!([b.path]));
    let changed = next_event(&mut events, "changed").await;
    assert_eq!(changed.payload, json!({ "repo": repo.path }));
    let back: Value = fx
        .ok(
            Method::POST,
            "/api/workspaces/move",
            Some(json!({ "repo": repo.id, "path": b.path, "workspace": workspace })),
        )
        .await;
    assert_eq!(back["worktrees"], json!([a.path, b.path]));
    let listed: Vec<RepoWorktrees> = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert_eq!(listed[0].workspaces.len(), 2, "the split-off one is gone");

    // Renamed, and back to the branch.
    let named: Value = fx
        .ok(
            Method::PATCH,
            &format!("/api/workspaces/{workspace}"),
            Some(json!({ "name": "Auth" })),
        )
        .await;
    assert_eq!(named["name"], "Auth");
    next_event(&mut events, "changed").await;
    let unnamed: Value = fx
        .ok(
            Method::PATCH,
            &format!("/api/workspaces/{workspace}"),
            Some(json!({ "name": null })),
        )
        .await;
    assert_eq!(unnamed["name"], Value::Null);

    // Main stays main.
    for body in [
        json!({ "repo": repo.id, "path": dir, "workspace": null }),
        json!({ "repo": repo.id, "path": a.path, "workspace": main }),
    ] {
        let error = fx
            .fails(
                Method::POST,
                "/api/workspaces/move",
                Some(body),
                StatusCode::BAD_REQUEST,
            )
            .await;
        assert_eq!(error.code, "invalid");
    }
    let error = fx
        .fails(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "c", "workspace": main })),
            StatusCode::BAD_REQUEST,
        )
        .await;
    assert_eq!(error.code, "invalid");
    for (method, uri, body) in [
        (
            Method::POST,
            "/api/workspaces/move".to_string(),
            json!({ "repo": repo.id, "path": a.path, "workspace": "ws_nope" }),
        ),
        (
            Method::PATCH,
            "/api/workspaces/ws_nope".to_string(),
            json!({ "name": "x" }),
        ),
        (
            Method::POST,
            "/api/worktrees".to_string(),
            json!({ "repo": repo.id, "branch": "c", "workspace": "ws_nope" }),
        ),
    ] {
        let error = fx
            .fails(method, &uri, Some(body), StatusCode::NOT_FOUND)
            .await;
        assert_eq!(error.code, "not_found", "{uri}");
    }

    // Removing a worktree takes it out of its workspace.
    let (status, _) = fx
        .send(
            Method::DELETE,
            &format!("/api/worktrees?repo={}&path={}", repo.id, encode(&a.path)),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let listed: Vec<RepoWorktrees> = fx.ok(Method::GET, "/api/worktrees", None).await;
    assert_eq!(
        listed[0].workspaces[1].worktrees,
        std::slice::from_ref(&b.path)
    );
}

#[tokio::test]
async fn setup_is_read_and_changed_per_repository() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    std::fs::write(dir.join(".gitignore"), ".env\n").unwrap();
    git(&dir, &["add", ".gitignore"]);
    git(&dir, &["commit", "--quiet", "-m", "ignore"]);
    std::fs::write(dir.join(".env"), "KEY=1").unwrap();
    let repo = fx.add_repo(&dir).await;
    let uri = format!("/api/worktrees/repos/{}/setup", repo.id);

    let before: Value = fx.ok(Method::GET, &uri, None).await;
    assert_eq!(
        before,
        json!({
            "copy": "", "include": null, "command": "", "script": null,
            "script_approved": false, "matches": [], "matches_total": 0, "problems": []
        })
    );
    let after: Value = fx
        .ok(Method::PATCH, &uri, Some(json!({ "copy": ".env" })))
        .await;
    assert_eq!(after["matches"], json!([{ "path": ".env", "dir": false }]));
    // Leaving a setting out leaves it as it is.
    let same: Value = fx.ok(Method::PATCH, &uri, Some(json!({}))).await;
    assert_eq!(same, after);

    let made: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "feature" })),
        )
        .await;
    let copy = std::fs::read_to_string(Path::new(&made.path).join(".env")).unwrap();
    assert_eq!(copy, "KEY=1");

    let long = json!({ "copy": "x".repeat(70_000) });
    fx.fails(Method::PATCH, &uri, Some(long), StatusCode::BAD_REQUEST)
        .await;
    fx.fails(
        Method::GET,
        "/api/worktrees/repos/nope/setup",
        None,
        StatusCode::NOT_FOUND,
    )
    .await;
}

/// The next word on how a setup command stands.
async fn next_setup(
    events: &mut tokio::sync::broadcast::Receiver<workspace_protocol::Event>,
) -> Value {
    next_event(events, "setup").await.payload["setup"].clone()
}

#[cfg(unix)]
#[tokio::test]
#[ignore = "slow"]
async fn a_repositorys_setup_command_runs_in_a_terminal_once_approved() {
    let fx = Fixture::new();
    let dir = fx.repo("alpha");
    let script = "echo made > made.txt\nfalse\necho never > never.txt\n";
    std::fs::write(dir.join(".worktreesetup"), script).unwrap();
    let repo = fx.add_repo(&dir).await;
    let mut events = fx.core.ctx.events.subscribe();
    let made: Worktree = fx
        .ok(
            Method::POST,
            "/api/worktrees",
            Some(json!({ "repo": repo.id, "branch": "feature" })),
        )
        .await;
    assert_eq!(next_setup(&mut events).await["state"], "waiting");
    let made = Path::new(&made.path);
    assert!(!made.join("made.txt").exists());

    let run = "/api/worktrees/setup/run";
    let started: Value = fx
        .ok(
            Method::POST,
            run,
            Some(json!({ "path": made, "approve": script })),
        )
        .await;
    assert_eq!(started["state"], "running");
    assert_eq!(next_setup(&mut events).await["state"], "running");
    // It stops at the line that fails.
    let ended = next_setup(&mut events).await;
    assert_eq!(
        (&ended["state"], &ended["exit_code"]),
        (&json!("failed"), &json!(1))
    );
    assert!(made.join("made.txt").exists() && !made.join("never.txt").exists());
    let terminals = fx.core.terminal.list();
    assert_eq!(terminals.len(), 1);
    assert_eq!(terminals[0].id, ended["terminal_id"]);
    assert_eq!(terminals[0].title, "Setup: alpha-feature");

    // Again, in the terminal it had.
    let again: Value = fx
        .ok(Method::POST, run, Some(json!({ "path": made })))
        .await;
    assert_eq!(again["terminal_id"], ended["terminal_id"]);
    assert_eq!(next_setup(&mut events).await["state"], "running");
    assert_eq!(next_setup(&mut events).await["state"], "failed");
    let (status, _) = fx
        .send(
            Method::POST,
            "/api/worktrees/setup/dismiss",
            Some(json!({ "path": made })),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    // One that still runs ends with its worktree.
    let uri = format!("/api/worktrees/repos/{}/setup", repo.id);
    let sleeps = json!({ "command": "exec sleep 600" });
    let _: Value = fx.ok(Method::PATCH, &uri, Some(sleeps)).await;
    let started: Value = fx
        .ok(Method::POST, run, Some(json!({ "path": made })))
        .await;
    assert_eq!(started["state"], "running");
    let terminal = started["terminal_id"].as_str().unwrap();
    let running = || fx.core.terminal.get(terminal).unwrap().running;
    assert!(running());
    let uri = format!(
        "/api/worktrees?repo={}&path={}&force=true",
        repo.id,
        made.display()
    );
    let (status, _) = fx.send(Method::DELETE, &uri, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    tokio::time::timeout(std::time::Duration::from_secs(60), async {
        while running() {
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("the command ends with its worktree");
}

#[tokio::test]
async fn the_repositories_open_in_the_app_are_kept_and_told() {
    let f = Fixture::new();
    let uri = "/api/worktrees/open";
    let none: Value = f.ok(Method::GET, uri, None).await;
    assert_eq!(none, json!({ "paths": null }));

    let api = f.repo("api");
    let web = f.repo("web");
    for path in [&api, &web] {
        let _: Repo = f
            .ok(
                Method::POST,
                "/api/worktrees/repos",
                Some(json!({ "path": path })),
            )
            .await;
    }
    // Known to the daemon is not open.
    let none: Value = f.ok(Method::GET, uri, None).await;
    assert_eq!(none, json!({ "paths": null }));

    let _: Value = f
        .ok(Method::PATCH, uri, Some(json!({ "opened": [&api] })))
        .await;
    let _: Value = f
        .ok(Method::PATCH, uri, Some(json!({ "opened": [&web] })))
        .await;
    let both: Value = f.ok(Method::GET, uri, None).await;
    assert_eq!(both, json!({ "paths": [&web, &api] }));

    let left: Value = f
        .ok(Method::PATCH, uri, Some(json!({ "closed": [&web] })))
        .await;
    assert_eq!(left, json!({ "paths": [&api] }));

    // Another daemon on the same data still knows.
    let again = Arc::new(Core::new(f.root.join("data")).unwrap());
    assert_eq!(
        again.worktrees.open_repos(),
        Some(vec![api.to_string_lossy().into_owned()])
    );

    let (status, _) = f
        .send(Method::PATCH, uri, Some(json!({ "opened": "api" })))
        .await;
    assert!(status.is_client_error());
}
