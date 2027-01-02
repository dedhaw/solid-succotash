//! Which workspace an agent is attached to, through the HTTP API.
//!
//! The UI attaches an agent to a workspace by comparing the agent's paths
//! (`home`, `worktree`, `spawned`) with the workspace's path as
//! `GET /api/worktrees` lists it, as text. Every test here states something
//! that comparison needs, and that once failed against a live daemon.
//!
//! Real git repositories in a temp directory, the real worktrees service (and
//! its watcher), a fake spawner and the scripted stand-in for Claude Code.

#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::process::Command;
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

/// Runs git for test setup, ignoring the user's and the system's git config.
fn git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=Test", "-c", "user.email=t@example.invalid"])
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

/// A temp directory with a repository in `repo`, by its canonical path (the
/// one git reports: `/private/var/...` on macOS).
fn lab() -> (tempfile::TempDir, PathBuf) {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-q", "-b", "main"]);
    git(&repo, &["commit", "-q", "--allow-empty", "-m", "init"]);
    (tmp, root)
}

/// One daemon on the data directory `root/data`. Building a second one on the
/// same `root` is a restart.
struct Daemon {
    app: Router,
    core: Arc<Core>,
    spawner: Arc<FakeSpawner>,
}

impl Daemon {
    fn on(root: &Path) -> Self {
        let ctx = Context {
            events: EventBus::new(),
            data_dir: root.join("data"),
        };
        let spawner = Arc::new(FakeSpawner::default());
        let worktrees = Arc::new(worktrees::Service::new(ctx.clone()));
        let runner = FakeRunner::default()
            .with("claude", Some("claude 1.0.0"), Some(0))
            .at("claude", "/bin/sh");
        let agents = Arc::new(agents::Service::with_chat_adapters(
            ctx.clone(),
            spawner.clone(),
            Arc::new(runner),
            scripted_claude(),
        ));
        // As `Core::new` does.
        agents.attach_worktrees(worktrees.clone());
        let core = Arc::new(Core {
            changes: Arc::new(changes::Service::new(ctx.clone(), worktrees.clone())),
            statusline: Arc::new(statusline::Service::new(ctx.clone(), worktrees.clone())),
            lsp: Arc::new(lsp::Service::new(ctx.clone(), worktrees.clone())),
            worktrees,
            terminal: Arc::new(terminal::Service::new(ctx.clone())),
            agents,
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
        }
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
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    /// Registers `root/repo` and returns the paths of its worktrees as listed.
    async fn register(&self, root: &Path) -> Vec<String> {
        let (status, _) = self
            .send(
                "POST",
                "/api/worktrees/repos",
                Some(json!({ "path": root.join("repo") })),
            )
            .await;
        assert_eq!(status, StatusCode::OK);
        self.listed().await
    }

    async fn listed(&self) -> Vec<String> {
        let (_, repos) = self.send("GET", "/api/worktrees", None).await;
        repos
            .as_array()
            .unwrap()
            .iter()
            .flat_map(|repo| repo["worktrees"].as_array().unwrap().clone())
            .map(|worktree| worktree["path"].as_str().unwrap().to_string())
            .collect()
    }

    async fn sessions(&self) -> Value {
        self.send("GET", "/api/agents/sessions", None).await.1
    }

    /// Polls until the first terminal session's `spawned` is `wanted`, for at
    /// most `limit`. Returns what it was last.
    async fn spawned_becomes(&self, wanted: &Value, limit: Duration) -> Value {
        let until = tokio::time::Instant::now() + limit;
        loop {
            let spawned = self.sessions().await[0]["spawned"].clone();
            if spawned == *wanted || tokio::time::Instant::now() >= until {
                return spawned;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

fn text(path: &Path) -> String {
    path.to_str().unwrap().to_string()
}

/// Other spellings of the directory `repo`: with a trailing slash, with `/.`,
/// and through a symlink (what `/tmp` and `/var` are on macOS).
fn spellings(root: &Path) -> Vec<String> {
    let repo = root.join("repo");
    let link = root.join("link");
    if !link.exists() {
        std::os::unix::fs::symlink(&repo, &link).unwrap();
    }
    vec![
        format!("{}/", repo.display()),
        format!("{}/.", repo.display()),
        text(&link),
    ]
}

/// A session started with `/var/...` while git lists `/private/var/...`, or
/// with a trailing slash, has the listed path all the same: with the spelling
/// it was given it matched no listed worktree and showed in no workspace.
#[tokio::test]
async fn a_terminal_session_has_its_worktrees_listed_path_however_it_was_spelled() {
    let (_tmp, root) = lab();
    let daemon = Daemon::on(&root);
    let listed = daemon.register(&root).await;
    assert_eq!(listed, [text(&root.join("repo"))]);

    for spelling in spellings(&root) {
        let (status, session) = daemon
            .send(
                "POST",
                "/api/agents/sessions",
                Some(json!({ "provider": "claude", "worktree": spelling })),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{session}");
        assert_eq!(
            session["worktree"], listed[0],
            "started with {spelling:?}: the session's worktree is not the listed path, \
             so no workspace shows it"
        );
    }
}

/// The same for a chat.
#[tokio::test]
async fn a_chat_has_its_worktrees_listed_path_however_it_was_spelled() {
    let (_tmp, root) = lab();
    let daemon = Daemon::on(&root);
    let listed = daemon.register(&root).await;

    let mut wrong = Vec::new();
    for spelling in spellings(&root) {
        let (status, chat) = daemon
            .send(
                "POST",
                "/api/agents/chats",
                Some(json!({ "provider": "claude", "worktree": spelling })),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{chat}");
        if chat["worktree"] != listed[0] {
            wrong.push((spelling, chat["worktree"].clone()));
        }
        let id = chat["id"].as_str().unwrap();
        daemon
            .send("DELETE", &format!("/api/agents/chats/{id}"), None)
            .await;
    }
    assert!(
        wrong.is_empty(),
        "chats whose worktree is not the listed path {:?}: {wrong:?}",
        listed[0]
    );
}

/// docs/features/agents.md: handing a chat "the worktree the chat started in,
/// or one it already has, changes nothing", however the path is spelled.
#[tokio::test]
async fn handing_a_chat_its_own_worktree_under_another_spelling_changes_nothing() {
    let (_tmp, root) = lab();
    let daemon = Daemon::on(&root);
    let listed = daemon.register(&root).await;
    let (_, chat) = daemon
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": listed[0] })),
        )
        .await;
    let id = chat["id"].as_str().unwrap().to_string();
    let uri = format!("/api/agents/chats/{id}/worktrees");

    let mut last = Value::Null;
    for spelling in spellings(&root) {
        let (status, session) = daemon
            .send("POST", &uri, Some(json!({ "path": spelling })))
            .await;
        assert_eq!(status, StatusCode::OK, "{session}");
        last = session["spawned"].clone();
    }
    daemon
        .send("DELETE", &format!("/api/agents/chats/{id}"), None)
        .await;
    assert_eq!(
        last,
        json!([]),
        "the chat's own worktree was added to its `spawned` under other spellings"
    );
}

/// A worktree has one agent: handing a chat one that another agent made is
/// refused, so it is never in the `spawned` of two agents.
#[tokio::test]
async fn a_worktree_one_agent_made_is_not_handed_to_another() {
    let (_tmp, root) = lab();
    let daemon = Daemon::on(&root);
    let listed = daemon.register(&root).await;
    let repo = root.join("repo");

    // A terminal agent, alone in the repository and active, makes a worktree.
    let (_, session) = daemon
        .send(
            "POST",
            "/api/agents/sessions",
            Some(json!({ "provider": "claude", "worktree": listed[0] })),
        )
        .await;
    daemon
        .spawner
        .active_now(session["terminal_id"].as_str().unwrap());
    let made = text(&root.join("made"));
    git(&repo, &["worktree", "add", "-q", "-b", "made", &made]);
    let spawned = daemon
        .spawned_becomes(&json!([made]), Duration::from_secs(30))
        .await;
    assert_eq!(spawned, json!([made]), "setup: the worktree was not linked");
    // The agent made it to work in: that is its home now.
    let sessions = daemon.sessions().await;
    assert_eq!(sessions[0]["home"], json!(made), "{sessions}");
    assert_eq!(sessions[0]["worktree"], json!(listed[0]), "{sessions}");

    // Two chats are each handed that same worktree.
    let mut holders = vec!["terminal session".to_string()];
    for name in ["first chat", "second chat"] {
        let (_, chat) = daemon
            .send(
                "POST",
                "/api/agents/chats",
                Some(json!({ "provider": "claude", "worktree": listed[0] })),
            )
            .await;
        let id = chat["id"].as_str().unwrap().to_string();
        let (_, session) = daemon
            .send(
                "POST",
                &format!("/api/agents/chats/{id}/worktrees"),
                Some(json!({ "path": made })),
            )
            .await;
        if session["spawned"] == json!([made]) {
            holders.push(name.to_string());
        }
        daemon
            .send("POST", &format!("/api/agents/chats/{id}/stop"), None)
            .await;
    }
    assert_eq!(
        holders,
        ["terminal session"],
        "one worktree is in the `spawned` of several agents"
    );
}

/// A spawned worktree removed while the daemon was not running leaves both
/// `GET /spawned` and the session's `spawned`: left there, the old session
/// owned whatever a person later made at that path.
#[tokio::test]
async fn a_worktree_removed_while_the_daemon_was_down_leaves_the_sessions_spawned() {
    let (_tmp, root) = lab();
    let repo = root.join("repo");
    let made = text(&root.join("made"));
    {
        let daemon = Daemon::on(&root);
        let listed = daemon.register(&root).await;
        let (_, session) = daemon
            .send(
                "POST",
                "/api/agents/sessions",
                Some(json!({ "provider": "claude", "worktree": listed[0] })),
            )
            .await;
        daemon
            .spawner
            .active_now(session["terminal_id"].as_str().unwrap());
        git(&repo, &["worktree", "add", "-q", "-b", "made", &made]);
        let spawned = daemon
            .spawned_becomes(&json!([made]), Duration::from_secs(30))
            .await;
        assert_eq!(spawned, json!([made]), "setup: the worktree was not linked");
        daemon.core.shutdown();
    }

    git(&repo, &["worktree", "remove", "--force", &made]);

    let daemon = Daemon::on(&root);
    let (_, record) = daemon.send("GET", "/api/agents/spawned", None).await;
    assert_eq!(record, json!([]), "the record still has the worktree");
    let sessions = daemon.sessions().await;
    assert_eq!(sessions.as_array().unwrap().len(), 1, "{sessions}");
    assert_eq!(
        sessions[0]["spawned"],
        json!([]),
        "the session still lists a worktree that was removed while the daemon was down"
    );
}

/// A worktree made by hand is not one of the user's workspaces, until an
/// agent is in it: a chat started there, also after a restart, must be
/// reachable.
#[tokio::test]
async fn a_worktree_a_chat_or_a_running_session_is_in_is_shown() {
    let (_tmp, root) = lab();
    let repo = root.join("repo");
    let by_hand = text(&root.join("by-hand"));
    let other = text(&root.join("other"));
    let daemon = Daemon::on(&root);
    daemon.register(&root).await;
    git(&repo, &["worktree", "add", "-q", "-b", "by-hand", &by_hand]);
    git(&repo, &["worktree", "add", "-q", "-b", "other", &other]);
    let shown = |daemon: &Daemon, path: String| {
        let app = daemon.app.clone();
        async move {
            let request = Request::builder()
                .uri("/api/worktrees")
                .body(Body::empty())
                .unwrap();
            let response = app.oneshot(request).await.unwrap();
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let repos: Value = serde_json::from_slice(&bytes).unwrap();
            let worktrees = repos[0]["worktrees"].as_array().unwrap().clone();
            let worktree = worktrees.iter().find(|worktree| worktree["path"] == path);
            worktree.map(|worktree| worktree["shown"] == true)
        }
    };
    assert_eq!(shown(&daemon, by_hand.clone()).await, Some(false));

    let (status, chat) = daemon
        .send(
            "POST",
            "/api/agents/chats",
            Some(json!({ "provider": "claude", "worktree": by_hand })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED, "{chat}");
    assert_eq!(shown(&daemon, by_hand.clone()).await, Some(true));
    assert_eq!(shown(&daemon, other.clone()).await, Some(false));

    // A terminal session too.
    let (status, _) = daemon
        .send(
            "POST",
            "/api/agents/sessions",
            Some(json!({ "provider": "claude", "worktree": other })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(shown(&daemon, other.clone()).await, Some(true));
}
