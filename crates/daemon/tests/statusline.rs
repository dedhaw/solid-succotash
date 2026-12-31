//! `/api/statusline` end to end: a temporary git repository, Claude Code
//! settings in a temporary "home", and a shell one-liner standing in for the
//! status line. This machine's real settings are never read or run.

use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use workspace_core::{statusline, Core};
use workspace_protocol::statusline::{Reason, Source, StatusLine};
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
    /// A registered repository the fake Claude Code state trusts.
    repo: PathBuf,
    app: Router,
}

impl Fixture {
    async fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        // Git reports canonical paths (`/private/var/...` on macOS).
        let root = tmp.path().canonicalize().unwrap();
        let mut core = Core::new(root.join("data")).unwrap();
        // `Core::new` reads the real `~/.claude`; point the feature at a
        // home of our own instead.
        core.statusline = Arc::new(statusline::Service::with_sources(
            core.ctx.clone(),
            core.worktrees.clone(),
            statusline::Sources {
                user_dir: Some(root.join("home/.claude")),
                state_file: Some(root.join("home/.claude.json")),
                managed_file: None,
            },
            Duration::from_secs(10),
        ));
        let fixture = Self {
            app: workspace_daemon::app(Arc::new(core), None),
            repo: root.join("repo"),
            root,
            _tmp: tmp,
        };

        std::fs::create_dir_all(&fixture.repo).unwrap();
        git(&fixture.repo, &["init", "--quiet", "--initial-branch=main"]);
        std::fs::write(fixture.repo.join("README.md"), "hello\n").unwrap();
        git(&fixture.repo, &["add", "."]);
        git(&fixture.repo, &["commit", "--quiet", "-m", "first"]);
        let (status, _) = fixture
            .post("/api/worktrees/repos", json!({ "path": fixture.repo }))
            .await;
        assert_eq!(status, StatusCode::OK);
        fixture.write(
            "home/.claude.json",
            json!({ "projects": { fixture.repo.to_str().unwrap(): { "hasTrustDialogAccepted": true } } }),
        );
        fixture
    }

    fn write(&self, path: &str, value: Value) {
        let path = self.root.join(path);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, value.to_string()).unwrap();
    }

    fn user_command(&self, command: &str) {
        self.write(
            "home/.claude/settings.json",
            json!({ "statusLine": { "type": "command", "command": command } }),
        );
    }

    async fn post(&self, uri: &str, body: Value) -> (StatusCode, Vec<u8>) {
        let request = Request::builder()
            .method(Method::POST)
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, bytes.to_vec())
    }

    async fn status_line(&self, body: Value) -> Value {
        let (status, bytes) = self.post("/api/statusline", body).await;
        assert_eq!(
            status,
            StatusCode::OK,
            "{}",
            String::from_utf8_lossy(&bytes)
        );
        serde_json::from_slice(&bytes).unwrap()
    }

    async fn fails(&self, body: Value, status: StatusCode) -> ApiError {
        let (actual, bytes) = self.post("/api/statusline", body).await;
        assert_eq!(actual, status, "{}", String::from_utf8_lossy(&bytes));
        serde_json::from_slice(&bytes).expect("errors are JSON ApiError bodies")
    }
}

#[tokio::test]
async fn the_configured_command_runs_and_comes_back_as_text_and_segments() {
    let fixture = Fixture::new().await;
    fixture.user_command(
        r#"m=$(sed 's/.*"display_name":"\([^"]*\)".*/\1/'); printf '\033[1;31m%s\033[0m | $3.20\n' "$m""#,
    );

    let wire = fixture
        .status_line(json!({
            "worktree": fixture.repo,
            "model": { "id": "claude-fable-5-2", "display_name": "Fable 5.2" },
        }))
        .await;

    // The exact wire shape the TypeScript client mirrors.
    assert_eq!(
        wire,
        json!({
            "reason": null,
            "message": null,
            "source": "user",
            "text": "Fable 5.2 | $3.20",
            "raw": "\u{1b}[1;31mFable 5.2\u{1b}[0m | $3.20\n",
            "lines": [{
                "text": "Fable 5.2 | $3.20",
                "spans": [
                    { "text": "Fable 5.2", "fg": "red", "bold": true },
                    { "text": " | $3.20" },
                ],
                "segments": [
                    { "text": "Fable 5.2", "spans": [{ "text": "Fable 5.2", "fg": "red", "bold": true }] },
                    { "text": "$3.20", "spans": [{ "text": "$3.20" }] },
                ],
            }],
            "truncated": false,
            "refresh_interval": null,
        })
    );
    let typed: StatusLine = serde_json::from_value(wire).unwrap();
    assert_eq!(typed.source, Some(Source::User));
}

#[tokio::test]
async fn no_status_line_is_a_successful_empty_answer() {
    let fixture = Fixture::new().await;
    let wire = fixture
        .status_line(json!({ "worktree": fixture.repo }))
        .await;
    let answer: StatusLine = serde_json::from_value(wire).unwrap();
    assert_eq!(answer.reason, Some(Reason::NotConfigured));
    assert!(answer.lines.is_empty() && answer.text.is_empty() && answer.raw.is_empty());
}

#[tokio::test]
async fn a_command_in_the_request_is_never_run() {
    let fixture = Fixture::new().await;
    let marker = fixture.root.join("ran");
    let touch = format!("touch '{}'", marker.display());

    // Unknown fields are ignored; nothing is configured, so nothing runs.
    let wire = fixture
        .status_line(json!({
            "worktree": fixture.repo,
            "command": touch,
            "statusLine": { "type": "command", "command": touch },
            "extra": { "statusLine": { "type": "command", "command": touch }, "command": touch },
        }))
        .await;
    assert_eq!(wire["reason"], "not_configured");
    assert!(!marker.exists());
}

#[tokio::test]
async fn an_untrusted_repository_runs_nothing() {
    let fixture = Fixture::new().await;
    let marker = fixture.root.join("ran");
    fixture.user_command(&format!("touch '{}'", marker.display()));
    fixture.write("home/.claude.json", json!({ "projects": {} }));

    let wire = fixture
        .status_line(json!({ "worktree": fixture.repo }))
        .await;
    assert_eq!(wire["reason"], "untrusted");
    assert!(!marker.exists());
}

#[tokio::test]
async fn directories_that_are_not_registered_worktrees_are_not_found() {
    let fixture = Fixture::new().await;
    let marker = fixture.root.join("ran");
    fixture.user_command(&format!("touch '{}'", marker.display()));

    for dir in [fixture.root.clone(), fixture.root.join("nope")] {
        let error = fixture
            .fails(json!({ "worktree": dir }), StatusCode::NOT_FOUND)
            .await;
        assert_eq!(error.code, "not_found");
    }
    assert!(!marker.exists());
}

#[tokio::test]
async fn bad_requests_are_invalid_json_errors() {
    let fixture = Fixture::new().await;
    for body in [
        json!({}),
        json!({ "worktree": 7 }),
        json!({ "worktree": "relative/path" }),
        json!({ "worktree": fixture.repo, "extra": "not an object" }),
    ] {
        let error = fixture.fails(body.clone(), StatusCode::BAD_REQUEST).await;
        assert_eq!(error.code, "invalid", "{body}");
    }
}
