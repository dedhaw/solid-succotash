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
        testing::{scripted_claude, FakeRunner, FakeSpawner},
    },
    changes, fs, lsp, models, network, notify, relay, search, statusline, terminal, worktrees,
    Context, Core, EventBus,
};

/// What Claude Code answers to `initialize`, shortened, with made-up account
/// details where the real ones are.
const CLAUDE_MODELS: &str = r#"{"type":"control_response","response":{"subtype":"success","request_id":"models-1","response":{"account":{"email":"someone@example.com"},"models":[{"value":"default","displayName":"Default (recommended)","description":"Opus 5.5 · For complex work","resolvedModel":"claude-opus-5-5","supportsEffort":true,"supportedEffortLevels":["low","high","max"]},{"value":"opus","displayName":"Opus 5.5","description":"For complex work","resolvedModel":"claude-opus-5-5","supportsEffort":true,"supportedEffortLevels":["low","high","max"]},{"value":"sonnet","displayName":"Sonnet 5.5","resolvedModel":"claude-sonnet-5-5","supportsEffort":true,"supportedEffortLevels":["low","high"]},{"value":"small","displayName":"Small","resolvedModel":"claude-small"}]}}}"#;

/// `claude` is installed and signed in, `codex` installed and signed out,
/// `gemini` (which has no sign-out command) installed, nothing else exists.
/// `claude` and `codex` can list their models.
fn runner() -> FakeRunner {
    FakeRunner::default()
        .with("claude", Some("claude 1.0.0"), Some(0))
        .with("codex", Some("codex 1.0.0"), Some(1))
        .with("gemini", Some("gemini 1.0.0"), None)
        .printing("claude", CLAUDE_MODELS)
        .printing(
            "codex",
            r#"{"models":[{"slug":"gpt-x","display_name":"GPT-X","visibility":"list"}]}"#,
        )
}

struct Harness {
    app: Router,
    core: Arc<Core>,
    spawner: Arc<FakeSpawner>,
    tmp: tempfile::TempDir,
}

impl Harness {
    fn new() -> Self {
        Self::build(false)
    }

    /// Like `new`, but chat sessions with `claude` run the scripted stand-in
    /// (`sh` printing what Claude Code prints) instead of looking for a CLI.
    fn with_scripted_chat() -> Self {
        Self::build(true)
    }

    fn build(scripted_chat: bool) -> Self {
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
            lsp: Arc::new(lsp::Service::new(ctx.clone(), worktrees.clone())),
            worktrees,
            terminal: Arc::new(terminal::Service::new(ctx.clone())),
            agents: Arc::new(if scripted_chat {
                agents::Service::with_chat_adapters(
                    ctx.clone(),
                    spawner.clone(),
                    Arc::new(runner().at("claude", "/bin/sh")),
                    scripted_claude(),
                )
            } else {
                agents::Service::with_runner(ctx.clone(), spawner.clone(), Arc::new(runner()))
            }),
            fs: Arc::new(fs::Service::new(ctx.clone())),
            network: Arc::new(network::Service::new(ctx.clone())),
            notify: Arc::new(notify::Service::new(ctx.clone())),
            models: Arc::new(models::Service::new(ctx.clone())),
            relay: Arc::new(relay::Service::new(ctx.clone())),
            search: Arc::new(search::Service::new(ctx.clone())),
            ctx,
        });
        Self {
            app: workspace_daemon::app(core.clone(), None),
            core,
            spawner,
            tmp,
        }
    }

    /// As the file system names it, which is how the daemon answers.
    fn worktree(&self) -> String {
        self.tmp
            .path()
            .canonicalize()
            .unwrap()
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

    /// Polls a chat's transcript until its session has `status`.
    async fn wait_for_chat(&self, id: &str, status: &str) -> Value {
        for _ in 0..12_000 {
            let (_, transcript) = self
                .send("GET", &format!("/api/agents/chats/{id}"), None)
                .await;
            if transcript["session"]["status"] == status {
                return transcript;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("chat never became {status}");
    }

    /// Polls the sessions route until the first session has `status`.
    async fn wait_for_status(&self, status: &str) -> Value {
        for _ in 0..6000 {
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
            "chat": true,
            "images": true,
            "modes": true,
            "chat_modes": ["auto", "ask", "accept_edits", "plan"],
        })
    );
    assert_eq!(providers[1]["auth"], "signed_out");
    // None that never asks.
    assert_eq!(
        providers[1]["chat_modes"],
        json!(["ask", "accept_edits", "plan"])
    );
    // The others run in a terminal.
    let chat: Vec<bool> = providers
        .iter()
        .map(|p| p["chat"].as_bool().unwrap())
        .collect();
    assert_eq!(chat, [true, true, false, false, true]);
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
            "spawned": [],
            "model": null,
            "home": h.worktree(),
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
    for uri in [
        "/api/agents/providers",
        "/api/agents/models",
        "/api/agents/sessions",
        "/api/agents/chats",
    ] {
        let response = app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{uri}");
    }
}

// ---- chat sessions --------------------------------------------------------

#[tokio::test]
async fn a_chat_runs_a_turn_and_asks_before_running_a_command() {
    let h = Harness::with_scripted_chat();
    let mut events = h.core.ctx.events.subscribe();
    let (status, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!((status, chats), (StatusCode::OK, json!([])));

    let (status, session) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({
                "provider": "claude",
                "worktree": h.worktree(),
                "prompt": "permission to install",
                "title": "Install",
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(session["status"], "working");
    let id = session["id"].as_str().unwrap().to_string();

    // The agent wants to run a command and waits for a person.
    let waiting = h.wait_for_chat(&id, "needs").await;
    let session = &waiting["session"];
    let pending = &session["pending"][0];
    let at_ms = pending["at_ms"].as_u64().unwrap();
    assert_eq!(
        *pending,
        json!({
            "request_id": "req-1",
            "item_id": "i3",
            "tool": "Bash",
            "kind": "command",
            "target": "npm install",
            "at_ms": at_ms,
            "description": "Install the packages",
            "suggestions": [
                { "id": "s0", "label": "Always allow `npm install *` in this chat" },
                { "id": "s2", "label": "Always allow edits in this chat" },
            ],
        })
    );
    // Exactly the shapes the UI builds against.
    assert_eq!(
        *session,
        json!({
            "id": id,
            "provider": "claude",
            "worktree": h.worktree(),
            "home": h.worktree(),
            "awaiting_worktree": false,
            "title": "Install",
            "status": "needs",
            "holds": true,
            "running": true,
            "model": "claude-test-1",
            "requested_model": null,
            "cost_usd": null,
            "mode": "auto",
            "pending": [pending],
            "subagents": [],
            "spawned": [],
            "started_at_ms": session["started_at_ms"],
            "updated_at_ms": session["updated_at_ms"],
            "seq": session["seq"],
            "resumable": false,
            "can_fork": true,
            "rewindable_from": "i1",
        })
    );
    let items = waiting["items"].as_array().unwrap();
    assert_eq!(
        items[0],
        json!({ "id": "i1", "at_ms": items[0]["at_ms"], "type": "user",
                "text": "permission to install" })
    );
    assert_eq!(
        items[1],
        json!({ "id": "i2", "at_ms": items[1]["at_ms"], "type": "tool", "tool": "Bash",
                "kind": "command", "target": "npm install", "description": null,
                "status": "running", "added": null, "removed": null, "subagent": null })
    );
    assert_eq!(
        items[2],
        json!({ "id": "i3", "at_ms": items[2]["at_ms"], "type": "permission",
                "request_id": "req-1", "tool": "Bash", "kind": "command",
                "target": "npm install", "status": "pending",
                "description": "Install the packages",
                "suggestions": pending["suggestions"] })
    );
    // The list route says the same without the transcript.
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats[0]["status"], "needs");
    assert_eq!(chats[0]["pending"][0]["request_id"], "req-1");

    let answer = format!("/api/agents/chats/{id}/permissions/req-1");
    let (status, error) = h
        .send("POST", &answer, Some(json!({ "decision": "maybe" })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
    let (status, _) = h
        .send("POST", &answer, Some(json!({ "decision": "allow" })))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    let done = h.wait_for_chat(&id, "done").await;
    let kinds: Vec<&str> = done["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["type"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["user", "tool", "permission", "assistant", "result"]);
    assert_eq!(done["items"][1]["status"], "done");
    assert_eq!(done["items"][2]["status"], "allowed");
    assert_eq!(
        done["items"][3],
        json!({ "id": "i4", "at_ms": done["items"][3]["at_ms"], "type": "assistant",
                "text": "Installed", "streaming": false, "subagent": null })
    );
    assert_eq!(
        done["items"][4],
        json!({ "id": "i5", "at_ms": done["items"][4]["at_ms"], "type": "result",
                "ok": true, "interrupted": false, "error": null, "duration_ms": 12 })
    );
    assert_eq!(done["session"]["cost_usd"], 0.5);
    assert_eq!(done["session"]["pending"], json!([]));

    // Answering twice is not found, not a second answer.
    let (status, error) = h
        .send("POST", &answer, Some(json!({ "decision": "deny" })))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");

    // The same went out as events, in transcript order.
    let mut seen = Vec::new();
    while let Ok(event) = events.try_recv() {
        if event.topic == "agent_chat" {
            seen.push(event);
        }
    }
    assert_eq!(seen[0].kind, "session");
    assert_eq!(seen[0].payload["id"], id.as_str());
    // Every event of a session is numbered, with no gap.
    let seqs: Vec<u64> = seen
        .iter()
        .map(|event| {
            let session_id = match event.kind.as_str() {
                "session" => &event.payload["id"],
                _ => &event.payload["session_id"],
            };
            assert_eq!(*session_id, id.as_str());
            event.payload["seq"].as_u64().unwrap()
        })
        .collect();
    assert_eq!(seqs, (1..=seqs.len() as u64).collect::<Vec<_>>());
    assert_eq!(seqs.len() as u64, done["session"]["seq"].as_u64().unwrap());
    assert!(seen.iter().any(|event| event.kind == "session"
        && event.payload["status"] == "needs"
        && event.payload["pending"][0]["request_id"] == "req-1"));

    // The next message starts the next turn in the same session.
    let (status, item) = h
        .send(
            "POST",
            &format!("/api/agents/chats/{id}/messages"),
            Some(json!({ "text": "hello" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(
        item,
        json!({ "id": "i6", "at_ms": item["at_ms"], "type": "user", "text": "hello" })
    );
    let done = h.wait_for_chat(&id, "done").await;
    assert_eq!(done["items"][6]["text"], "Hello");
    // Chat sessions never go through a terminal.
    assert!(h.spawner.requests().is_empty());
}

#[tokio::test]
async fn going_on_after_a_limit_is_switched_over_http() {
    let h = Harness::with_scripted_chat();
    let start = json!({ "provider": "claude", "worktree": h.worktree() });
    let (_, session) = h.send("POST", "/api/agents/chats", Some(start)).await;
    // Off, and then not mentioned.
    assert_eq!(session.get("continue_at_reset"), None);
    let id = session["id"].as_str().unwrap();
    let path = format!("/api/agents/chats/{id}/continue-at-reset");
    let (status, session) = h.send("POST", &path, Some(json!({ "on": true }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(session["continue_at_reset"], true);
    let (_, session) = h.send("POST", &path, Some(json!({ "on": false }))).await;
    assert_eq!(session.get("continue_at_reset"), None);

    let (status, error) = h.send("POST", &path, Some(json!({}))).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
    let nobody = "/api/agents/chats/nope/continue-at-reset";
    let (status, _) = h.send("POST", nobody, Some(json!({ "on": true }))).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn all_of_a_long_command_can_be_had_while_it_waits_for_an_answer() {
    let h = Harness::with_scripted_chat();
    let (_, session) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": h.worktree(),
                         "prompt": "longcmd please" })),
        )
        .await;
    let id = session["id"].as_str().unwrap().to_string();
    let waiting = h.wait_for_chat(&id, "needs").await;
    let detail = &waiting["session"]["pending"][0]["detail"];
    assert_eq!(detail["truncated"], true);
    assert!(!detail["text"].as_str().unwrap().contains("rm -rf build"));

    let request = format!("/api/agents/chats/{id}/permissions/req-1");
    let (status, whole) = h.send("GET", &request, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(whole["type"], "command");
    assert_eq!(whole.get("truncated"), None);
    let text = whole["text"].as_str().unwrap();
    assert!(text.starts_with("echo line 0\n"));
    assert!(text.ends_with("echo line 1999\nrm -rf build"));

    h.send("POST", &request, Some(json!({ "decision": "deny" })))
        .await;
    let (status, error) = h.send("GET", &request, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");
}

#[tokio::test]
async fn a_chats_request_is_allowed_for_good_over_http() {
    let h = Harness::with_scripted_chat();
    let (_, session) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": h.worktree(),
                         "prompt": "permission to install" })),
        )
        .await;
    let id = session["id"].as_str().unwrap().to_string();
    h.wait_for_chat(&id, "needs").await;
    let answer = format!("/api/agents/chats/{id}/permissions/req-1");

    // Not one of the request's suggestions, or with a refusal: invalid, and
    // the request still waits.
    for body in [
        json!({ "decision": "allow", "suggestion": "s9" }),
        json!({ "decision": "deny", "suggestion": "s0" }),
        json!({ "decision": "allow", "suggestion": 7 }),
    ] {
        let (status, error) = h.send("POST", &answer, Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["code"], "invalid");
    }
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats[0]["status"], "needs");

    let (status, _) = h
        .send(
            "POST",
            &answer,
            Some(json!({ "decision": "allow", "suggestion": "s0" })),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    // The scripted CLI answers this way only when the rule came back to it
    // for the session, not for a settings file.
    let done = h.wait_for_chat(&id, "done").await;
    assert_eq!(done["items"][2]["status"], "allowed");
    assert_eq!(done["items"][3]["text"], "Installed, always");
}

#[tokio::test]
async fn a_chats_tool_rows_say_what_was_printed_and_changed() {
    let h = Harness::with_scripted_chat();
    let start =
        |prompt: &str| json!({ "provider": "claude", "worktree": h.worktree(), "prompt": prompt });
    let (_, session) = h
        .send("POST", "/api/agents/chats", Some(start("it prints")))
        .await;
    let done = h
        .wait_for_chat(session["id"].as_str().unwrap(), "done")
        .await;
    let items = done["items"].as_array().unwrap();
    assert_eq!(
        items[1],
        json!({ "id": "i2", "at_ms": items[1]["at_ms"], "type": "tool", "tool": "Bash",
                "kind": "command", "target": "echo hi", "description": "Say hi",
                "status": "done", "added": null, "removed": null, "subagent": null,
                "output": "hi" })
    );
    assert_eq!(items[2]["status"], "failed");
    assert_eq!(
        items[2]["output"],
        "Exit code 1\ncat: nope.txt: No such file or directory"
    );
    assert_eq!(
        items[3],
        json!({ "id": "i4", "at_ms": items[3]["at_ms"], "type": "tool", "tool": "Skill",
                "kind": "other", "target": null, "description": null,
                "status": "done", "added": null, "removed": null, "subagent": null,
                "summary": "review", "output": "Launching skill: review" })
    );

    let (_, session) = h
        .send("POST", "/api/agents/chats", Some(start("edit the file")))
        .await;
    let done = h
        .wait_for_chat(session["id"].as_str().unwrap(), "done")
        .await;
    let edit = &done["items"][2];
    assert_eq!((&edit["added"], &edit["removed"]), (&json!(2), &json!(1)));
    assert_eq!(
        edit["diff"],
        json!([{ "old_start": 7, "new_start": 7,
                 "lines": [" one", "-two", "+three", "+four"] }])
    );
    // Nothing was cut, so nothing says so.
    assert!(edit.get("diff_truncated").is_none());
    assert!(edit.get("output").is_none());
}

#[tokio::test]
async fn slash_commands_are_listed_once_a_chat_has_started() {
    let h = Harness::with_scripted_chat();
    let worktree = h.worktree();
    let path = format!(
        "/api/agents/commands?provider=claude&worktree={}",
        worktree.replace(' ', "%20")
    );
    let (status, commands) = h.send("GET", &path, None).await;
    assert_eq!((status, commands), (StatusCode::OK, json!([])));

    let (status, _) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": worktree })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);

    let mut listed = json!([]);
    for _ in 0..500 {
        listed = h.send("GET", &path, None).await.1;
        if listed != json!([]) {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(10)).await;
    }
    assert_eq!(
        listed,
        json!([
            { "name": "compact", "description": "Free up context",
              "argument_hint": "<instructions>", "aliases": [] },
            { "name": "usage", "description": "Show usage",
              "argument_hint": null, "aliases": ["cost"] },
        ])
    );

    let (status, error) = h.send("GET", "/api/agents/commands", None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
}

#[tokio::test]
async fn the_model_menu_shows_what_was_chosen_for_it() {
    let h = Harness::new();
    let shown = |models: &Value| -> Vec<(String, bool)> {
        models[0]["models"]
            .as_array()
            .unwrap()
            .iter()
            .map(|model| {
                let id = model["id"].as_str().unwrap().to_string();
                (id, model["shown"].as_bool().unwrap_or(true))
            })
            .collect()
    };
    let choose =
        |model: &str, shown: bool| json!({ "provider": "claude", "model": model, "shown": shown });

    let (status, body) = h
        .send(
            "PUT",
            "/api/agents/models/shown",
            Some(choose("sonnet", false)),
        )
        .await;
    assert_eq!((status, body), (StatusCode::NO_CONTENT, Value::Null));
    let (_, models) = h.send("GET", "/api/agents/models", None).await;
    assert_eq!(
        shown(&models),
        [
            ("opus".into(), true),
            // Not in the CLI's list, and offered all the same.
            ("claude-opus-5-6".into(), true),
            ("sonnet".into(), false),
            ("small".into(), true)
        ]
    );
    // Only a model that is left out says so.
    assert_eq!(models[0]["models"][2]["shown"], false);
    assert!(models[0]["models"][0].get("shown").is_none());

    let (status, _) = h
        .send(
            "PUT",
            "/api/agents/models/shown",
            Some(choose("sonnet", true)),
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, models) = h.send("GET", "/api/agents/models", None).await;
    assert!(shown(&models).iter().all(|(_, shown)| *shown));

    for (body, status, code) in [
        (
            json!({ "provider": "nope", "model": "x", "shown": true }),
            StatusCode::NOT_FOUND,
            "not_found",
        ),
        (choose("--flag", true), StatusCode::BAD_REQUEST, "invalid"),
        (
            choose("two words", true),
            StatusCode::BAD_REQUEST,
            "invalid",
        ),
        (
            json!({ "provider": "claude", "model": "x" }),
            StatusCode::BAD_REQUEST,
            "invalid",
        ),
    ] {
        let (answered, error) = h.send("PUT", "/api/agents/models/shown", Some(body)).await;
        assert_eq!((answered, error["code"].as_str()), (status, Some(code)));
    }
}

#[tokio::test]
async fn a_chat_can_be_interrupted_stopped_and_removed() {
    let h = Harness::with_scripted_chat();
    let (_, session) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": h.worktree(), "prompt": "hang" })),
        )
        .await;
    let id = session["id"].as_str().unwrap().to_string();
    let chat = format!("/api/agents/chats/{id}");
    h.wait_for_chat(&id, "working").await;

    // One turn at a time.
    let (status, error) = h
        .send(
            "POST",
            &format!("{chat}/messages"),
            Some(json!({ "text": "hello" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["message"].as_str().unwrap().contains("still working"));

    let (status, _) = h.send("POST", &format!("{chat}/interrupt"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let idle = h.wait_for_chat(&id, "idle").await;
    assert_eq!(idle["session"]["running"], true);
    let last = idle["items"].as_array().unwrap().last().unwrap();
    assert_eq!(
        (&last["type"], &last["interrupted"]),
        (&json!("result"), &json!(true))
    );

    // Stop ends the process and keeps the transcript.
    let (status, _) = h.send("POST", &format!("{chat}/stop"), None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, stopped) = h.send("GET", &chat, None).await;
    assert_eq!(stopped["session"]["running"], false);
    assert_eq!(stopped["session"]["status"], "idle");
    assert_eq!(stopped["items"], idle["items"]);

    // A message to the ended chat starts its agent again, on the same
    // conversation and under the same id.
    assert_eq!(stopped["session"]["resumable"], true);
    let (status, said) = h
        .send(
            "POST",
            &format!("{chat}/messages"),
            Some(json!({ "text": "which one" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{said}");
    assert_eq!(said["type"], "user");
    let revived = h.wait_for_chat(&id, "done").await;
    assert_eq!(revived["session"]["running"], true);
    assert_eq!(revived["session"]["resumable"], false);
    let items = revived["items"].as_array().unwrap();
    assert_eq!(
        items[..idle["items"].as_array().unwrap().len()],
        idle["items"].as_array().unwrap()[..]
    );
    assert!(
        items
            .iter()
            .any(|item| item["text"] == "resumed fake-session-1"),
        "{items:?}"
    );

    let (status, _) = h.send("DELETE", &chat, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, error) = h.send("GET", &chat, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats, json!([]));
}

#[tokio::test]
async fn a_shell_command_of_the_persons_runs_and_is_stopped_over_http() {
    let h = Harness::with_scripted_chat();
    let start = json!({ "provider": "claude", "worktree": h.worktree() });
    let (_, session) = h.send("POST", "/api/agents/chats", Some(start)).await;
    let id = session["id"].as_str().unwrap().to_string();
    let shell = format!("/api/agents/chats/{id}/shell");
    let last = async |wanted: &str| {
        for _ in 0..12_000 {
            let (_, chat) = h
                .send("GET", &format!("/api/agents/chats/{id}"), None)
                .await;
            let item = chat["items"].as_array().unwrap().last().unwrap().clone();
            if item["status"] == wanted {
                return item;
            }
            tokio::time::sleep(std::time::Duration::from_millis(5)).await;
        }
        panic!("the command never was {wanted}");
    };

    let (status, item) = h
        .send(
            "POST",
            &shell,
            Some(json!({ "command": "echo hi; exit 2" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{item}");
    // Only what there is to say yet.
    assert_eq!(
        item,
        json!({ "id": "i1", "at_ms": item["at_ms"], "type": "shell",
            "command": "echo hi; exit 2", "cwd": h.worktree(), "status": "running" })
    );
    let failed = last("failed").await;
    assert_eq!(
        (&failed["exit_code"], &failed["output"]),
        (&json!(2), &json!("hi"))
    );
    assert!(failed["duration_ms"].is_u64());

    let (_, item) = h
        .send("POST", &shell, Some(json!({ "command": "sleep 1000" })))
        .await;
    let (status, error) = h
        .send("POST", &shell, Some(json!({ "command": "ls" })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["message"].as_str().unwrap().contains("still running"));
    let stop = format!("{shell}/{}/stop", item["id"].as_str().unwrap());
    let (status, _) = h.send("POST", &stop, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    last("stopped").await;

    for (path, body, wanted) in [
        (
            shell.clone(),
            json!({ "command": " " }),
            StatusCode::BAD_REQUEST,
        ),
        (shell.clone(), json!({}), StatusCode::BAD_REQUEST),
        (
            "/api/agents/chats/nope/shell".to_string(),
            json!({ "command": "ls" }),
            StatusCode::NOT_FOUND,
        ),
        (
            format!("{shell}/i99/stop"),
            json!({}),
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, error) = h.send("POST", &path, Some(body)).await;
        assert_eq!(status, wanted, "{path} {error}");
        assert!(error["message"].is_string());
    }

    // Like a terminal, only for who has the token.
    let locked = workspace_daemon::app(h.core.clone(), Some("secret".into()));
    for path in [&shell, &stop] {
        let request = Request::builder()
            .method("POST")
            .uri(path)
            .header("content-type", "application/json")
            .body(Body::from(r#"{"command":"ls"}"#))
            .unwrap();
        let response = locked.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{path}");
    }
}

#[tokio::test]
async fn a_chat_is_renamed_over_http() {
    let h = Harness::with_scripted_chat();
    let start = json!({ "provider": "claude", "worktree": h.worktree(), "title": "First" });
    let (_, session) = h.send("POST", "/api/agents/chats", Some(start)).await;
    assert_eq!(session["title"], "First");
    let id = session["id"].as_str().unwrap();
    let path = format!("/api/agents/chats/{id}/title");

    let (status, renamed) = h
        .send("POST", &path, Some(json!({ "title": " Second " })))
        .await;
    assert_eq!(status, StatusCode::OK, "{renamed}");
    assert_eq!(renamed["title"], "Second");
    assert_eq!(renamed["id"], id);
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats[0]["title"], "Second");

    for bad in [
        json!({ "title": "" }),
        json!({ "title": "x".repeat(121) }),
        json!({}),
    ] {
        let (status, error) = h.send("POST", &path, Some(bad.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{bad}");
        assert_eq!(error["code"], "invalid", "{bad}");
    }
    let (status, error) = h
        .send(
            "POST",
            "/api/agents/chats/nope/title",
            Some(json!({ "title": "Third" })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");
}

#[tokio::test]
async fn how_idle_agents_are_looked_after_is_set_over_http() {
    let h = Harness::with_scripted_chat();
    let path = "/api/agents/chat-settings";
    let (status, settings) = h.send("GET", path, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(settings["sleep_after_secs"], 1800);
    let (status, settings) = h
        .send("PATCH", path, Some(json!({ "sleep_after_secs": 0 })))
        .await;
    assert_eq!(status, StatusCode::OK, "{settings}");
    assert_eq!(settings["sleep_after_secs"], 0);
    let (status, error) = h
        .send("PATCH", path, Some(json!({ "sleep_after_secs": -1 })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
    let (_, settings) = h.send("GET", path, None).await;
    assert_eq!(settings["sleep_after_secs"], 0);

    assert_eq!(settings["delete_unused_days"], 0, "never, unless it is set");
    let patch = json!({ "delete_unused_days": 90 });
    let (_, settings) = h.send("PATCH", path, Some(patch)).await;
    assert_eq!(settings["delete_unused_days"], 90);
    assert_eq!(settings["sleep_after_secs"], 0);
    // Offered only where it can be done; off unless it is set.
    let patch = json!({ "keep_awake": true });
    if cfg!(target_os = "macos") {
        assert_eq!(settings["keep_awake"], false);
        let (_, settings) = h.send("PATCH", path, Some(patch)).await;
        assert_eq!(settings["keep_awake"], true);
        assert_eq!(settings["awake_now"], false, "no agent works");
    } else {
        assert!(settings.get("keep_awake").is_none());
        assert!(settings.get("awake_now").is_none());
        let (status, _) = h.send("PATCH", path, Some(patch)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }
    let open = json!({ "chats": ["nope"] });
    let (status, _) = h.send("POST", "/api/agents/open-chats", Some(open)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let cleanup = "/api/agents/chat-cleanup";
    let (status, found) = h.send("GET", &format!("{cleanup}?days=30"), None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        found,
        json!({ "unused": [], "worktree_gone": [], "running_commands": [] })
    );
    let (status, _) = h.send("GET", cleanup, None).await;
    assert_eq!(status, StatusCode::OK);
    let (status, error) = h.send("GET", &format!("{cleanup}?days=x"), None).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");

    let start = json!({ "provider": "claude", "worktree": h.worktree() });
    let (_, session) = h.send("POST", "/api/agents/chats", Some(start)).await;
    assert!(session.get("asleep").is_none(), "said only when it is");
    let id = session["id"].as_str().unwrap();
    let typing = format!("/api/agents/chats/{id}/typing");
    let (status, _) = h.send("POST", &typing, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = h.send("POST", "/api/agents/chats/nope/typing", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let seen = format!("/api/agents/chats/{id}/seen");
    let (status, _) = h.send("POST", &seen, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = h.send("POST", "/api/agents/chats/nope/seen", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn a_chat_is_forked_and_rewound_over_http() {
    let h = Harness::with_scripted_chat();
    let start = json!({ "provider": "claude", "worktree": h.worktree(), "title": "First",
        "prompt": "hello" });
    let (_, session) = h.send("POST", "/api/agents/chats", Some(start)).await;
    assert_eq!(session["can_fork"], true);
    assert!(session.get("forked_from").is_none());
    let id = session["id"].as_str().unwrap();
    let source = h.wait_for_chat(id, "done").await;
    let message = &source["items"][0];
    assert_eq!(message["type"], "user");
    assert_eq!(source["session"]["rewindable_from"], message["id"]);
    let path = format!("/api/agents/chats/{id}/fork");

    let (status, copy) = h.send("POST", &path, Some(json!({}))).await;
    assert_eq!(status, StatusCode::CREATED, "{copy}");
    assert_eq!(copy["title"], "First (copy)");
    assert_eq!(copy["running"], false);
    assert_eq!(copy["resumable"], true);
    assert_eq!(
        copy["forked_from"],
        json!({ "id": id, "title": "First", "rewound": false })
    );
    let copy = copy["id"].as_str().unwrap();
    let (_, whole) = h
        .send("GET", &format!("/api/agents/chats/{copy}"), None)
        .await;
    assert_eq!(whole["items"], source["items"]);

    let body = json!({ "before_item": message["id"] });
    let (status, back) = h.send("POST", &path, Some(body)).await;
    assert_eq!(status, StatusCode::CREATED, "{back}");
    assert_eq!(back["forked_from"]["rewound"], true);

    let answer = json!({ "before_item": source["items"][1]["id"] });
    let (status, error) = h.send("POST", &path, Some(answer)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
    let (status, _) = h
        .send("POST", "/api/agents/chats/nope/fork", Some(json!({})))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats.as_array().unwrap().len(), 3);
}

#[tokio::test]
async fn a_chat_whose_agent_dies_is_failed_and_says_why() {
    let h = Harness::with_scripted_chat();
    let (_, session) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": h.worktree(), "prompt": "crash" })),
        )
        .await;
    let id = session["id"].as_str().unwrap();
    let failed = h.wait_for_chat(id, "failed").await;
    assert_eq!(failed["session"]["running"], false);
    let last = failed["items"].as_array().unwrap().last().unwrap();
    assert_eq!(last["type"], "error");
    assert!(last["message"].as_str().unwrap().contains("exit code 3"));
}

#[tokio::test]
async fn bad_chat_requests_get_json_errors() {
    let h = Harness::with_scripted_chat();
    let start = |body: Value| h.send("POST", "/api/agents/chats", Some(body));

    let (status, error) = start(json!({ "provider": "nope", "worktree": h.worktree() })).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");

    // Codex is installed but has no chat mode: the terminal is the way.
    let (status, error) = start(json!({ "provider": "codex", "worktree": h.worktree() })).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["message"].as_str().unwrap().contains("terminal"));

    for body in [
        json!({ "provider": "claude", "worktree": "not/absolute" }),
        json!({ "provider": "claude" }),
        json!("just a string"),
    ] {
        let (status, error) = start(body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error["code"], "invalid", "{body}");
    }
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats, json!([]));

    for (method, uri, body) in [
        ("GET", "/api/agents/chats/nope", None),
        ("DELETE", "/api/agents/chats/nope", None),
        ("POST", "/api/agents/chats/nope/interrupt", None),
        ("POST", "/api/agents/chats/nope/stop", None),
        (
            "POST",
            "/api/agents/chats/nope/messages",
            Some(json!({ "text": "hello" })),
        ),
        (
            "POST",
            "/api/agents/chats/nope/permissions/r1",
            Some(json!({ "decision": "allow" })),
        ),
    ] {
        let (status, error) = h.send(method, uri, body).await;
        assert_eq!(status, StatusCode::NOT_FOUND, "{method} {uri}");
        assert_eq!(error["code"], "not_found", "{method} {uri}");
    }

    let (_, session) = start(json!({ "provider": "claude", "worktree": h.worktree() })).await;
    assert_eq!(session["status"], "idle");
    let messages = format!(
        "/api/agents/chats/{}/messages",
        session["id"].as_str().unwrap()
    );
    for body in [json!({ "text": "  " }), json!({}), json!([])] {
        let (status, error) = h.send("POST", &messages, Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error["code"], "invalid", "{body}");
    }
}

#[tokio::test]
async fn a_worktree_an_agent_makes_shows_on_its_session() {
    let h = Harness::new();
    let (_, session) = h
        .start(json!({ "provider": "claude", "worktree": h.worktree() }))
        .await;
    // Its terminal printed something just now.
    h.spawner
        .active_now(session["terminal_id"].as_str().unwrap());
    let new = h.tmp.path().canonicalize().unwrap().join("made-by-agent");
    let mut events = h.core.ctx.events.subscribe();

    // What the worktrees feature says when it notices a worktree it did not make.
    h.core.ctx.events.publish(
        "worktrees",
        "created",
        json!({
            "repo": h.worktree(),
            "repo_id": "r1",
            "path": new,
            "branch": null,
            "origin": "external",
            "worktrees": [h.worktree(), new],
        }),
    );

    let announced = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.topic == "agents" && event.kind == "worktree_spawned" {
                return event.payload;
            }
        }
    })
    .await
    .expect("no agents/worktree_spawned event");
    assert_eq!(
        announced,
        json!({
            "repo": h.worktree(),
            "path": new,
            "branch": null,
            "agent": {
                "kind": "terminal",
                "id": session["id"],
                "provider": "claude",
                "worktree": h.worktree(),
            },
            "moved": true,
            "from": h.worktree(),
            // The repository is not registered: no workspace to join.
            "workspace": "",
        })
    );
    let (_, sessions) = h.send("GET", "/api/agents/sessions", None).await;
    assert_eq!(sessions[0]["spawned"], json!([new]));
    // It made the worktree to work in: that is where it belongs now, though
    // it was started elsewhere.
    assert_eq!(sessions[0]["home"], json!(new));
    assert_eq!(sessions[0]["worktree"], h.worktree());

    // Who made it is also listed on its own, for when the session is gone.
    let (status, spawned) = h.send("GET", "/api/agents/spawned", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(spawned.as_array().unwrap().len(), 1);
    assert_eq!(spawned[0]["path"], json!(new));
    assert_eq!(spawned[0]["provider"], "claude");
    assert_eq!(spawned[0]["kind"], "terminal");
    assert!(spawned[0]["at_ms"].as_u64().unwrap() > 0);
}

#[tokio::test]
async fn a_chats_mode_is_changed_over_http() {
    let h = Harness::with_scripted_chat();
    let start = json!({ "provider": "claude", "worktree": h.worktree(), "mode": "plan" });
    let (status, session) = h.send("POST", "/api/agents/chats", Some(start)).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(session["mode"], "plan");
    let id = session["id"].as_str().unwrap();

    let path = format!("/api/agents/chats/{id}/mode");
    let (status, changed) = h.send("POST", &path, Some(json!({ "mode": "auto" }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(changed["mode"], "auto");

    // Only the modes there are: none switches every check off.
    let (status, error) = h
        .send("POST", &path, Some(json!({ "mode": "bypass_permissions" })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{error}");
    let (status, _) = h
        .send(
            "POST",
            "/api/agents/chats/nope/mode",
            Some(json!({ "mode": "ask" })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

// ---- models ----------------------------------------------------------------

#[tokio::test]
async fn models_lists_what_each_usable_provider_offers() {
    let h = Harness::new();
    let (status, models) = h.send("GET", "/api/agents/models", None).await;
    assert_eq!(status, StatusCode::OK);
    // codex is signed out, opencode and agy are not installed: no entry.
    // Nothing lists Gemini CLI's models: an entry with none.
    assert_eq!(
        models,
        json!([
            {
                "provider": "claude",
                "name": "Claude Code",
                "chat": true,
                "default_label": "Opus 5.5",
                "models": [
                    { "id": "opus", "name": "Opus 5.5", "description": "For complex work",
                      "effort_levels": ["low", "high", "max"] },
                    // Claude Code starts with it and does not list it: it
                    // is given the levels of "opus".
                    { "id": "claude-opus-5-6", "name": "Opus 5.6", "description": null,
                      "effort_levels": ["low", "high", "max"] },
                    { "id": "sonnet", "name": "Sonnet 5.5", "description": null,
                      "effort_levels": ["low", "high"] },
                    { "id": "small", "name": "Small", "description": null },
                ],
                "default_effort_levels": ["low", "high", "max"],
            },
            {
                "provider": "gemini",
                "name": "Gemini CLI",
                "chat": false,
                "default_label": null,
                "models": [],
            },
        ])
    );

    let (status, refreshed) = h.send("GET", "/api/agents/models?refresh=true", None).await;
    assert_eq!((status, &refreshed), (StatusCode::OK, &models));
    let (status, again) = h
        .send("GET", "/api/agents/models?refresh=false", None)
        .await;
    assert_eq!((status, again), (StatusCode::OK, models));

    let (status, error) = h
        .send("GET", "/api/agents/models?refresh=sometimes", None)
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
}

#[tokio::test]
async fn a_session_is_started_with_a_model_over_http() {
    let h = Harness::new();
    let (status, session) = h
        .start(json!({
            "provider": "claude",
            "worktree": h.worktree(),
            "prompt": "Add a test",
            "model": " sonnet ",
        }))
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(session["model"], "sonnet");
    assert_eq!(
        h.spawner.requests()[0].args,
        ["--model", "sonnet", "--", "Add a test"]
    );

    let (_, session) = h
        .start(json!({ "provider": "claude", "worktree": h.worktree(), "model": "" }))
        .await;
    assert_eq!(session["model"], json!(null));
    assert!(h.spawner.requests()[1].args.is_empty());
    let (_, sessions) = h.send("GET", "/api/agents/sessions", None).await;
    assert_eq!(sessions[0]["model"], "sonnet");
    assert_eq!(sessions[1]["model"], json!(null));

    for model in [
        json!("--yolo"),
        json!("x".repeat(201)),
        json!("a\u{0}b"),
        json!(7),
    ] {
        let body = json!({ "provider": "claude", "worktree": h.worktree(), "model": model });
        let (status, error) = h.start(body.clone()).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error["code"], "invalid", "{body}");
    }
    assert_eq!(h.spawner.requests().len(), 2);
}

#[tokio::test]
async fn a_chats_model_is_set_at_start_and_changed_over_http() {
    let h = Harness::with_scripted_chat();
    let mut events = h.core.ctx.events.subscribe();
    let start = json!({ "provider": "claude", "worktree": h.worktree(), "model": "sonnet" });
    let (status, session) = h.send("POST", "/api/agents/chats", Some(start)).await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(session["requested_model"], "sonnet");
    assert_eq!(session["model"], json!(null));
    let id = session["id"].as_str().unwrap();

    let path = format!("/api/agents/chats/{id}/model");
    let (status, changed) = h
        .send("POST", &path, Some(json!({ "model": "opus" })))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(changed["id"], id);
    assert_eq!(changed["requested_model"], "opus");
    // Told to everyone as a `session` event.
    let told = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.topic == "agent_chat"
                && event.kind == "session"
                && event.payload["requested_model"] == "opus"
            {
                return event;
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(told.payload["id"], id);

    // The agent took it: `model` is what it says it uses now.
    let chat = format!("/api/agents/chats/{id}");
    let mut using = json!(null);
    for _ in 0..12_000 {
        let (_, transcript) = h.send("GET", &chat, None).await;
        using = transcript["session"]["model"].clone();
        if using == "full-opus" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(using, "full-opus");

    // Null, or nothing: back to the CLI's own default.
    let (status, cleared) = h.send("POST", &path, Some(json!({ "model": null }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["requested_model"], json!(null));
    let (status, cleared) = h.send("POST", &path, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["requested_model"], json!(null));

    for body in [
        json!({ "model": "--yolo" }),
        json!({ "model": 7 }),
        json!("opus"),
    ] {
        let (status, error) = h.send("POST", &path, Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error["code"], "invalid", "{body}");
    }
    let (status, error) = h
        .send(
            "POST",
            "/api/agents/chats/nope/model",
            Some(json!({ "model": "opus" })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");

    // Once the chat has ended its model cannot be changed.
    let (status, _) = h
        .send("POST", &format!("/api/agents/chats/{id}/stop"), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, error) = h
        .send("POST", &path, Some(json!({ "model": "opus" })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");

    let bad = json!({ "provider": "claude", "worktree": h.worktree(), "model": "-m" });
    let (status, error) = h.send("POST", "/api/agents/chats", Some(bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
}

#[tokio::test]
async fn a_chats_effort_is_checked_against_its_model_and_changed_over_http() {
    let h = Harness::with_scripted_chat();
    let start = |model: Option<&str>, effort: &str| json!({ "provider": "claude", "worktree": h.worktree(), "model": model, "effort": effort });
    let (status, error) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(start(Some("sonnet"), "max")),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(
        error["message"],
        "invalid request: this model has no effort level \"max\"; it has low, high"
    );
    let (status, session) = h
        .send("POST", "/api/agents/chats", Some(start(None, "max")))
        .await;
    assert_eq!(status, StatusCode::CREATED, "{session}");
    assert_eq!(session["effort"], "max");
    let id = session["id"].as_str().unwrap();

    let path = format!("/api/agents/chats/{id}/effort");
    for body in [
        json!({ "effort": "medium" }),
        json!({ "effort": "--yolo" }),
        json!({ "effort": 7 }),
        json!("low"),
    ] {
        let (status, error) = h.send("POST", &path, Some(body.clone())).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error["code"], "invalid", "{body}");
    }
    let (status, _) = h
        .send(
            "POST",
            "/api/agents/chats/nope/effort",
            Some(json!({ "effort": "low" })),
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Another model, which has no level of that name: the default.
    let (status, _) = h
        .send(
            "POST",
            &format!("/api/agents/chats/{id}/model"),
            Some(json!({ "model": "sonnet" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let chat = format!("/api/agents/chats/{id}");
    let mut session = json!(null);
    for _ in 0..12_000 {
        let (_, transcript) = h.send("GET", &chat, None).await;
        session = transcript["session"].clone();
        if session["effort"].is_null() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(session["effort"], json!(null));

    let (status, changed) = h
        .send("POST", &path, Some(json!({ "effort": "high" })))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(changed["effort"], "high");
    let (status, cleared) = h.send("POST", &path, Some(json!({}))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cleared["effort"], json!(null));
}

#[tokio::test]
async fn a_chat_of_a_new_workspace_is_asked_to_make_a_worktree_and_can_be_given_one() {
    let h = Harness::with_scripted_chat();
    let (status, session) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({
                "provider": "claude",
                "worktree": h.worktree(),
                "prompt": "hello",
                "make_worktree": true,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = session["id"].as_str().unwrap().to_string();
    let done = h.wait_for_chat(&id, "done").await;
    let items = done["items"].as_array().unwrap();
    // The request went to the agent with the message; the transcript has the
    // user's own words.
    assert_eq!(items[0]["type"], "user");
    assert_eq!(items[0]["text"], "hello");
    assert!(
        items
            .iter()
            .any(|item| item["text"] == "Asked to make a worktree"),
        "{items:?}"
    );

    // The user named the workspace: the app made the worktree and hands it over.
    let made = std::path::Path::new(&h.worktree()).join("wt-named");
    std::fs::create_dir_all(&made).unwrap();
    let made = made.to_str().unwrap().to_string();
    let uri = format!("/api/agents/chats/{id}/worktrees");
    let (status, session) = h.send("POST", &uri, Some(json!({ "path": made }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(session["spawned"], json!([made]));
    // It was waiting for a worktree: this one is where it belongs now.
    assert_eq!(session["worktree"], h.worktree());
    assert_eq!(session["home"], made);
    assert_eq!(session["awaiting_worktree"], false);
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats[0]["spawned"], json!([made]));
    assert_eq!(chats[0]["home"], made);

    // A chat that was not waiting for a worktree is told to work in the one
    // it is handed just the same: it belongs there from then on.
    let (_, other) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": h.worktree() })),
        )
        .await;
    assert_eq!(other["home"], h.worktree());
    let handed = std::path::Path::new(&h.worktree()).join("wt-handed");
    std::fs::create_dir_all(&handed).unwrap();
    let handed = handed.to_str().unwrap().to_string();
    let other_uri = format!(
        "/api/agents/chats/{}/worktrees",
        other["id"].as_str().unwrap()
    );
    let (status, other) = h
        .send("POST", &other_uri, Some(json!({ "path": handed })))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(other["home"], handed);
    assert_eq!(other["worktree"], h.worktree());
    let (_, chats) = h.send("GET", "/api/agents/chats", None).await;
    assert_eq!(chats[1]["home"], handed);

    for (uri, body, wanted) in [
        (
            uri.as_str(),
            json!({ "path": "relative" }),
            StatusCode::BAD_REQUEST,
        ),
        (uri.as_str(), json!({}), StatusCode::BAD_REQUEST),
        (
            "/api/agents/chats/nope/worktrees",
            json!({ "path": made }),
            StatusCode::NOT_FOUND,
        ),
    ] {
        let (status, error) = h.send("POST", uri, Some(body.clone())).await;
        assert_eq!(status, wanted, "{uri} {body}");
        assert!(error["code"].is_string(), "{uri} {body}");
    }
}

#[tokio::test]
async fn a_chats_question_is_answered_over_http() {
    let h = Harness::with_scripted_chat();
    let start = || json!({ "provider": "claude", "worktree": h.worktree(), "prompt": "choose" });
    let (_, session) = h.send("POST", "/api/agents/chats", Some(start())).await;
    let id = session["id"].as_str().unwrap().to_string();
    let waiting = h.wait_for_chat(&id, "needs").await;

    // The question as it travels: in the transcript and in the session.
    let questions = json!([
        { "question": "Which colour?", "header": "Colour", "multi_select": false,
          "options": [{ "label": "red", "description": "Like a tomato" },
                      { "label": "blue", "description": "Like the sea" }] },
        { "question": "Which toppings?", "header": "Toppings", "multi_select": true,
          "options": [{ "label": "ham", "description": "Cured" },
                      { "label": "cheese", "description": "Melted" },
                      { "label": "olives", "description": null }] },
    ]);
    assert_eq!(
        waiting["items"][1],
        json!({ "id": "i2", "at_ms": waiting["items"][1]["at_ms"], "type": "question",
                "request_id": "ask-1", "questions": questions, "answers": {},
                "status": "pending" })
    );
    assert_eq!(waiting["session"]["pending"], json!([]));
    assert_eq!(
        waiting["session"]["questions"],
        json!([{ "request_id": "ask-1", "item_id": "i2", "questions": questions,
                 "at_ms": waiting["session"]["questions"][0]["at_ms"] }])
    );

    let answer = format!("/api/agents/chats/{id}/questions/ask-1");
    for body in [
        json!({ "answers": { "Which colour?": 7, "Which toppings?": "ham" } }),
        json!({ "answers": { "Which colour?": "blue" } }),
        json!({}),
    ] {
        let (status, error) = h.send("POST", &answer, Some(body)).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(error["code"], "invalid");
    }
    let unknown = format!("/api/agents/chats/{id}/questions/ask-9");
    let (status, error) = h
        .send("POST", &unknown, Some(json!({ "dismiss": true })))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");

    // One label as a string, several as a list.
    let body = json!({ "answers": { "Which colour?": "blue",
                                    "Which toppings?": ["ham", "cheese"] } });
    let (status, _) = h.send("POST", &answer, Some(body)).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let done = h.wait_for_chat(&id, "done").await;
    assert_eq!(done["items"][1]["status"], "answered");
    assert_eq!(
        done["items"][1]["answers"],
        json!({ "Which colour?": ["blue"], "Which toppings?": ["ham", "cheese"] })
    );
    assert_eq!(done["items"][2]["text"], "Blue with ham and cheese");
    // No question waits: the session does not list any.
    assert!(done["session"].get("questions").is_none());

    // Dismissed: the agent goes on without an answer.
    let (_, session) = h.send("POST", "/api/agents/chats", Some(start())).await;
    let id = session["id"].as_str().unwrap().to_string();
    h.wait_for_chat(&id, "needs").await;
    let answer = format!("/api/agents/chats/{id}/questions/ask-1");
    let (status, _) = h
        .send("POST", &answer, Some(json!({ "dismiss": true })))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let done = h.wait_for_chat(&id, "done").await;
    assert_eq!(done["items"][1]["status"], "cancelled");
    assert_eq!(done["items"][2]["text"], "No answer then");
}

#[tokio::test]
async fn a_chat_says_what_a_turn_cost_how_full_it_is_and_what_its_sub_agents_did() {
    let h = Harness::with_scripted_chat();
    let start =
        |prompt: &str| json!({ "provider": "claude", "worktree": h.worktree(), "prompt": prompt });
    let (_, session) = h
        .send("POST", "/api/agents/chats", Some(start("spend")))
        .await;
    let id = session["id"].as_str().unwrap().to_string();
    let done = h.wait_for_chat(&id, "done").await;
    let result = done["items"].as_array().unwrap().last().unwrap();
    assert_eq!(result["type"], "result");
    assert_eq!(result["duration_ms"], 4383);
    assert_eq!(result["output_tokens"], 364);
    assert_eq!(result["num_turns"], 2);
    assert!((result["cost_usd"].as_f64().unwrap() - 0.0025).abs() < 1e-9);
    assert_eq!(
        done["session"]["limits"],
        json!([
            { "window": "five_hour", "utilization": 0.92,
              "resets_at_ms": 1_798_710_000_000u64, "status": "allowed_warning" },
            { "window": "seven_day", "utilization": 0.39,
              "resets_at_ms": 1_798_740_000_000u64, "status": "allowed" },
        ])
    );
    // The agent is asked for it after the turn: it comes a moment later.
    let mut context = Value::Null;
    for _ in 0..2000 {
        let (_, chat) = h
            .send("GET", &format!("/api/agents/chats/{id}"), None)
            .await;
        context = chat["session"]["context"].clone();
        if !context.is_null() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(
        context,
        json!({ "used_tokens": 22930, "max_tokens": 400000, "percent": 6 })
    );

    // A sub-agent and the one it started, while they work.
    let (_, session) = h
        .send("POST", "/api/agents/chats", Some(start("nested")))
        .await;
    let id = session["id"].as_str().unwrap().to_string();
    let mut inner = Value::Null;
    for _ in 0..2000 {
        let (_, chat) = h
            .send("GET", &format!("/api/agents/chats/{id}"), None)
            .await;
        inner = chat["items"][2].clone();
        if inner["activity"].is_string() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    assert_eq!(
        inner,
        json!({ "id": "i3", "at_ms": inner["at_ms"], "type": "subagent", "name": "Explore",
                "description": "List the files", "prompt": "List what is here",
                "status": "running", "activity": "Running List directory contents",
                "tool_uses": 1, "tokens": 10250, "duration_ms": 982, "subagent": "i2",
                "started_at_ms": inner["started_at_ms"] })
    );
    assert!(
        inner["started_at_ms"].is_u64(),
        "its task_started line came"
    );

    // A command left in the background says so, and no activity is named
    // on a session that has none.
    let (_, session) = h
        .send("POST", "/api/agents/chats", Some(start("detach")))
        .await;
    let id = session["id"].as_str().unwrap().to_string();
    let done = h.wait_for_chat(&id, "done").await;
    assert_eq!(done["items"][1]["status"], "running");
    assert_eq!(done["items"][1]["background"], true);
    assert!(done["session"].get("activity").is_none());
    assert!(done["session"].get("other_mode").is_none());
}

#[tokio::test]
async fn a_dropped_picture_is_sent_and_shown_over_http() {
    let h = Harness::with_scripted_chat();
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    png.extend([0, 0, 0, 4, 0, 0, 0, 3, 8, 2, 0, 0, 0]);
    let kept = h.core.fs.save_drop("shot.png".into(), png).await.unwrap();
    let start = json!({ "provider": "claude", "worktree": h.worktree(),
        "images": [{ "path": kept.path }] });
    let (status, chat) = h.send("POST", "/api/agents/chats", Some(start)).await;
    assert_eq!(status, StatusCode::CREATED, "{chat}");
    let id = chat["id"].as_str().unwrap().to_string();
    let done = h.wait_for_chat(&id, "done").await;
    assert_eq!(done["items"][0]["text"], "");
    let image = &done["items"][0]["images"][0];
    assert_eq!(image["name"], "shot.png");
    assert_eq!(image["media_type"], "image/png");
    assert_eq!(
        (image["width"].as_u64(), image["height"].as_u64()),
        (Some(4), Some(3))
    );
    assert_eq!(done["items"][1]["text"], "Saw a picture");

    // A file of the machine that is neither kept nor in the worktree.
    let outside = h.tmp.path().join("outside.png");
    std::fs::copy(&kept.path, &outside).unwrap();
    let messages = format!("/api/agents/chats/{id}/messages");
    let body = json!({ "text": "look", "images": [{ "path": outside }] });
    let (status, error) = h.send("POST", &messages, Some(body)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");
}

#[tokio::test]
async fn a_queued_message_is_held_by_the_working_agent_and_taken_back_over_http() {
    let h = Harness::with_scripted_chat();
    let (_, session) = h
        .send(
            "POST",
            "/api/agents/chats",
            Some(
                json!({ "provider": "claude", "worktree": h.worktree(), "prompt": "work slowly" }),
            ),
        )
        .await;
    let id = session["id"].as_str().unwrap().to_string();
    let chat = format!("/api/agents/chats/{id}");
    // The agent says that it holds messages with its first lines.
    for _ in 0..2000 {
        let (_, now) = h.send("GET", &chat, None).await;
        if now["session"]["holds"] == true {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let queue_id = "7b0c6c4e-59a0-4d0a-9a53-0d1f6a8f4c11";
    let queued = json!({ "text": "and the tests", "queue_id": queue_id });

    let messages = format!("{chat}/messages");
    let (status, item) = h.send("POST", &messages, Some(queued.clone())).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    assert!(item.is_null(), "{item}");
    // It is not in the transcript: the agent has not read it.
    let (_, now) = h.send("GET", &chat, None).await;
    let said = |transcript: &Value| {
        let items = transcript["items"].as_array().unwrap();
        items.iter().filter(|item| item["type"] == "user").count()
    };
    assert_eq!(said(&now), 1);
    assert_eq!(now["session"]["status"], "working");

    let held = format!("{chat}/queue/{queue_id}");
    let (status, _) = h.send("DELETE", &held, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = h.send("DELETE", &held, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    let bad = json!({ "text": "hello", "queue_id": "one" });
    let (status, error) = h.send("POST", &messages, Some(bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error["message"].as_str().unwrap().contains("UUID"));

    // Held again, and read when the tool call ends: its item has the id.
    let (status, _) = h.send("POST", &messages, Some(queued)).await;
    assert_eq!(status, StatusCode::ACCEPTED);
    let nudge = Some(json!({ "mode": "auto" }));
    h.send("POST", &format!("{chat}/mode"), nudge).await;
    let done = h.wait_for_chat(&id, "done").await;
    let items = done["items"].as_array().unwrap();
    let read = items.iter().find(|item| item["queue_id"] == queue_id);
    assert_eq!(read.unwrap()["text"], "and the tests");
    assert_eq!(said(&done), 2);
}
