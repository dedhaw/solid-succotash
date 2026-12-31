//! `/api/changes` end to end: real git repositories in a temp directory,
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
use workspace_protocol::changes::{ChangeStatus, Changes, FileDiff};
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
    app: Router,
}

impl Fixture {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        // Git reports canonical paths (`/private/var/...` on macOS).
        let root = tmp.path().canonicalize().unwrap();
        let core = Arc::new(Core::new(root.join("data")).unwrap());
        Self {
            app: workspace_daemon::app(core, None),
            root,
            _tmp: tmp,
        }
    }

    /// A repository with one commit. Registered unless `register` is false.
    async fn repo(&self, name: &str, register: bool) -> PathBuf {
        let dir = self.root.join(name);
        std::fs::create_dir_all(dir.join("app")).unwrap();
        git(&dir, &["init", "--quiet", "--initial-branch=main"]);
        std::fs::write(dir.join("app/page.tsx"), "a\nb\nc\n").unwrap();
        std::fs::write(dir.join("package.json"), "{}\n").unwrap();
        git(&dir, &["add", "."]);
        git(&dir, &["commit", "--quiet", "-m", "first"]);
        if register {
            let (status, _) = self
                .send(
                    Method::POST,
                    "/api/worktrees/repos",
                    Some(json!({ "path": dir })),
                )
                .await;
            assert_eq!(status, StatusCode::OK);
        }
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

    async fn ok<T: serde::de::DeserializeOwned>(&self, uri: &str) -> T {
        let (status, bytes) = self.send(Method::GET, uri, None).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{uri}: {}",
            String::from_utf8_lossy(&bytes)
        );
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn fails(&self, uri: &str, status: StatusCode) -> ApiError {
        let (actual, bytes) = self.send(Method::GET, uri, None).await;
        assert_eq!(actual, status, "{uri}: {}", String::from_utf8_lossy(&bytes));
        serde_json::from_slice(&bytes).expect("errors are JSON ApiError bodies")
    }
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

fn list_uri(worktree: &Path) -> String {
    format!(
        "/api/changes?worktree={}",
        encode(worktree.to_str().unwrap())
    )
}

fn diff_uri(worktree: &Path, path: &str) -> String {
    format!(
        "/api/changes/diff?worktree={}&path={}",
        encode(worktree.to_str().unwrap()),
        encode(path)
    )
}

#[tokio::test]
async fn changes_lists_files_with_counts_and_totals() {
    let fixture = Fixture::new();
    let dir = fixture.repo("store front", true).await;
    std::fs::write(dir.join("app/page.tsx"), "a\nB\nc\nd\n").unwrap();
    std::fs::create_dir_all(dir.join("components/cart")).unwrap();
    std::fs::write(dir.join("components/cart/totals.tsx"), "1\n2\n3\n").unwrap();
    std::fs::remove_file(dir.join("package.json")).unwrap();

    let (status, bytes) = fixture.send(Method::GET, &list_uri(&dir), None).await;
    assert_eq!(status, StatusCode::OK);
    // The exact wire shape the TypeScript client mirrors.
    let wire: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(
        wire,
        json!({
            "worktree": dir,
            "files": [
                { "path": "app/page.tsx", "old_path": null, "status": "modified",
                  "added": 2, "removed": 1, "binary": false },
                { "path": "components/cart/totals.tsx", "old_path": null, "status": "untracked",
                  "added": 3, "removed": 0, "binary": false },
                { "path": "package.json", "old_path": null, "status": "deleted",
                  "added": 0, "removed": 1, "binary": false },
            ],
            "totals": { "files": 3, "added": 5, "removed": 2 },
            "truncated": false,
        })
    );

    let changes: Changes = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(changes.files[1].status, ChangeStatus::Untracked);
}

#[tokio::test]
async fn diff_returns_the_unified_diff_of_one_file() {
    let fixture = Fixture::new();
    let dir = fixture.repo("repo", true).await;
    std::fs::write(dir.join("app/page.tsx"), "a\nB\nc\n").unwrap();

    let diff: FileDiff = fixture.ok(&diff_uri(&dir, "app/page.tsx")).await;
    assert_eq!(diff.path, "app/page.tsx");
    assert!(diff.diff.contains("\n-b\n+B\n"), "{}", diff.diff);
    assert!(!diff.binary && !diff.truncated);

    let unchanged: FileDiff = fixture.ok(&diff_uri(&dir, "package.json")).await;
    assert_eq!(unchanged.diff, "");
}

#[tokio::test]
async fn a_renamed_file_can_be_diffed_with_its_old_path() {
    let fixture = Fixture::new();
    let dir = fixture.repo("repo", true).await;
    git(&dir, &["mv", "app/page.tsx", "app/home.tsx"]);

    let changes: Changes = fixture.ok(&list_uri(&dir)).await;
    assert_eq!(changes.files.len(), 1);
    assert_eq!(changes.files[0].status, ChangeStatus::Renamed);
    assert_eq!(changes.files[0].old_path.as_deref(), Some("app/page.tsx"));

    let uri = format!(
        "{}&old_path={}",
        diff_uri(&dir, "app/home.tsx"),
        encode("app/page.tsx")
    );
    let diff: FileDiff = fixture.ok(&uri).await;
    assert!(
        diff.diff.contains("rename from app/page.tsx"),
        "{}",
        diff.diff
    );
}

#[tokio::test]
async fn directories_that_are_not_registered_worktrees_are_not_found() {
    let fixture = Fixture::new();
    let registered = fixture.repo("repo", true).await;
    let stranger = fixture.repo("stranger", false).await;

    for dir in [stranger, registered.join("app"), fixture.root.join("nope")] {
        for uri in [list_uri(&dir), diff_uri(&dir, "app/page.tsx")] {
            let error = fixture.fails(&uri, StatusCode::NOT_FOUND).await;
            assert_eq!(error.code, "not_found");
            assert!(
                error
                    .message
                    .contains("not a worktree of a registered repository"),
                "{}",
                error.message
            );
        }
    }
}

#[tokio::test]
async fn bad_requests_are_invalid_json_errors() {
    let fixture = Fixture::new();
    let dir = fixture.repo("repo", true).await;

    for uri in [
        "/api/changes".to_string(),
        "/api/changes?worktree=relative".to_string(),
        "/api/changes/diff?worktree=%2Ftmp".to_string(),
        diff_uri(&dir, "../outside.txt"),
        diff_uri(&dir, "/etc/hosts"),
    ] {
        let error = fixture.fails(&uri, StatusCode::BAD_REQUEST).await;
        assert_eq!(error.code, "invalid", "{uri}");
    }
}

#[tokio::test]
async fn a_whole_branch_is_listed_with_its_base_and_diffed_against_it() {
    let fixture = Fixture::new();
    let dir = fixture.repo("shop", true).await;
    git(&dir, &["checkout", "--quiet", "-b", "feature"]);
    std::fs::write(dir.join("package.json"), "{ }\n").unwrap();
    git(&dir, &["commit", "--quiet", "-am", "work"]);
    let worktree = dir.to_str().unwrap();

    let head: Value = fixture
        .ok(&format!("/api/changes?worktree={worktree}"))
        .await;
    assert_eq!(head["files"], json!([]));
    assert!(head.get("base").is_none(), "{head}");

    let branch: Changes = fixture
        .ok(&format!("/api/changes?worktree={worktree}&against=branch"))
        .await;
    assert_eq!(branch.files.len(), 1);
    let base = branch.base.unwrap();
    assert_eq!(base.name, "main");
    let diff: FileDiff = fixture
        .ok(&format!(
            "/api/changes/diff?worktree={worktree}&path=package.json&base={}",
            base.commit
        ))
        .await;
    assert!(diff.diff.contains("-{}\n+{ }\n"), "{}", diff.diff);

    let error = fixture
        .fails(
            &format!("/api/changes/diff?worktree={worktree}&path=package.json&base=main"),
            StatusCode::BAD_REQUEST,
        )
        .await;
    assert_eq!(error.code, "invalid");
}
