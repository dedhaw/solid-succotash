//! Route tests for `/api/agents`.
//!
//! The core is assembled by hand so the agents service gets a fake spawner and
//! a fake command runner: no real CLI is run and no real login is touched.

use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use workspace_core::{
    agents::{
        self,
        testing::{FakeRunner, FakeSpawner},
    },
    changes, fs, models, network, notify, relay, statusline, terminal, worktrees, Context, Core,
    EventBus,
};

/// `claude` is installed and signed in, `codex` installed and signed out,
/// `gemini` (which has no sign-out command) installed, nothing else exists.
fn runner() -> FakeRunner {
    FakeRunner::default()
        .with("claude", Some("claude 1.0.0"), Some(0))
        .with("codex", Some("codex 1.0.0"), Some(1))
        .with("gemini", Some("gemini 1.0.0"), None)
}

struct Harness {
    app: Router,
    core: Arc<Core>,
    spawner: Arc<FakeSpawner>,
    tmp: tempfile::TempDir,
}

impl Harness {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("worktree")).unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let spawner = Arc::new(FakeSpawner::default());
        let worktrees = Arc::new(worktrees::Service::new(ctx.clone()));
        let core = Arc::new(Core {
            changes: Arc::new(changes::Service::new(ctx.clone(), worktrees.clone())),
            statusline: Arc::new(statusline::Service::new(ctx.clone(), worktrees.clone())),
            worktrees,
            terminal: Arc::new(terminal::Service::new(ctx.clone())),
            agents: Arc::new(agents::Service::with_runner(
                ctx.clone(),
                spawner.clone(),
                Arc::new(runner()),
            )),
            fs: Arc::new(fs::Service::new(ctx.clone())),
            network: Arc::new(network::Service::new(ctx.clone())),
            notify: Arc::new(notify::Service::new(ctx.clone())),
            models: Arc::new(models::Service::new(ctx.clone())),
            relay: Arc::new(relay::Service::new(ctx.clone())),
            ctx,
        });
        Self {
            app: workspace_daemon::app(core.clone(), None),
            core,
            spawner,
            tmp,
        }
    }

    fn worktree(&self) -> String {
        self.tmp
            .path()
            .join("worktree")
            .to_str()
            .unwrap()
            .to_string()
    }

    async fn send(&self, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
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
        let value = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, value)
    }

    async fn start(&self, body: Value) -> (StatusCode, Value) {
        self.send("POST", "/api/agents/sessions", Some(body)).await
    }

    /// Polls the sessions route until the first session has `status`.
    async fn wait_for_status(&self, status: &str) -> Value {
        for _ in 0..100 {
            let (_, sessions) = self.send("GET", "/api/agents/sessions", None).await;
            if sessions[0]["status"] == status {
                return sessions;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("session never became {status}");
    }
}

#[tokio::test]
async fn providers_lists_install_and_sign_in_state() {
    let h = Harness::new();
    let (status, body) = h.send("GET", "/api/agents/providers", None).await;
    assert_eq!(status, StatusCode::OK);
    let providers = body.as_array().unwrap();
    let ids: Vec<&str> = providers
        .iter()
        .map(|p| p["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["claude", "codex", "gemini", "opencode", "agy"]);
    assert_eq!(
        providers[0],
        json!({
            "id": "claude",
            "name": "Claude Code",
            "installed": true,
            "version": "claude 1.0.0",
            "auth": "signed_in",
            "can_login": true,
            "can_logout": true,
            "builtin": true,
        })
    );
    assert_eq!(providers[1]["auth"], "signed_out");
    assert_eq!(providers[2]["can_logout"], false);
    assert_eq!(providers[2]["auth"], "unknown");
    assert_eq!(providers[3]["installed"], false);
    assert_eq!(providers[3]["version"], Value::Null);
    assert_eq!(providers[3]["auth"], "unknown");
}

#[tokio::test]
async fn session_lifecycle_over_http() {
    let h = Harness::new();
    let (status, sessions) = h.send("GET", "/api/agents/sessions", None).await;
    assert_eq!((status, sessions), (StatusCode::OK, json!([])));

    let (status, session) = h
        .start(json!({
            "provider": "claude",
            "worktree": h.worktree(),
            "prompt": "Add a test",
            "title": "Tests",
        }))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = session["id"].as_str().unwrap().to_string();
    let started_at_ms = session["started_at_ms"].as_u64().unwrap();
    assert!(started_at_ms > 0);

    // Exactly the shape other features build against.
    let (_, sessions) = h.send("GET", "/api/agents/sessions", None).await;
    assert_eq!(
        sessions,
        json!([{
            "id": id,
            "provider": "claude",
            "worktree": h.worktree(),
            "terminal_id": "t1",
            "title": "Tests",
            "status": "running",
            "exit_code": null,
            "started_at_ms": started_at_ms,
        }])
    );
    {
        let requests = h.spawner.requests();
        assert_eq!(requests[0].program, "/fake/bin/claude");
        assert_eq!(requests[0].args, ["--", "Add a test"]);
        assert_eq!(requests[0].cwd, PathBuf::from(h.worktree()));
    }

    // A running session cannot be forgotten.
    let (status, error) = h
        .send("DELETE", &format!("/api/agents/sessions/{id}"), None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");

    // The terminal feature reports the exit; the session follows.
    h.core
        .ctx
        .events
        .publish("terminal", "exited", json!({ "id": "t1", "exit_code": 3 }));
    let sessions = h.wait_for_status("failed").await;
    assert_eq!(sessions[0]["exit_code"], 3);

    let (status, _) = h
        .send("DELETE", &format!("/api/agents/sessions/{id}"), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, sessions) = h.send("GET", "/api/agents/sessions", None).await;
    assert_eq!(sessions, json!([]));
}

#[tokio::test]
async fn a_clean_exit_shows_as_finished() {
    let h = Harness::new();
    h.start(json!({ "provider": "codex", "worktree": h.worktree() }))
        .await;
    h.core
        .ctx
        .events
        .publish("terminal", "exited", json!({ "id": "t1", "exit_code": 0 }));
    let sessions = h.wait_for_status("finished").await;
    assert_eq!(sessions[0]["exit_code"], 0);
    assert_eq!(sessions[0]["title"], "Codex");
}

#[tokio::test]
async fn bad_start_requests_get_json_errors_and_spawn_nothing() {
    let h = Harness::new();

    let (status, error) = h
        .start(json!({ "provider": "nope", "worktree": h.worktree() }))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");

    for body in [
        json!({ "provider": "claude", "worktree": "not/absolute" }),
        json!({ "provider": "claude", "worktree": "/definitely/not/a/real/dir" }),
        json!({ "provider": "opencode", "worktree": h.worktree() }),
        json!({ "provider": "claude" }),
        json!("just a string"),
    ] {
        let (status, error) = h.start(body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error["code"], "invalid", "{body}");
        assert!(!error["message"].as_str().unwrap().is_empty());
    }
    assert!(h.spawner.requests().is_empty());
}

#[tokio::test]
async fn login_returns_the_terminal_running_the_providers_sign_in() {
    let h = Harness::new();
    let (status, body) = h
        .send("POST", "/api/agents/providers/codex/login", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "terminal_id": "t1" }));
    {
        let requests = h.spawner.requests();
        assert_eq!(requests[0].program, "/fake/bin/codex");
        assert_eq!(requests[0].args, ["login"]);
    }

    let (status, error) = h
        .send("POST", "/api/agents/providers/opencode/login", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["message"].as_str().unwrap().contains("not installed"));

    let (status, _) = h
        .send("POST", "/api/agents/providers/nope/login", None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn logout_returns_the_terminal_running_the_providers_sign_out() {
    let h = Harness::new();
    let (status, body) = h
        .send("POST", "/api/agents/providers/claude/logout", None)
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "terminal_id": "t1" }));
    {
        let requests = h.spawner.requests();
        assert_eq!(requests.len(), 1);
        assert_eq!(requests[0].program, "/fake/bin/claude");
        assert_eq!(requests[0].args, ["auth", "logout"]);
        assert_eq!(
            requests[0].title.as_deref(),
            Some("Sign out of Claude Code")
        );
    }

    // Installed, but it has no sign-out command.
    let (status, error) = h
        .send("POST", "/api/agents/providers/gemini/logout", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
    assert!(error["message"]
        .as_str()
        .unwrap()
        .contains("no sign-out command"));

    // It has one, but the CLI is not installed.
    let (status, error) = h
        .send("POST", "/api/agents/providers/opencode/logout", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
    assert!(error["message"].as_str().unwrap().contains("not installed"));

    let (status, error) = h
        .send("POST", "/api/agents/providers/nope/logout", None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");

    assert_eq!(h.spawner.requests().len(), 1);
    // A sign-out is not an agent session.
    let (_, sessions) = h.send("GET", "/api/agents/sessions", None).await;
    assert_eq!(sessions, json!([]));
}

#[tokio::test]
async fn forgetting_an_unknown_session_is_not_found() {
    let h = Harness::new();
    let (status, error) = h.send("DELETE", "/api/agents/sessions/nope", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");
}

#[tokio::test]
async fn agents_routes_require_the_token() {
    let h = Harness::new();
    let app = workspace_daemon::app(h.core.clone(), Some("secret".into()));
    for uri in ["/api/agents/providers", "/api/agents/sessions"] {
        let response = app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
    }
}
