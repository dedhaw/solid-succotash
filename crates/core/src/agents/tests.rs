//! Service tests. Nothing here runs a real CLI: processes are started through
//! `FakeSpawner` and inspected through `FakeRunner`.

use std::path::PathBuf;
use std::time::Duration;

use serde_json::{json, Value};
use tokio::sync::broadcast;

use super::testing::{FakeRunner, FakeSpawner, FAKE_PATH};
use super::*;

struct Fixture {
    service: Service,
    spawner: Arc<FakeSpawner>,
    runner: Arc<FakeRunner>,
    events: EventBus,
    /// Data dir and a directory to use as a worktree.
    tmp: tempfile::TempDir,
}

impl Fixture {
    fn new(runner: FakeRunner) -> Self {
        Self::build(runner, |_| FakeSpawner::default())
    }

    fn build(runner: FakeRunner, spawner: impl FnOnce(&EventBus) -> FakeSpawner) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(tmp.path().join("wt-a")).unwrap();
        std::fs::create_dir_all(tmp.path().join("wt-b")).unwrap();
        Self::build_in(tmp, runner, spawner)
    }

    /// What restarting the daemon does to this service: the old one is gone
    /// and a new one is built on the same data directory.
    fn restart(self, runner: FakeRunner) -> Self {
        self.restart_with(runner, |_| FakeSpawner::default())
    }

    fn restart_with(
        self,
        runner: FakeRunner,
        spawner: impl FnOnce(&EventBus) -> FakeSpawner,
    ) -> Self {
        let Fixture { service, tmp, .. } = self;
        drop(service);
        Self::build_in(tmp, runner, spawner)
    }

    fn sessions_file(&self) -> PathBuf {
        self.root().join("data/agents").join(SESSIONS_FILE)
    }

    fn build_in(
        tmp: tempfile::TempDir,
        runner: FakeRunner,
        spawner: impl FnOnce(&EventBus) -> FakeSpawner,
    ) -> Self {
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let spawner = Arc::new(spawner(&ctx.events));
        let runner = Arc::new(runner);
        Self {
            events: ctx.events.clone(),
            service: Service::with_runner(ctx, spawner.clone(), runner.clone()),
            spawner,
            runner,
            tmp,
        }
    }

    /// The temporary directory as the file system names it, which is how
    /// the service names worktrees.
    fn root(&self) -> PathBuf {
        self.tmp.path().canonicalize().unwrap()
    }

    fn worktree(&self, name: &str) -> String {
        self.root().join(name).to_str().unwrap().to_string()
    }

    fn request(&self, provider: &str) -> StartSession {
        StartSession {
            provider: provider.into(),
            worktree: self.worktree("wt-a"),
            prompt: None,
            title: None,
            model: None,
            effort: None,
        }
    }

    fn write_user_providers(&self, text: &str) {
        let dir = self.root().join("data/agents");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(providers::USER_PROVIDERS_FILE), text).unwrap();
    }

    fn exit(&self, terminal_id: &str, exit_code: Option<i32>) {
        self.events.publish(
            "terminal",
            "exited",
            json!({ "id": terminal_id, "exit_code": exit_code }),
        );
    }
}

impl Fixture {
    /// Says, as the worktrees feature would, that a worktree `name` was made
    /// outside the app in the repository whose worktrees are `wt-a` and `wt-b`.
    fn worktree_created(&self, name: &str) {
        self.events.publish(
            "worktrees",
            "created",
            json!({
                "repo": self.worktree("wt-a"),
                "repo_id": "r1",
                "path": self.worktree(name),
                "branch": format!("feat/{name}"),
                "origin": "external",
                "worktrees": [self.worktree("wt-a"), self.worktree("wt-b"), self.worktree(name)],
            }),
        );
    }

    async fn start_in(&self, provider: &str, worktree: &str) -> Session {
        let mut request = self.request(provider);
        request.worktree = self.worktree(worktree);
        self.service.start(request).await.unwrap()
    }

    /// Like `start_in`, with the agent's terminal printing something just now.
    async fn start_active_in(&self, provider: &str, worktree: &str) -> Session {
        let session = self.start_in(provider, worktree).await;
        self.spawner.active_now(&session.terminal_id);
        session
    }

    fn spawned_file(&self) -> PathBuf {
        self.root().join("data/agents").join(SPAWNED_FILE)
    }

    /// What `GET /api/agents/spawned` answers, as (path, provider).
    fn remembered(&self) -> Vec<(String, String)> {
        let spawned = self.service.spawned();
        spawned.into_iter().map(|w| (w.path, w.provider)).collect()
    }

    async fn spawned(&self) -> Vec<Vec<String>> {
        let sessions = self.service.sessions().await;
        sessions.into_iter().map(|s| s.spawned).collect()
    }
}

fn all_installed() -> FakeRunner {
    FakeRunner::default()
        .with("claude", Some("2.1.0 (Claude Code)"), Some(0))
        .with("codex", Some("codex-cli 0.179.0"), Some(1))
        .with("opencode", Some("opencode v2.5.1"), Some(0))
        .with("agy", Some("1.6.6"), Some(0))
}

/// The next `agents` event of `kind`. It comes at once; the limit only stops
/// a test that will never get one, so it is far longer than a busy machine
/// needs.
async fn next_agents_event(events: &mut broadcast::Receiver<Event>, kind: &str) -> Event {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.topic == "agents" && event.kind == kind {
                return event;
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("no agents/{kind} event"))
}

/// Waits until the service has handled everything published on `events` so
/// far. It answers a barrier event in turn, so this does not depend on how
/// fast the machine is.
pub(super) async fn settle(events: &EventBus) {
    let mut answers = events.subscribe();
    let id = uuid::Uuid::new_v4().to_string();
    events.publish("test", "barrier", json!({ "id": id }));
    loop {
        match answers.recv().await {
            Ok(event) if event.kind == "passed" && event.payload["id"] == id.as_str() => return,
            Ok(_) | Err(broadcast::error::RecvError::Lagged(_)) => {}
            Err(broadcast::error::RecvError::Closed) => panic!("the event bus closed"),
        }
    }
}

#[tokio::test]
async fn providers_report_install_version_and_sign_in_state() {
    let fx = Fixture::new(all_installed());
    let providers = fx.service.providers().await;
    let by_id = |id: &str| providers.iter().find(|p| p.id == id).unwrap().clone();

    let claude = by_id("claude");
    assert!(claude.installed && claude.builtin && claude.can_login && claude.can_logout);
    assert_eq!(claude.name, "Claude Code");
    assert_eq!(claude.version.as_deref(), Some("2.1.0 (Claude Code)"));
    assert_eq!(claude.auth, AuthStatus::SignedIn);

    assert_eq!(by_id("codex").auth, AuthStatus::SignedOut);

    // opencode has no yes/no status command, so its exit code is never asked for.
    let opencode = by_id("opencode");
    assert!(opencode.installed);
    assert_eq!(opencode.auth, AuthStatus::Unknown);

    let agy = by_id("agy");
    assert!(agy.installed && agy.builtin && agy.can_login);
    assert_eq!(agy.name, "Antigravity");
    assert_eq!(agy.version.as_deref(), Some("1.6.6"));
    assert_eq!(agy.auth, AuthStatus::SignedIn);

    let gemini = by_id("gemini");
    assert!(!gemini.installed);
    // Gemini CLI has no sign-out command.
    assert!(gemini.can_login && !gemini.can_logout);
    assert_eq!(gemini.version, None);
    assert_eq!(gemini.auth, AuthStatus::Unknown);

    let mut calls = fx.runner.calls();
    calls.sort();
    assert_eq!(
        calls,
        [
            "/fake/bin/agy --version",
            "/fake/bin/agy login --status",
            "/fake/bin/claude --version",
            "/fake/bin/claude auth status",
            "/fake/bin/codex --version",
            "/fake/bin/codex login status",
            "/fake/bin/opencode --version",
        ]
    );
}

#[tokio::test]
async fn a_status_command_that_cannot_run_means_unknown_not_signed_out() {
    let fx = Fixture::new(FakeRunner::default().with("claude", None, None));
    let providers = fx.service.providers().await;
    let claude = providers.iter().find(|p| p.id == "claude").unwrap();
    assert!(claude.installed);
    assert_eq!(claude.version, None);
    assert_eq!(claude.auth, AuthStatus::Unknown);
}

#[tokio::test]
async fn user_defined_providers_are_listed_and_can_start_sessions() {
    let fx = Fixture::new(FakeRunner::default().with("aider", Some("aider 1.0"), Some(0)));
    fx.write_user_providers(
        r#"
        [[provider]]
        name = "Aider"
        program = "aider"
        args = ["--no-auto-commits"]
        prompt_flag = "--message"
        "#,
    );

    let providers = fx.service.providers().await;
    let aider = providers.iter().find(|p| p.id == "aider").unwrap();
    assert!(aider.installed && !aider.builtin && !aider.can_login && !aider.can_logout);
    assert_eq!(aider.version.as_deref(), Some("aider 1.0"));
    assert_eq!(aider.auth, AuthStatus::Unknown);

    let mut request = fx.request("aider");
    request.prompt = Some("tidy up".into());
    fx.service.start(request).await.unwrap();
    assert_eq!(
        fx.spawner.requests()[0].args,
        ["--no-auto-commits", "--message", "tidy up"]
    );
}

#[tokio::test]
async fn starting_a_session_spawns_the_agent_in_the_worktree_and_announces_it() {
    let fx = Fixture::new(all_installed());
    let mut events = fx.events.subscribe();
    let mut request = fx.request("claude");
    request.prompt = Some("  Fix the flaky test\nand explain why  ".into());

    let session = fx.service.start(request).await.unwrap();

    assert_eq!(session.provider, "claude");
    assert_eq!(session.worktree, fx.worktree("wt-a"));
    assert_eq!(session.terminal_id, "t1");
    assert_eq!(session.title, "Fix the flaky test");
    assert_eq!(session.status, SessionStatus::Running);
    assert_eq!(session.exit_code, None);
    assert!(session.started_at_ms > 0);

    assert_eq!(
        fx.spawner.requests(),
        [SpawnRequest {
            cwd: PathBuf::from(fx.worktree("wt-a")),
            program: "/fake/bin/claude".into(),
            args: vec!["--".into(), "Fix the flaky test\nand explain why".into()],
            env: vec![("PATH".into(), FAKE_PATH.into())],
            title: Some("Fix the flaky test".into()),
            reports: true,
        }]
    );

    let started = next_agents_event(&mut events, "started").await;
    assert_eq!(
        started.payload,
        json!({
            "id": session.id,
            "provider": "claude",
            "worktree": fx.worktree("wt-a"),
            "terminal_id": "t1",
        })
    );
    assert_eq!(fx.service.sessions().await, [session]);
}

#[tokio::test]
async fn antigravity_starts_with_its_interactive_prompt_flag() {
    let fx = Fixture::new(all_installed());
    let mut request = fx.request("agy");
    request.prompt = Some("Fix the flaky test".into());

    let session = fx.service.start(request).await.unwrap();

    assert_eq!(session.provider, "agy");
    let requests = fx.spawner.requests();
    assert_eq!(requests[0].program, "/fake/bin/agy");
    assert_eq!(
        requests[0].args,
        ["--no-server", "--prompt-interactive", "Fix the flaky test"]
    );

    let idle = fx.service.start(fx.request("agy")).await.unwrap();
    assert_eq!(idle.title, "Antigravity");
    assert_eq!(fx.spawner.requests()[1].args, ["--no-server"]);
}

#[tokio::test]
async fn titles_default_to_the_provider_and_long_prompts_are_shortened() {
    let fx = Fixture::new(all_installed());
    let plain = fx.service.start(fx.request("codex")).await.unwrap();
    assert_eq!(plain.title, "Codex");
    assert_eq!(fx.spawner.requests()[0].args, ["--no-daemon"]);

    let mut long = fx.request("codex");
    long.prompt = Some("word ".repeat(40));
    let long = fx.service.start(long).await.unwrap();
    assert_eq!(long.title.chars().count(), 60);
    assert!(long.title.ends_with('…'));

    let mut named = fx.request("codex");
    named.prompt = Some("do things".into());
    named.title = Some("  Refactor\tauth ".into());
    assert_eq!(
        fx.service.start(named).await.unwrap().title,
        "Refactor auth"
    );
}

#[tokio::test]
async fn finished_has_the_name_a_user_provider_has_now_or_its_id() {
    let fx = Fixture::new(all_installed());
    let define = |name: &str| {
        let entry = format!("[[provider]]\nid = \"mine\"\nname = \"{name}\"\nprogram = \"agy\"\n");
        fx.write_user_providers(&entry);
    };
    define("My Agent");
    fx.service.start(fx.request("mine")).await.unwrap();
    fx.service.start(fx.request("mine")).await.unwrap();
    let mut events = fx.events.subscribe();
    fx.exit("t1", Some(0));
    let finished = next_agents_event(&mut events, "finished").await;
    assert_eq!(finished.payload["provider_name"], "My Agent");

    fx.write_user_providers("");
    fx.exit("t2", Some(0));
    let finished = next_agents_event(&mut events, "finished").await;
    assert_eq!(finished.payload["provider_name"], "mine");
}

#[tokio::test]
async fn finished_says_when_an_agent_crashed() {
    let fx = Fixture::new(all_installed());
    let session = fx.service.start(fx.request("codex")).await.unwrap();
    let mut events = fx.events.subscribe();
    let exited = json!({ "id": session.terminal_id, "exit_code": null, "crashed": true });
    fx.events.publish("terminal", "exited", exited);
    let finished = next_agents_event(&mut events, "finished").await;
    assert_eq!(finished.payload["crashed"], true);
    assert_eq!(finished.payload["exit_code"], json!(null));
    assert_eq!(fx.service.sessions().await[0].status, SessionStatus::Failed);
}

#[tokio::test]
async fn a_clean_exit_finishes_the_session_and_publishes_finished() {
    let fx = Fixture::new(all_installed());
    let session = fx.service.start(fx.request("claude")).await.unwrap();
    let mut events = fx.events.subscribe();

    fx.exit("t1", Some(0));

    let finished = next_agents_event(&mut events, "finished").await;
    assert_eq!(
        finished.payload,
        json!({
            "id": session.id,
            "provider": "claude",
            "provider_name": "Claude Code",
            "worktree": fx.worktree("wt-a"),
            "exit_code": 0,
        })
    );
    let sessions = fx.service.sessions().await;
    assert_eq!(sessions[0].status, SessionStatus::Finished);
    assert_eq!(sessions[0].exit_code, Some(0));
}

#[tokio::test]
async fn what_an_agent_says_it_is_doing_is_listed_until_it_ends_and_never_saved() {
    let fx = Fixture::new(all_installed());
    let mut events = fx.events.subscribe();
    let session = fx.service.start(fx.request("codex")).await.unwrap();
    assert_eq!(fx.service.sessions().await[0].report, None);

    let waits = workspace_protocol::agents::AgentReport {
        state: workspace_protocol::agents::AgentState::Needs,
        question: false,
        message: None,
        at_ms: 5,
    };
    fx.spawner.say(&session.terminal_id, waits.clone());
    let changed = json!({ "id": session.terminal_id });
    fx.events.publish("terminal", "status", changed);
    let told = next_agents_event(&mut events, "status").await;
    assert_eq!(
        told.payload,
        json!({ "id": session.id, "provider": "codex", "worktree": session.worktree })
    );
    assert_eq!(fx.service.sessions().await[0].report, Some(waits));
    let saved = std::fs::read_to_string(fx.root().join("data/agents/sessions.json")).unwrap();
    assert!(!saved.contains("report"), "{saved}");

    fx.exit(&session.terminal_id, Some(0));
    next_agents_event(&mut events, "finished").await;
    assert_eq!(fx.service.sessions().await[0].report, None);
}

#[tokio::test]
async fn a_non_zero_exit_or_a_kill_marks_the_session_failed() {
    let fx = Fixture::new(all_installed());
    fx.service.start(fx.request("claude")).await.unwrap();
    fx.service.start(fx.request("codex")).await.unwrap();
    let mut events = fx.events.subscribe();

    fx.exit("t1", Some(2));
    assert_eq!(
        next_agents_event(&mut events, "finished").await.payload["exit_code"],
        2
    );
    fx.exit("t2", None);
    assert_eq!(
        next_agents_event(&mut events, "finished").await.payload["exit_code"],
        serde_json::Value::Null
    );

    let sessions = fx.service.sessions().await;
    assert_eq!(sessions[0].status, SessionStatus::Failed);
    assert_eq!(sessions[0].exit_code, Some(2));
    assert_eq!(sessions[1].status, SessionStatus::Failed);
    assert_eq!(sessions[1].exit_code, None);
}

#[tokio::test]
async fn several_sessions_run_at_once_and_end_independently() {
    let fx = Fixture::new(all_installed());
    let first = fx.service.start(fx.request("claude")).await.unwrap();
    let mut second = fx.request("codex");
    second.worktree = fx.worktree("wt-b");
    let second = fx.service.start(second).await.unwrap();
    let mut events = fx.events.subscribe();

    fx.exit(&second.terminal_id, Some(0));
    let finished = next_agents_event(&mut events, "finished").await;
    assert_eq!(finished.payload["id"], second.id);
    assert_eq!(finished.payload["worktree"], fx.worktree("wt-b"));

    let sessions = fx.service.sessions().await;
    assert_eq!(sessions.len(), 2);
    assert_eq!(sessions[0].id, first.id);
    assert_eq!(sessions[0].status, SessionStatus::Running);
    assert_eq!(sessions[1].status, SessionStatus::Finished);
}

#[tokio::test]
async fn exits_of_other_terminals_and_repeated_exits_are_ignored() {
    let fx = Fixture::new(all_installed());
    fx.service.start(fx.request("claude")).await.unwrap();
    let mut events = fx.events.subscribe();

    fx.exit("some-shell", Some(0));
    fx.events
        .publish("terminal", "exited", json!({ "exit_code": 0 }));
    fx.events
        .publish("terminal", "created", json!({ "id": "t1" }));
    settle(&fx.events).await;
    assert_eq!(
        fx.service.sessions().await[0].status,
        SessionStatus::Running
    );

    fx.exit("t1", Some(0));
    next_agents_event(&mut events, "finished").await;
    fx.exit("t1", Some(9));
    settle(&fx.events).await;
    assert_eq!(fx.service.sessions().await[0].exit_code, Some(0));
    while let Ok(event) = events.try_recv() {
        assert_ne!(
            event.topic, "agents",
            "a second finished event was published"
        );
    }
}

#[tokio::test]
async fn a_process_that_exits_before_spawn_returns_is_still_recorded_as_ended() {
    let fx = Fixture::build(all_installed(), |events| {
        FakeSpawner::exiting_at_once(events, 127)
    });
    let mut events = fx.events.subscribe();

    let session = fx.service.start(fx.request("claude")).await.unwrap();

    let finished = next_agents_event(&mut events, "finished").await;
    assert_eq!(finished.payload["id"], session.id);
    let sessions = fx.service.sessions().await;
    assert_eq!(sessions[0].status, SessionStatus::Failed);
    assert_eq!(sessions[0].exit_code, Some(127));
}

#[tokio::test]
async fn invalid_start_requests_are_rejected_before_anything_is_spawned() {
    let fx = Fixture::new(all_installed());
    let file = fx.root().join("a-file");
    std::fs::write(&file, "x").unwrap();

    let mut unknown = fx.request("nope");
    unknown.provider = "nope".into();
    assert!(matches!(
        fx.service.start(unknown).await,
        Err(Error::NotFound(_))
    ));

    let mut cases: Vec<(StartSession, &str)> = Vec::new();
    let mut relative = fx.request("claude");
    relative.worktree = "relative/path".into();
    cases.push((relative, "absolute"));
    let mut empty = fx.request("claude");
    empty.worktree = String::new();
    cases.push((empty, "required"));
    let mut missing = fx.request("claude");
    missing.worktree = fx.worktree("does-not-exist");
    cases.push((missing, "not a directory"));
    let mut not_dir = fx.request("claude");
    not_dir.worktree = file.to_str().unwrap().into();
    cases.push((not_dir, "not a directory"));
    let mut long_prompt = fx.request("claude");
    long_prompt.prompt = Some("x".repeat(MAX_PROMPT_BYTES + 1));
    cases.push((long_prompt, "too long"));
    let mut nul_prompt = fx.request("claude");
    nul_prompt.prompt = Some("a\0b".into());
    cases.push((nul_prompt, "NUL"));
    let mut long_title = fx.request("claude");
    long_title.title = Some("t".repeat(MAX_TITLE_CHARS + 1));
    cases.push((long_title, "title"));
    cases.push((fx.request("gemini"), "not installed"));

    for (request, expected) in cases {
        match fx.service.start(request).await {
            Err(Error::Invalid(message)) => assert!(
                message.contains(expected),
                "{message:?} should mention {expected:?}"
            ),
            other => panic!("expected Invalid mentioning {expected:?}, got {other:?}"),
        }
    }
    assert!(fx.spawner.requests().is_empty());
    assert!(fx.service.sessions().await.is_empty());
}

#[tokio::test]
async fn a_blank_prompt_starts_the_agent_idle() {
    let fx = Fixture::new(all_installed());
    let mut request = fx.request("claude");
    request.prompt = Some("   \n".into());
    let session = fx.service.start(request).await.unwrap();
    assert_eq!(session.title, "Claude Code");
    assert!(fx.spawner.requests()[0].args.is_empty());
}

#[tokio::test]
async fn a_spawn_failure_is_returned_and_leaves_no_session_or_event() {
    let fx = Fixture::build(all_installed(), |_| FakeSpawner::failing());
    let mut events = fx.events.subscribe();
    let error = fx.service.start(fx.request("claude")).await.unwrap_err();
    assert!(error.to_string().contains("no pty available"));
    assert!(fx.service.sessions().await.is_empty());
    assert!(events.try_recv().is_err());
}

#[tokio::test]
async fn only_ended_sessions_can_be_forgotten() {
    let fx = Fixture::new(all_installed());
    let session = fx.service.start(fx.request("claude")).await.unwrap();
    let mut events = fx.events.subscribe();

    assert!(matches!(
        fx.service.forget(&session.id).await,
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        fx.service.forget("no-such-session").await,
        Err(Error::NotFound(_))
    ));

    fx.exit("t1", Some(0));
    next_agents_event(&mut events, "finished").await;
    fx.service.forget(&session.id).await.unwrap();
    assert!(fx.service.sessions().await.is_empty());
}

#[tokio::test]
async fn login_starts_the_providers_own_sign_in_command_in_a_terminal() {
    let fx = Fixture::new(all_installed());
    let login = fx.service.login("claude").await.unwrap();
    assert_eq!(login.terminal_id, "t1");

    let requests = fx.spawner.requests();
    assert_eq!(requests[0].program, "/fake/bin/claude");
    assert_eq!(requests[0].args, ["auth", "login"]);
    assert_eq!(requests[0].title.as_deref(), Some("Sign in to Claude Code"));
    // A sign-in is not an agent session.
    assert!(fx.service.sessions().await.is_empty());
    // Starting sign-in runs nothing on its own: no status or version command.
    assert!(fx.runner.calls().is_empty());
}

#[tokio::test]
async fn login_is_refused_when_impossible() {
    let fx = Fixture::new(FakeRunner::default().with("aider", None, None));
    fx.write_user_providers("[[provider]]\nname = \"Aider\"\nprogram = \"aider\"\n");

    assert!(matches!(
        fx.service.login("nope").await,
        Err(Error::NotFound(_))
    ));
    match fx.service.login("claude").await {
        Err(Error::Invalid(message)) => assert!(message.contains("not installed")),
        other => panic!("expected Invalid, got {other:?}"),
    }
    match fx.service.login("aider").await {
        Err(Error::Invalid(message)) => assert!(message.contains("no sign-in command")),
        other => panic!("expected Invalid, got {other:?}"),
    }
    assert!(fx.spawner.requests().is_empty());
}

#[tokio::test]
async fn logout_starts_the_providers_own_sign_out_command_in_a_terminal() {
    let fx = Fixture::new(all_installed());
    let logout = fx.service.logout("claude").await.unwrap();
    assert_eq!(logout.terminal_id, "t1");
    fx.service.logout("agy").await.unwrap();

    let requests = fx.spawner.requests();
    assert_eq!(requests[0].program, "/fake/bin/claude");
    assert_eq!(requests[0].args, ["auth", "logout"]);
    assert_eq!(
        requests[0].title.as_deref(),
        Some("Sign out of Claude Code")
    );
    assert_eq!(requests[0].env, [("PATH".into(), FAKE_PATH.into())]);
    assert_eq!(requests[1].program, "/fake/bin/agy");
    assert_eq!(requests[1].args, ["logout"]);
    assert_eq!(
        requests[1].title.as_deref(),
        Some("Sign out of Antigravity")
    );
    // A sign-out is not an agent session.
    assert!(fx.service.sessions().await.is_empty());
    // Starting sign-out runs nothing on its own: no status or version command.
    assert!(fx.runner.calls().is_empty());
}

#[tokio::test]
async fn a_user_provider_signs_out_with_its_logout_args() {
    let fx = Fixture::new(FakeRunner::default().with("aider", Some("aider 1.0"), Some(0)));
    fx.write_user_providers(
        "[[provider]]\nname = \"Aider\"\nprogram = \"aider\"\nlogout_args = [\"--logout\"]\n",
    );

    let providers = fx.service.providers().await;
    let aider = providers.iter().find(|p| p.id == "aider").unwrap();
    assert!(aider.can_logout && !aider.can_login);

    fx.service.logout("aider").await.unwrap();
    let requests = fx.spawner.requests();
    assert_eq!(requests[0].args, ["--logout"]);
    assert_eq!(requests[0].title.as_deref(), Some("Sign out of Aider"));
}

#[tokio::test]
async fn logout_is_refused_when_impossible() {
    let fx = Fixture::new(
        FakeRunner::default()
            .with("aider", None, None)
            .with("gemini", None, None),
    );
    fx.write_user_providers("[[provider]]\nname = \"Aider\"\nprogram = \"aider\"\n");

    assert!(matches!(
        fx.service.logout("nope").await,
        Err(Error::NotFound(_))
    ));
    match fx.service.logout("claude").await {
        Err(Error::Invalid(message)) => assert!(message.contains("not installed")),
        other => panic!("expected Invalid, got {other:?}"),
    }
    // Installed, but with no sign-out command: a built-in and a user provider.
    for id in ["gemini", "aider"] {
        match fx.service.logout(id).await {
            Err(Error::Invalid(message)) => {
                assert!(message.contains("no sign-out command"), "{id}: {message:?}")
            }
            other => panic!("expected Invalid for {id}, got {other:?}"),
        }
    }
    assert!(fx.spawner.requests().is_empty());
}

#[tokio::test]
async fn a_worktree_made_outside_the_app_is_linked_to_the_only_agent_there_if_it_was_active() {
    let fx = Fixture::new(all_installed());
    let session = fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();

    fx.worktree_created("wt-new");

    let event = next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(
        event.payload,
        json!({
            "repo": fx.worktree("wt-a"),
            "path": fx.worktree("wt-new"),
            "branch": "feat/wt-new",
            "agent": {
                "kind": "terminal",
                "id": session.id,
                "provider": "claude",
                "worktree": fx.worktree("wt-a"),
            },
            "moved": true,
            "from": fx.worktree("wt-a"),
            // No worktrees feature here to join one.
            "workspace": "",
        })
    );
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
}

impl Fixture {
    async fn homes(&self) -> Vec<String> {
        let sessions = self.service.sessions().await;
        sessions.into_iter().map(|s| s.home).collect()
    }

    /// Says that worktree `name` of the repository `wt-a` was removed.
    fn worktree_removed(&self, name: &str) {
        self.events.publish(
            "worktrees",
            "removed",
            json!({ "repo": self.worktree("wt-a"), "repo_id": "r1", "path": self.worktree(name) }),
        );
    }

    /// The `agents` events of the kinds that tell where an agent is, as
    /// (kind, payload), once everything published so far has been handled.
    async fn whereabouts(&self, events: &mut broadcast::Receiver<Event>) -> Vec<(String, Value)> {
        settle(&self.events).await;
        let mut said = Vec::new();
        while let Ok(event) = events.try_recv() {
            if event.topic == "agents" && ["moved", "worktree_spawned"].contains(&&*event.kind) {
                said.push((event.kind, event.payload));
            }
        }
        said
    }
}

/// An agent that makes a worktree to work in belongs there from then on:
/// its home changes, that is saved and announced, and only then is the
/// worktree announced as its own.
#[tokio::test]
async fn an_agent_in_a_terminal_moves_to_the_worktree_it_makes() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    let session = fx.start_active_in("claude", "wt-a").await;
    assert_eq!(session.home, fx.worktree("wt-a"));
    let mut events = fx.events.subscribe();

    fx.worktree_created("wt-new");

    let said = fx.whereabouts(&mut events).await;
    let kinds: Vec<&str> = said.iter().map(|(kind, _)| kind.as_str()).collect();
    assert_eq!(kinds, ["moved", "worktree_spawned"]);
    assert_eq!(
        said[0].1,
        json!({ "id": session.id, "provider": "claude", "home": fx.worktree("wt-new") })
    );
    assert_eq!(said[1].1["moved"], true);
    assert_eq!(said[1].1["from"], fx.worktree("wt-a").as_str());
    // Where it was started does not change.
    assert_eq!(said[1].1["agent"]["worktree"], fx.worktree("wt-a").as_str());
    let now = &fx.service.sessions().await[0];
    assert_eq!(now.home, fx.worktree("wt-new"));
    assert_eq!(now.worktree, fx.worktree("wt-a"));

    // It is on disk, and still so after a restart.
    let saved: Value = serde_json::from_slice(&std::fs::read(fx.sessions_file()).unwrap()).unwrap();
    assert_eq!(saved[0]["home"], fx.worktree("wt-new").as_str());
    let fx = fx.restart(all_installed());
    assert_eq!(fx.homes().await, [fx.worktree("wt-new")]);
    // Started again where it began: `--continue` finds the conversation in
    // that directory only. It stays listed in its home.
    let respawns = fx.spawner.respawns();
    assert_eq!(respawns.len(), 1);
    assert_eq!(respawns[0].1.cwd, PathBuf::from(fx.worktree("wt-a")));
    assert_eq!(respawns[0].1.args, ["--continue"]);
    let now = &fx.service.sessions().await[0];
    assert_eq!(now.status, SessionStatus::Running);
    assert_eq!(now.worktree, fx.worktree("wt-a"));
}

/// Each later worktree it makes to work in moves it again, and `from` says
/// where it was.
#[tokio::test]
async fn an_agent_moves_again_with_each_worktree_it_makes_later() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();

    let mut from = Vec::new();
    for name in ["wt-1", "wt-2", "wt-3"] {
        fx.worktree_created(name);
        let event = next_agents_event(&mut events, "worktree_spawned").await;
        assert_eq!(event.payload["moved"], true, "{name}");
        from.push(event.payload["from"].clone());
        assert_eq!(fx.homes().await, [fx.worktree(name)]);
        // As if it had been made a while ago.
        fx.service.age_links(FAN_OUT_WINDOW_MS);
    }
    assert_eq!(
        from,
        [
            fx.worktree("wt-a"),
            fx.worktree("wt-1"),
            fx.worktree("wt-2")
        ]
    );
}

/// Several worktrees at once are work being handed out: the agent stays
/// where it was before the first of them, and the move the first one made
/// is taken back and announced.
#[tokio::test]
async fn an_agent_that_makes_several_worktrees_at_once_stays_where_it_was() {
    let fx = Fixture::new(all_installed());
    let session = fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();

    fx.worktree_created("wt-1");
    fx.worktree_created("wt-2");
    let said = fx.whereabouts(&mut events).await;
    let moved = |home: &str| {
        let home = fx.worktree(home);
        (
            "moved".to_string(),
            json!({ "id": session.id, "provider": "claude", "home": home }),
        )
    };
    let facts: Vec<(&str, Value, Value)> = said
        .iter()
        .filter(|(kind, _)| kind == "worktree_spawned")
        .map(|(_, payload)| {
            let path = payload["path"].as_str().unwrap();
            (path, payload["moved"].clone(), payload["from"].clone())
        })
        .collect();
    assert_eq!(
        facts,
        [
            (
                &*fx.worktree("wt-1"),
                json!(true),
                json!(fx.worktree("wt-a"))
            ),
            (
                &*fx.worktree("wt-2"),
                json!(false),
                json!(fx.worktree("wt-1"))
            ),
        ]
    );
    // Each change of home is said before the worktree it came with.
    assert_eq!(said[0], moved("wt-1"));
    assert_eq!(said[2], moved("wt-a"));
    assert_eq!(said.len(), 4);
    assert_eq!(fx.homes().await, [fx.worktree("wt-a")]);

    // A third one changes nothing more.
    fx.worktree_created("wt-3");
    let said = fx.whereabouts(&mut events).await;
    assert_eq!(said.len(), 1, "{said:?}");
    assert_eq!(said[0].1["moved"], false);
    assert_eq!(said[0].1["from"], fx.worktree("wt-a").as_str());
    assert_eq!(fx.homes().await, [fx.worktree("wt-a")]);
    assert_eq!(fx.spawned().await[0].len(), 3);
    let saved = std::fs::read_to_string(fx.sessions_file()).unwrap();
    let saved: Value = serde_json::from_str(&saved).unwrap();
    assert_eq!(saved[0]["home"], fx.worktree("wt-a").as_str());

    // Later, one by itself moves it as usual.
    fx.service.age_links(FAN_OUT_WINDOW_MS);
    fx.worktree_created("wt-4");
    let said = fx.whereabouts(&mut events).await;
    assert_eq!(said[0], moved("wt-4"));
    assert_eq!(said[1].1["moved"], true);
}

/// The same with the clock left alone: a worktree made once the window has
/// really passed is a move, not part of a burst.
#[tokio::test]
#[ignore = "slow"]
async fn a_worktree_made_after_the_window_has_passed_moves_the_agent() {
    let fx = Fixture::new(all_installed());
    let session = fx.start_active_in("claude", "wt-a").await;
    fx.worktree_created("wt-1");
    settle(&fx.events).await;

    tokio::time::sleep(Duration::from_millis(FAN_OUT_WINDOW_MS + 200)).await;
    fx.spawner.active_now(&session.terminal_id);
    fx.worktree_created("wt-2");
    settle(&fx.events).await;

    assert_eq!(fx.homes().await, [fx.worktree("wt-2")]);
}

/// A burst that follows a move puts the agent back where it had moved to,
/// not where it started.
#[tokio::test]
async fn a_burst_puts_an_agent_back_where_it_was_before_the_burst() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-a").await;
    fx.worktree_created("wt-1");
    settle(&fx.events).await;
    fx.service.age_links(FAN_OUT_WINDOW_MS);

    fx.worktree_created("wt-2");
    fx.worktree_created("wt-3");
    settle(&fx.events).await;

    assert_eq!(fx.homes().await, [fx.worktree("wt-1")]);
}

/// But never into a worktree that was removed in the meantime: then it is
/// back where it started.
#[tokio::test]
async fn a_burst_does_not_put_an_agent_back_into_a_worktree_that_is_gone() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-b").await;
    fx.worktree_created("wt-1");
    settle(&fx.events).await;
    fx.service.age_links(FAN_OUT_WINDOW_MS);
    let mut events = fx.events.subscribe();

    fx.worktree_created("wt-2");
    fx.worktree_removed("wt-1");
    fx.worktree_created("wt-3");

    let said = fx.whereabouts(&mut events).await;
    let last = &said.last().unwrap().1;
    assert_eq!(last["moved"], false);
    assert_eq!(last["from"], fx.worktree("wt-2").as_str());
    assert_eq!(fx.homes().await, [fx.worktree("wt-b")]);
}

/// The worktree an agent moved to is removed: it is back where it started,
/// or in the main worktree when that is gone too.
#[tokio::test]
async fn an_agent_whose_new_home_is_removed_is_back_where_it_started() {
    let fx = Fixture::new(all_installed());
    let session = fx.start_active_in("claude", "wt-b").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.homes().await, [fx.worktree("wt-new")]);

    fx.worktree_removed("wt-new");

    let event = next_agents_event(&mut events, "moved").await;
    assert_eq!(
        event.payload,
        json!({ "id": session.id, "provider": "claude", "home": fx.worktree("wt-b") })
    );
    assert_eq!(fx.homes().await, [fx.worktree("wt-b")]);
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);

    // Where it started goes as well, while it is in a worktree it made.
    fx.service.age_links(FAN_OUT_WINDOW_MS);
    fx.worktree_created("wt-next");
    next_agents_event(&mut events, "worktree_spawned").await;
    std::fs::remove_dir(fx.root().join("wt-b")).unwrap();
    fx.worktree_removed("wt-b");
    fx.worktree_removed("wt-next");
    let event = next_agents_event(&mut events, "moved").await;
    assert_eq!(event.payload["home"], fx.worktree("wt-a").as_str());
}

/// A worktree an agent had moved to that went while the daemon was not
/// running: the agent is back where it started.
#[tokio::test]
async fn a_new_home_that_went_while_the_daemon_was_down_is_not_kept() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    fx.start_active_in("claude", "wt-b").await;
    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    assert_eq!(fx.homes().await, [fx.worktree("wt-new")]);

    std::fs::remove_dir(fx.root().join("wt-new")).unwrap();
    let fx = fx.restart(all_installed());
    assert_eq!(fx.homes().await, [fx.worktree("wt-b")]);
}

#[tokio::test]
async fn a_worktree_made_while_the_only_agent_sat_idle_is_linked_to_nobody() {
    let fx = Fixture::new(all_installed());
    // Its terminal never printed anything: a person made the worktree by hand.
    let session = fx.start_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);

    // Nor does what it printed a while ago count.
    fx.spawner.active_at(
        &session.terminal_id,
        now_ms() - TERMINAL_ACTIVE_WINDOW_MS - 1000,
    );
    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);
    assert!(fx.remembered().is_empty());
    while let Ok(event) = events.try_recv() {
        assert_ne!(event.topic, "agents");
    }

    // Once it is active, the next news of the worktree links it.
    fx.spawner.active_now(&session.terminal_id);
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
}

/// What is logged on this thread (and so by the service's tasks, which a
/// `#[tokio::test]` runs on it) while the guard lives: one line per event,
/// its message then `name=value` for each other field.
struct Logs {
    lines: Arc<StdMutex<Vec<String>>>,
    _guard: tracing::subscriber::DefaultGuard,
}

impl Logs {
    fn capture() -> Self {
        // While only one subscriber exists, `tracing` asks the thread that
        // reaches a log line first whether anybody wants it, and keeps the
        // answer for all threads. Another test's thread says no. With a second
        // one it asks every subscriber there is.
        static SECOND: std::sync::OnceLock<tracing::Dispatch> = std::sync::OnceLock::new();
        SECOND.get_or_init(|| tracing::Dispatch::new(Capture(Arc::default())));
        let lines = Arc::new(StdMutex::new(Vec::new()));
        let subscriber = Capture(lines.clone());
        Self {
            lines,
            _guard: tracing::subscriber::set_default(subscriber),
        }
    }

    /// The lines logged so far that contain `needle`.
    fn with(&self, needle: &str) -> Vec<String> {
        let lines = self.lines.lock().unwrap();
        lines
            .iter()
            .filter(|line| line.contains(needle))
            .cloned()
            .collect()
    }
}

/// A subscriber that keeps `info` events and up as text. No spans.
struct Capture(Arc<StdMutex<Vec<String>>>);

impl tracing::Subscriber for Capture {
    fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
        *metadata.level() <= tracing::Level::INFO
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        struct Line(String);
        impl tracing::field::Visit for Line {
            fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                match field.name() {
                    "message" => self.0.insert_str(0, &format!("{value:?}")),
                    name => self.0.push_str(&format!(" {name}={value:?}")),
                }
            }
        }
        let mut line = Line(String::new());
        event.record(&mut line);
        self.0.lock().unwrap().push(line.0);
    }

    fn enter(&self, _: &tracing::span::Id) {}

    fn exit(&self, _: &tracing::span::Id) {}
}

#[test]
fn a_log_line_another_thread_reached_first_is_still_captured() {
    fn say() {
        tracing::info!("said by two threads");
    }
    let logs = Logs::capture();
    std::thread::spawn(say).join().unwrap();
    say();
    assert_eq!(logs.with("said by two threads").len(), 1);
}

/// Each worktree made outside the app is one line in the log: who was
/// considered, who it went to, and whether the agent moved and why.
#[tokio::test]
async fn crediting_a_new_worktree_is_logged_with_why() {
    let logs = Logs::capture();
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    let session = fx.start_active_in("claude", "wt-a").await;

    fx.worktree_created("wt-new");
    settle(&fx.events).await;

    let lines = logs.with("new worktree credited");
    assert_eq!(lines.len(), 1, "{lines:?}");
    let line = &lines[0];
    assert!(line.contains("new worktree credited to Terminal"), "{line}");
    assert!(line.contains(&format!("agent={}", session.id)), "{line}");
    assert!(line.contains("provider=claude"), "{line}");
    assert!(line.contains("moved=true"), "{line}");
    assert!(
        line.contains(&format!("from={}", fx.worktree("wt-a"))),
        "{line}"
    );
    assert!(line.contains("it made the worktree to work in"), "{line}");
    assert!(
        line.contains(&format!("Terminal:{}(claude", session.id)),
        "{line}"
    );
    assert!(line.contains("Active"), "{line}");
}

/// When nobody gets it, the line says why.
#[tokio::test]
async fn crediting_nobody_is_logged_with_why() {
    let logs = Logs::capture();
    let fx = Fixture::new(all_installed());
    let idle = fx.start_in("claude", "wt-a").await;

    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    let lines = logs.with("new worktree credited to nobody");
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert!(
        lines[0].contains("no agent has evidence of making it"),
        "{}",
        lines[0]
    );
    assert!(
        lines[0].contains(&format!("Terminal:{}(claude", idle.id)),
        "{}",
        lines[0]
    );
    assert!(lines[0].contains("no evidence"), "{}", lines[0]);

    fx.spawner.active_now(&idle.terminal_id);
    fx.start_active_in("codex", "wt-b").await;
    fx.worktree_created("wt-other");
    settle(&fx.events).await;
    let lines = logs.with("2 agents have the same evidence (Active)");
    assert_eq!(lines.len(), 1, "{:?}", logs.with("credited"));
}

#[tokio::test]
async fn a_worktree_the_app_made_is_linked_to_nobody() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();

    fx.events.publish(
        "worktrees",
        "created",
        json!({
            "repo": fx.worktree("wt-a"),
            "repo_id": "r1",
            "path": fx.worktree("wt-new"),
            "branch": "feat/new",
            "origin": "app",
            "worktrees": [fx.worktree("wt-a"), fx.worktree("wt-new")],
        }),
    );
    settle(&fx.events).await;

    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);
    while let Ok(event) = events.try_recv() {
        assert_ne!(event.topic, "agents");
    }
}

#[tokio::test]
async fn with_two_agents_running_in_the_repository_nobody_is_guessed() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-a").await;
    fx.start_active_in("codex", "wt-b").await;
    let mut events = fx.events.subscribe();

    fx.worktree_created("wt-new");
    settle(&fx.events).await;

    assert!(fx.spawned().await.iter().all(Vec::is_empty));
    while let Ok(event) = events.try_recv() {
        assert_ne!(event.kind, "worktree_spawned");
    }
}

#[tokio::test]
async fn only_agents_still_running_in_that_repository_can_be_linked() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.root().join("elsewhere")).unwrap();
    let ended = fx.start_active_in("claude", "wt-a").await;
    fx.start_active_in("claude", "elsewhere").await;
    fx.exit(&ended.terminal_id, Some(0));
    settle(&fx.events).await;

    // Neither the agent that ended nor the one in another repository made it.
    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    assert!(fx.spawned().await.iter().all(Vec::is_empty));

    // An agent started inside the new worktree did not make it either.
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    fx.start_active_in("codex", "wt-new").await;
    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    assert!(fx.spawned().await.iter().all(Vec::is_empty));
}

#[tokio::test]
async fn a_worktree_is_linked_once_and_unlinked_when_it_is_removed() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();

    // The same news twice, as when two watchers notice the same change.
    fx.worktree_created("wt-new");
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
    while let Ok(event) = events.try_recv() {
        assert_ne!(event.kind, "worktree_spawned", "announced twice");
    }

    fx.events.publish(
        "worktrees",
        "removed",
        json!({ "repo": fx.worktree("wt-a"), "repo_id": "r1", "path": fx.worktree("wt-new") }),
    );
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);
    assert!(fx.remembered().is_empty());

    // Made again at the same path, it is linked again.
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
}

#[tokio::test]
async fn two_spellings_of_a_worktree_path_are_the_same_worktree() {
    let fx = Fixture::new(all_installed());
    let mut request = fx.request("claude");
    request.worktree = format!("{}/", fx.worktree("wt-a"));
    let session = fx.service.start(request).await.unwrap();
    fx.spawner.active_now(&session.terminal_id);
    let mut events = fx.events.subscribe();

    fx.worktree_created("wt-new");

    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
}

#[tokio::test]
async fn who_created_a_worktree_is_remembered_after_the_session_is_forgotten() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    std::fs::create_dir_all(fx.root().join("wt-gone")).unwrap();
    let session = fx.start_active_in("codex", "wt-a").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    fx.worktree_created("wt-gone");
    next_agents_event(&mut events, "worktree_spawned").await;
    let made = fx.service.spawned();
    assert_eq!(made[0].kind, AgentKind::Terminal);
    assert!(made[0].at_ms > 0);

    fx.exit(&session.terminal_id, Some(0));
    next_agents_event(&mut events, "finished").await;
    fx.service.forget(&session.id).await.unwrap();
    let both = [
        (fx.worktree("wt-new"), "codex".to_string()),
        (fx.worktree("wt-gone"), "codex".to_string()),
    ];
    assert_eq!(fx.remembered(), both);

    // Also after a restart, except for a worktree deleted in the meantime.
    std::fs::remove_dir(fx.root().join("wt-gone")).unwrap();
    let fx = fx.restart(all_installed());
    assert!(fx.service.sessions().await.is_empty());
    assert_eq!(fx.remembered(), both[..1]);
    assert!(!std::fs::read_to_string(fx.spawned_file())
        .unwrap()
        .contains("wt-gone"));

    // It is still known as that agent's: nobody else is linked to it now.
    let later = fx.start_active_in("claude", "wt-b").await;
    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);
    assert_eq!(fx.remembered(), both[..1]);

    // Until the worktree is removed.
    fx.events.publish(
        "worktrees",
        "removed",
        json!({ "repo": fx.worktree("wt-a"), "repo_id": "r1", "path": fx.worktree("wt-new") }),
    );
    settle(&fx.events).await;
    assert!(fx.remembered().is_empty());
    assert_eq!(std::fs::read_to_string(fx.spawned_file()).unwrap(), "[]");
    drop(later);
}

#[tokio::test]
async fn an_unreadable_record_of_created_worktrees_is_ignored() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.spawned_file().parent().unwrap()).unwrap();
    std::fs::write(fx.spawned_file(), "{ not json").unwrap();
    let fx = fx.restart(all_installed());
    assert!(fx.remembered().is_empty());
}

/// A worktree removed while the daemon was not running is never announced
/// as removed, so a session that comes back drops what is no longer there.
#[tokio::test]
async fn a_session_does_not_keep_a_worktree_that_went_while_the_daemon_was_down() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    let old = fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    fx.exit(&old.terminal_id, Some(0));
    next_agents_event(&mut events, "finished").await;

    std::fs::remove_dir(fx.root().join("wt-new")).unwrap();
    let fx = fx.restart(all_installed());
    assert!(fx.remembered().is_empty());
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);
    assert!(!std::fs::read_to_string(fx.sessions_file())
        .unwrap()
        .contains("wt-new"));
}

/// And so it does not stand in the way of whoever makes one there next.
#[tokio::test]
async fn a_worktree_remade_after_a_restart_goes_to_the_session_that_remade_it() {
    let fx = Fixture::new(all_installed());
    let old = fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    fx.exit(&old.terminal_id, Some(0));
    next_agents_event(&mut events, "finished").await;

    // `wt-new` never existed on disk here: it is gone when the daemon starts.
    let fx = fx.restart(all_installed());
    let new = fx.start_active_in("codex", "wt-b").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;

    let sessions = fx.service.sessions().await;
    let of = |id: &str| {
        sessions
            .iter()
            .find(|s| s.id == id)
            .unwrap()
            .spawned
            .clone()
    };
    assert_eq!(of(&new.id), [fx.worktree("wt-new")]);
    assert_eq!(of(&old.id), Vec::<String>::new());
}

/// Of several agents in terminals the one that was active made it: the
/// others sat idle.
#[tokio::test]
async fn the_only_active_agent_among_several_made_the_worktree() {
    let fx = Fixture::new(all_installed());
    let idle = fx.start_in("claude", "wt-a").await;
    let quiet = fx.start_in("codex", "wt-a").await;
    fx.spawner.active_at(
        &quiet.terminal_id,
        now_ms() - TERMINAL_ACTIVE_WINDOW_MS - 1000,
    );
    let active = fx.start_active_in("codex", "wt-b").await;
    let mut events = fx.events.subscribe();

    fx.worktree_created("wt-new");

    let event = next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(event.payload["agent"]["id"], active.id.as_str());
    let made = [fx.worktree("wt-new")];
    assert_eq!(fx.spawned().await, [&[][..], &[][..], &made[..]]);
    drop(idle);
}

/// An agent started again with the daemon prints as it comes back. That is
/// not the agent doing something: a worktree a person makes just after a
/// restart is not put down to it.
#[tokio::test]
async fn what_an_agent_prints_as_it_comes_back_does_not_make_it_active() {
    let fx = Fixture::new(all_installed());
    let session = fx.start_in("claude", "wt-a").await;
    let fx = fx.restart(all_installed());
    assert_eq!(
        fx.service.sessions().await[0].status,
        SessionStatus::Running
    );

    fx.spawner.active_now(&session.terminal_id);
    fx.worktree_created("wt-new");
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);

    // What it does once it is back counts as before.
    let mut events = fx.events.subscribe();
    fx.spawner
        .active_at(&session.terminal_id, now_ms() + RESUME_GRACE_MS + 1);
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
}

/// A session has the path git lists for its worktree, however it was started.
#[cfg(unix)]
#[tokio::test]
async fn a_session_started_through_another_spelling_has_the_listed_path() {
    let fx = Fixture::new(all_installed());
    let link = fx.root().join("link");
    std::os::unix::fs::symlink(fx.root().join("wt-a"), &link).unwrap();
    for spelling in [
        link.to_str().unwrap().to_string(),
        format!("{}/", fx.worktree("wt-a")),
        format!("{}/.", fx.worktree("wt-a")),
    ] {
        let mut request = fx.request("claude");
        request.worktree = spelling;
        let session = fx.service.start(request).await.unwrap();
        assert_eq!(session.worktree, fx.worktree("wt-a"));
        assert_eq!(session.home, fx.worktree("wt-a"));
    }
    assert_eq!(
        fx.spawner.requests()[0].cwd,
        PathBuf::from(fx.worktree("wt-a"))
    );
}

/// One saved in another spelling, or before sessions had a home, is brought
/// up to date when the daemon starts.
#[cfg(unix)]
#[tokio::test]
async fn saved_sessions_get_the_listed_path_and_a_home() {
    let fx = Fixture::new(all_installed());
    let link = fx.root().join("link");
    std::os::unix::fs::symlink(fx.root().join("wt-a"), &link).unwrap();
    let session = fx.start_in("claude", "wt-a").await;
    fx.exit(&session.terminal_id, Some(0));
    settle(&fx.events).await;
    let mut saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fx.sessions_file()).unwrap()).unwrap();
    saved[0]["worktree"] = json!(link);
    saved[0].as_object_mut().unwrap().remove("home");
    std::fs::write(fx.sessions_file(), saved.to_string()).unwrap();

    let fx = fx.restart(all_installed());
    let session = &fx.service.sessions().await[0];
    assert_eq!(session.worktree, fx.worktree("wt-a"));
    assert_eq!(session.home, fx.worktree("wt-a"));
    let saved = std::fs::read_to_string(fx.sessions_file()).unwrap();
    assert!(!saved.contains("link"), "{saved}");
}

/// A session whose worktree is removed belongs to the repository's main
/// worktree from then on, so it is still in a workspace.
#[tokio::test]
async fn a_session_whose_worktree_is_removed_moves_to_the_main_worktree() {
    let fx = Fixture::new(all_installed());
    let session = fx.start_in("claude", "wt-b").await;
    let stays = fx.start_in("claude", "wt-a").await;
    assert_eq!(session.home, fx.worktree("wt-b"));
    let mut events = fx.events.subscribe();

    fx.events.publish(
        "worktrees",
        "removed",
        json!({ "repo": fx.worktree("wt-a"), "repo_id": "r1", "path": fx.worktree("wt-b") }),
    );

    let event = next_agents_event(&mut events, "moved").await;
    assert_eq!(
        event.payload,
        json!({ "id": session.id, "provider": "claude", "home": fx.worktree("wt-a") })
    );
    let sessions = fx.service.sessions().await;
    assert_eq!(sessions[0].home, fx.worktree("wt-a"));
    assert_eq!(sessions[0].worktree, fx.worktree("wt-b"));
    assert_eq!(sessions[1], stays);
    // Also after a restart.
    let fx = fx.restart(all_installed());
    assert_eq!(fx.service.sessions().await[0].home, fx.worktree("wt-a"));
}

impl Fixture {
    /// Says, as the worktrees feature does at its first look, what the
    /// repository whose main worktree is `wt-a` has.
    fn listed(&self, names: &[&str]) {
        let worktrees: Vec<String> = names.iter().map(|name| self.worktree(name)).collect();
        self.events.publish(
            "worktrees",
            "listed",
            json!({ "repo": self.worktree("wt-a"), "repo_id": "r1", "worktrees": worktrees }),
        );
    }

    /// Attaches a worktrees feature that lists `names` for that repository.
    fn with_worktrees(&self, names: &[&str]) -> Arc<testing::FakeWorktrees> {
        let worktrees = Arc::new(testing::FakeWorktrees::default());
        self.list(&worktrees, names);
        self.service.attach_worktrees(worktrees.clone());
        worktrees
    }

    fn list(&self, worktrees: &testing::FakeWorktrees, names: &[&str]) {
        let paths: Vec<String> = names.iter().map(|name| self.worktree(name)).collect();
        worktrees.list(&self.worktree("wt-a"), &paths);
    }
}

/// What git lists at the first look at a repository settles what is gone: a
/// worktree that is no longer listed leaves `spawned` and the record though
/// no `removed` came, and an agent whose own worktree is not listed belongs
/// to the main worktree.
#[tokio::test]
async fn what_git_no_longer_lists_leaves_spawned_and_moves_its_agents_home() {
    let fx = Fixture::new(all_installed());
    // Both directories are still on disk: only git's list says they went.
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    std::fs::create_dir_all(fx.root().join("wt-kept")).unwrap();
    let session = fx.start_active_in("claude", "wt-b").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    fx.spawner.active_now(&session.terminal_id);
    fx.worktree_created("wt-kept");
    next_agents_event(&mut events, "worktree_spawned").await;
    // Two at once: it stayed where it started.
    assert_eq!(fx.homes().await, [fx.worktree("wt-b")]);
    // An agent of another repository is left alone.
    std::fs::create_dir_all(fx.root().join("elsewhere")).unwrap();
    let other = fx.start_in("codex", "elsewhere").await;

    fx.listed(&["wt-a", "wt-kept"]);

    let moved = next_agents_event(&mut events, "moved").await;
    assert_eq!(moved.payload["home"], fx.worktree("wt-a").as_str());
    settle(&fx.events).await;
    let sessions = fx.service.sessions().await;
    assert_eq!(sessions[0].spawned, [fx.worktree("wt-kept")]);
    assert_eq!(sessions[0].home, fx.worktree("wt-a"));
    assert_eq!(sessions[1], other);
    assert_eq!(
        fx.remembered(),
        [(fx.worktree("wt-kept"), "claude".to_string())]
    );
}

/// The bus keeps 1024 events. When this service falls that far behind, the
/// `created` it missed is made up for: it looks at the worktrees instead.
#[tokio::test]
async fn a_worktree_is_still_linked_after_the_listener_fell_behind_the_bus() {
    let fx = Fixture::new(all_installed());
    let worktrees = fx.with_worktrees(&["wt-a", "wt-b"]);
    fx.listed(&["wt-a", "wt-b"]);
    settle(&fx.events).await;
    fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();

    fx.list(&worktrees, &["wt-a", "wt-b", "wt-new"]);
    fx.worktree_created("wt-new");
    for number in 0..1100 {
        fx.events
            .publish("agent_chat", "delta", json!({ "id": "c1", "n": number }));
    }
    settle(&fx.events).await;

    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
    assert_eq!(fx.remembered().len(), 1);
    // By the same rule as when its `created` is heard: the agent moved,
    // and that is said, in the same order.
    assert_eq!(fx.homes().await, [fx.worktree("wt-new")]);
    let mut said = Vec::new();
    loop {
        match events.try_recv() {
            Ok(event) if event.topic == "agents" => said.push((event.kind, event.payload)),
            Ok(_) | Err(broadcast::error::TryRecvError::Lagged(_)) => {}
            Err(_) => break,
        }
    }
    let kinds: Vec<&str> = said.iter().map(|(kind, _)| kind.as_str()).collect();
    assert_eq!(kinds, ["moved", "worktree_spawned"]);
    assert_eq!(said[0].1["home"], fx.worktree("wt-new").as_str());
    assert_eq!(said[1].1["moved"], true);
    assert_eq!(said[1].1["from"], fx.worktree("wt-a").as_str());
}

/// Missed events are not made up: a worktree that was there before, or a
/// repository never heard of, links nothing.
#[tokio::test]
async fn falling_behind_the_bus_links_no_worktree_that_was_already_there() {
    let fx = Fixture::new(all_installed());
    let worktrees = fx.with_worktrees(&["wt-a", "wt-b", "wt-old"]);
    fx.start_active_in("claude", "wt-a").await;
    let lag = || {
        for number in 0..1100 {
            fx.events
                .publish("agent_chat", "delta", json!({ "id": "c1", "n": number }));
        }
    };

    // Nothing was ever said about the repository.
    lag();
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);
    // Now it is known, with `wt-old` in it; a removal that was missed.
    fx.list(&worktrees, &["wt-a", "wt-old"]);
    lag();
    settle(&fx.events).await;
    assert_eq!(fx.spawned().await, [Vec::<String>::new()]);
}

/// Where an agent is, is one of the user's workspaces: the worktrees feature
/// is told to show it, also for a worktree the agent made.
#[tokio::test]
async fn the_worktrees_of_agents_are_shown_as_workspaces() {
    let fx = Fixture::new(all_installed());
    let ended = fx.start_in("claude", "wt-b").await;
    fx.exit(&ended.terminal_id, Some(0));
    settle(&fx.events).await;
    let fx = fx.restart(all_installed());
    let worktrees = fx.with_worktrees(&["wt-a", "wt-b"]);
    // Sessions that ended are nobody's reason to show a worktree.
    fx.listed(&["wt-a", "wt-b"]);
    settle(&fx.events).await;
    assert_eq!(worktrees.shown(), Vec::<String>::new());

    let session = fx.start_active_in("claude", "wt-a").await;
    assert_eq!(worktrees.shown(), [fx.worktree("wt-a")]);
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    let spawned = next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(
        worktrees.shown(),
        [fx.worktree("wt-a"), fx.worktree("wt-new")]
    );
    // It joins the workspace of the agent's home, which the event names.
    assert_eq!(
        worktrees.joined(),
        [(
            fx.worktree("wt-new"),
            fx.worktree("wt-a"),
            format!("terminal:{}", session.id)
        )]
    );
    assert_eq!(
        spawned.payload["workspace"],
        format!("ws:{}", fx.worktree("wt-a"))
    );
    drop(session);
}

// ---------------------------------------------------------------------------
// Coming back after a restart.

#[tokio::test]
async fn a_running_session_is_started_again_in_its_terminal_with_the_resume_arguments() {
    let fx = Fixture::new(all_installed().with("gemini", Some("0.9"), None));
    let mut request = fx.request("claude");
    request.prompt = Some("Refactor auth".into());
    let claude = fx.service.start(request).await.unwrap();
    let mut request = fx.request("codex");
    request.worktree = fx.worktree("wt-b");
    let codex = fx.service.start(request).await.unwrap();
    let mut request = fx.request("gemini");
    request.prompt = Some("Do it all".into());
    request.worktree = fx.worktree("wt-b");
    let gemini = fx.service.start(request).await.unwrap();
    let before = fx.service.sessions().await;

    let fx = fx.restart(all_installed().with("gemini", Some("0.9"), None));

    // Same sessions: ids, titles, start times, terminals, still running.
    assert_eq!(fx.service.sessions().await, before);
    assert!(fx.spawner.requests().is_empty(), "no new terminal is made");
    let respawns = fx.spawner.respawns();
    let terminals: Vec<&str> = respawns.iter().map(|(id, _)| id.as_str()).collect();
    assert_eq!(
        terminals,
        [&claude.terminal_id, &codex.terminal_id, &gemini.terminal_id]
    );
    assert_eq!(
        respawns[0].1,
        SpawnRequest {
            cwd: PathBuf::from(fx.worktree("wt-a")),
            program: "/fake/bin/claude".into(),
            // The provider's way to carry on, and never the prompt again.
            args: vec!["--continue".into()],
            env: vec![("PATH".into(), FAKE_PATH.into())],
            title: Some("Refactor auth".into()),
            reports: true,
        }
    );
    assert_eq!(respawns[1].1.args, ["--no-daemon", "resume", "--last"]);
    assert_eq!(respawns[1].1.cwd, PathBuf::from(fx.worktree("wt-b")));
    // No known way to carry on: started afresh, again without the prompt.
    assert!(respawns[2].1.args.is_empty());

    // It is tracked like any other session from here on.
    let mut events = fx.events.subscribe();
    fx.exit(&claude.terminal_id, Some(0));
    let finished = next_agents_event(&mut events, "finished").await;
    assert_eq!(finished.payload["id"], claude.id);
}

#[tokio::test]
async fn a_user_provider_is_started_again_with_its_own_resume_arguments() {
    let fx = Fixture::new(FakeRunner::default().with("aider", None, None));
    fx.write_user_providers(
        r#"
        [[provider]]
        name = "Aider"
        program = "aider"
        args = ["--no-auto-commits"]
        prompt_flag = "--message"
        resume_args = ["--restore-chat-history"]
        "#,
    );
    let mut request = fx.request("aider");
    request.prompt = Some("Fix it".into());
    fx.service.start(request).await.unwrap();
    assert_eq!(
        fx.spawner.requests()[0].args,
        ["--no-auto-commits", "--message", "Fix it"]
    );

    let fx = fx.restart(FakeRunner::default().with("aider", None, None));
    assert_eq!(
        fx.spawner.respawns()[0].1.args,
        ["--no-auto-commits", "--restore-chat-history"]
    );
}

#[tokio::test]
async fn a_session_is_started_with_the_model_asked_for_and_again_after_a_restart() {
    let fx = Fixture::new(all_installed());
    let mut request = fx.request("claude");
    request.prompt = Some("Refactor auth".into());
    request.model = Some("  sonnet ".into());
    let claude = fx.service.start(request).await.unwrap();
    assert_eq!(claude.model.as_deref(), Some("sonnet"));
    let mut request = fx.request("codex");
    request.model = Some("gpt-6-luna".into());
    let codex = fx.service.start(request).await.unwrap();
    // No model, or an empty one: the CLI's own default.
    let mut request = fx.request("agy");
    request.model = Some("  ".into());
    let agy = fx.service.start(request).await.unwrap();
    assert_eq!(agy.model, None);

    let requests = fx.spawner.requests();
    assert_eq!(
        requests[0].args,
        ["--model", "sonnet", "--", "Refactor auth"]
    );
    assert_eq!(requests[1].args, ["--no-daemon", "--model", "gpt-6-luna"]);
    assert_eq!(requests[2].args, ["--no-server"]);
    assert_eq!(
        fx.service.sessions().await[0].model.as_deref(),
        Some("sonnet")
    );
    let saved: serde_json::Value =
        serde_json::from_slice(&std::fs::read(fx.sessions_file()).unwrap()).unwrap();
    assert_eq!(saved[0]["model"], "sonnet");
    assert_eq!(saved[2]["model"], json!(null));

    let fx = fx.restart(all_installed());
    let respawns = fx.spawner.respawns();
    assert_eq!(respawns[0].0, claude.terminal_id);
    // The same model, after the provider's way to carry on; never the prompt.
    assert_eq!(respawns[0].1.args, ["--continue", "--model", "sonnet"]);
    assert_eq!(respawns[1].0, codex.terminal_id);
    assert_eq!(
        respawns[1].1.args,
        ["--no-daemon", "resume", "--last", "--model", "gpt-6-luna"]
    );
    assert_eq!(respawns[2].1.args, ["--no-server"]);
    assert_eq!(
        fx.service.sessions().await[1].model.as_deref(),
        Some("gpt-6-luna")
    );
}

#[tokio::test]
async fn opencode_gets_its_model_in_the_environment_at_the_start_and_after_a_restart() {
    let fx = Fixture::new(all_installed());
    let mut request = fx.request("opencode");
    request.prompt = Some("Fix it".into());
    request.model = Some("opencode/big-pickle".into());
    fx.service.start(request).await.unwrap();
    let env = [
        ("PATH".to_string(), FAKE_PATH.to_string()),
        (
            "OPENCODE_CONFIG_CONTENT".to_string(),
            r#"{"model":"opencode/big-pickle"}"#.to_string(),
        ),
    ];
    let started = &fx.spawner.requests()[0];
    assert_eq!(started.args, ["--standalone", "--prompt", "Fix it"]);
    assert_eq!(started.env, env);

    let fx = fx.restart(all_installed());
    let again = &fx.spawner.respawns()[0].1;
    assert_eq!(again.args, ["--standalone", "--continue"]);
    assert_eq!(again.env, env);
}

#[tokio::test]
async fn claude_code_that_was_never_used_comes_back_afresh() {
    let fx = Fixture::new(all_installed());
    let used = fx.start_in("claude", "wt-a").await;
    fx.start_in("claude", "wt-b").await;
    let home = fx.root().join("home");
    let name = used
        .worktree
        .replace(|ch: char| !ch.is_ascii_alphanumeric(), "-");
    let kept = home.join(".claude/projects").join(name);
    std::fs::create_dir_all(&kept).unwrap();
    std::fs::write(kept.join("1.jsonl"), "{}").unwrap();

    let fx = fx.restart(all_installed().home(home));
    let respawns = fx.spawner.respawns();
    assert_eq!(respawns[0].1.args, ["--continue"]);
    assert!(respawns[1].1.args.is_empty());
}

#[tokio::test]
async fn antigravity_comes_back_in_its_folders_own_conversation_or_afresh() {
    let fx = Fixture::new(all_installed());
    let used = fx.start_in("agy", "wt-a").await;
    fx.start_in("agy", "wt-b").await;
    let home = fx.root().join("home");
    let cache = home.join(".gemini/antigravity-cli/cache");
    std::fs::create_dir_all(&cache).unwrap();
    // The folder above both has one as well, which `--continue` would open.
    let known = json!({ used.worktree.as_str(): "conv-1", fx.root().to_str().unwrap(): "conv-2" });
    std::fs::write(cache.join("last_conversations.json"), known.to_string()).unwrap();

    let fx = fx.restart(all_installed().home(home));
    let respawns = fx.spawner.respawns();
    assert_eq!(
        respawns[0].1.args,
        ["--no-server", "--conversation", "conv-1"]
    );
    assert_eq!(respawns[1].1.args, ["--no-server"]);
}

#[tokio::test]
async fn an_older_cli_is_not_given_a_flag_it_does_not_know() {
    let fx = Fixture::new(all_installed().old("codex"));
    fx.service.start(fx.request("codex")).await.unwrap();
    fx.service.start(fx.request("agy")).await.unwrap();
    let requests = fx.spawner.requests();
    assert!(requests[0].args.is_empty());
    assert_eq!(requests[1].args, ["--no-server"]);

    let fx = fx.restart(all_installed().old("codex"));
    let respawns = fx.spawner.respawns();
    assert_eq!(respawns[0].1.args, ["resume", "--last"]);
    assert_eq!(respawns[1].1.args, ["--no-server"]);
}

#[tokio::test]
async fn a_model_that_cannot_go_on_a_command_line_is_refused_and_starts_nothing() {
    let fx = Fixture::new(all_installed());
    fx.write_user_providers("[[provider]]\nname = \"Plain\"\nprogram = \"agy\"\n");
    for (provider, model) in [
        ("claude", "--dangerously-skip-permissions".to_string()),
        ("claude", "-m".to_string()),
        ("claude", "a\0b".to_string()),
        ("claude", "x".repeat(201)),
        // It has no flag for a model, so none can be passed.
        ("plain", "anything".to_string()),
    ] {
        let mut request = fx.request(provider);
        request.model = Some(model.clone());
        let refused = fx.service.start(request).await;
        assert!(
            matches!(refused, Err(Error::Invalid(_))),
            "{provider} {model:?}: {refused:?}"
        );
    }
    assert!(fx.spawner.requests().is_empty());
    assert!(fx.service.sessions().await.is_empty());

    // Not checked against any list: the CLI refuses what it does not know.
    let mut request = fx.request("claude");
    request.model = Some("x".repeat(200));
    assert!(fx.service.start(request).await.is_ok());
}

#[tokio::test]
async fn a_session_is_started_with_the_effort_asked_for_and_again_after_a_restart() {
    let fx = Fixture::new(listing_runner(Some(0)));
    let mut request = fx.request("codex");
    request.model = Some("gpt-6-luna".into());
    request.effort = Some(" High ".into());
    let codex = fx.service.start(request.clone()).await.unwrap();
    assert_eq!(codex.effort.as_deref(), Some("high"));
    let effort = ["-c", "model_reasoning_effort=high"];
    assert_eq!(fx.spawner.requests()[0].args[..2], effort);

    // Codex itself takes any word, so one its model does not have is refused here.
    request.effort = Some("ultra".into());
    let refused = fx.service.start(request).await;
    assert!(
        matches!(&refused, Err(Error::Invalid(why)) if why.contains("low, high")),
        "{refused:?}"
    );
    // Antigravity's models say their level themselves.
    let mut request = fx.request("agy");
    request.effort = Some("high".into());
    let refused = fx.service.start(request).await;
    assert!(
        matches!(&refused, Err(Error::Invalid(why)) if why.contains("effort")),
        "{refused:?}"
    );
    assert_eq!(fx.spawner.requests().len(), 1);

    let fx = fx.restart(listing_runner(Some(0)));
    assert_eq!(fx.spawner.respawns()[0].1.args[..2], effort);
    assert_eq!(
        fx.service.sessions().await[0].effort.as_deref(),
        Some("high")
    );
}

#[tokio::test]
async fn sessions_saved_before_there_were_models_come_back_without_one() {
    let fx = Fixture::new(all_installed());
    let worktree = fx.worktree("wt-a");
    let dir = fx.root().join("data/agents");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        fx.sessions_file(),
        json!([{
            "id": "old-1", "provider": "claude", "worktree": worktree, "terminal_id": "t9",
            "title": "Old", "status": "running", "exit_code": null, "started_at_ms": 7,
        }])
        .to_string(),
    )
    .unwrap();

    let fx = fx.restart(all_installed());
    let sessions = fx.service.sessions().await;
    assert_eq!(sessions.len(), 1);
    assert_eq!(sessions[0].model, None);
    assert_eq!(sessions[0].status, SessionStatus::Running);
    assert_eq!(fx.spawner.respawns()[0].1.args, ["--continue"]);
}

#[tokio::test]
async fn sessions_that_ended_come_back_ended_with_what_they_spawned() {
    let fx = Fixture::new(all_installed());
    // The worktree it makes is still there after the restart.
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    let finished = fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    fx.exit(&finished.terminal_id, Some(0));
    next_agents_event(&mut events, "finished").await;
    let failed = fx.start_in("codex", "wt-b").await;
    fx.exit(&failed.terminal_id, Some(2));
    next_agents_event(&mut events, "finished").await;
    let forgotten = fx.start_in("codex", "wt-b").await;
    fx.exit(&forgotten.terminal_id, None);
    next_agents_event(&mut events, "finished").await;
    fx.service.forget(&forgotten.id).await.unwrap();
    let before = fx.service.sessions().await;
    assert_eq!(before.len(), 2);

    let fx = fx.restart(all_installed());

    let sessions = fx.service.sessions().await;
    assert_eq!(sessions, before);
    assert_eq!(sessions[0].status, SessionStatus::Finished);
    assert_eq!(sessions[0].exit_code, Some(0));
    assert_eq!(sessions[0].spawned, [fx.worktree("wt-new")]);
    assert_eq!(sessions[1].status, SessionStatus::Failed);
    assert_eq!(sessions[1].exit_code, Some(2));
    assert!(fx.spawner.respawns().is_empty(), "nothing is started again");
    assert!(fx.spawner.requests().is_empty());
}

#[tokio::test]
async fn a_session_that_cannot_be_started_again_comes_back_failed() {
    let fx = Fixture::new(all_installed());
    let uninstalled = fx.start_in("opencode", "wt-a").await;
    std::fs::create_dir_all(fx.root().join("wt-gone")).unwrap();
    let homeless = fx.start_in("claude", "wt-gone").await;
    let fine = fx.start_in("claude", "wt-b").await;
    std::fs::remove_dir(fx.root().join("wt-gone")).unwrap();

    // opencode is no longer installed, and one worktree is gone.
    let runner = || FakeRunner::default().with("claude", None, Some(0));
    let fx = fx.restart(runner());

    let sessions = fx.service.sessions().await;
    let statuses: Vec<_> = sessions.iter().map(|s| (&s.id, s.status)).collect();
    assert_eq!(
        statuses,
        [
            (&uninstalled.id, SessionStatus::Failed),
            (&homeless.id, SessionStatus::Failed),
            (&fine.id, SessionStatus::Running),
        ]
    );
    assert!(sessions.iter().all(|session| session.exit_code.is_none()));
    let respawns = fx.spawner.respawns();
    assert_eq!(respawns.len(), 1);
    assert_eq!(respawns[0].0, fine.terminal_id);

    // The terminal will not start: failed too, and that is remembered, so
    // nothing is tried again the time after.
    let fx = fx.restart_with(runner(), |_| FakeSpawner::failing());
    let sessions = fx.service.sessions().await;
    assert!(sessions
        .iter()
        .all(|session| session.status == SessionStatus::Failed));
    let fx = fx.restart(runner());
    assert!(fx.spawner.respawns().is_empty());
    assert_eq!(fx.service.sessions().await, sessions);
    // A failed session can be forgotten as usual.
    fx.service.forget(&fine.id).await.unwrap();
}

#[tokio::test]
async fn a_session_whose_agent_exits_as_soon_as_it_is_started_again_is_failed() {
    let fx = Fixture::new(all_installed());
    let session = fx.service.start(fx.request("claude")).await.unwrap();

    let fx = fx.restart_with(all_installed(), |events| {
        FakeSpawner::exiting_at_once(events, 1)
    });
    settle(&fx.events).await;

    let sessions = fx.service.sessions().await;
    assert_eq!(sessions[0].id, session.id);
    assert_eq!(sessions[0].status, SessionStatus::Failed);
    assert_eq!(sessions[0].exit_code, Some(1));
}

#[tokio::test]
async fn after_shutdown_the_terminals_dying_is_not_remembered_as_agents_ending() {
    let fx = Fixture::new(all_installed());
    let session = fx.service.start(fx.request("claude")).await.unwrap();
    let mut events = fx.events.subscribe();

    fx.service.shutdown();
    // The daemon going away kills every terminal.
    fx.exit(&session.terminal_id, None);
    next_agents_event(&mut events, "finished").await;
    assert_eq!(
        fx.service.sessions().await[0].status,
        SessionStatus::Failed,
        "in memory the session did end"
    );

    let fx = fx.restart(all_installed());
    let sessions = fx.service.sessions().await;
    assert_eq!(sessions[0].id, session.id);
    assert_eq!(sessions[0].status, SessionStatus::Running);
    assert_eq!(fx.spawner.respawns()[0].0, session.terminal_id);
}

#[tokio::test]
async fn saved_sessions_that_cannot_be_read_are_ignored() {
    let fx = Fixture::new(all_installed());
    fx.service.start(fx.request("claude")).await.unwrap();
    std::fs::write(fx.sessions_file(), b"[{ \"id\": 7 ").unwrap();

    let fx = fx.restart(all_installed());
    assert!(fx.service.sessions().await.is_empty());
    assert!(fx.spawner.respawns().is_empty());

    // The service works, and saves over the bad file.
    let session = fx.service.start(fx.request("codex")).await.unwrap();
    let fx = fx.restart(all_installed());
    assert_eq!(fx.service.sessions().await, [session]);
}

#[tokio::test]
async fn the_saved_sessions_hold_no_prompt_and_no_environment() {
    let fx = Fixture::new(all_installed());
    let mut request = fx.request("claude");
    request.prompt = Some("the-secret-plan and more".into());
    request.title = Some("Plan".into());
    fx.service.start(request).await.unwrap();

    let text = std::fs::read_to_string(fx.sessions_file()).unwrap();
    assert!(!text.contains("the-secret-plan"), "{text}");
    assert!(!text.contains("/fake/bin"), "{text}");
}

/// The whole way, with the real terminal service and a real process standing
/// in for an agent: `sh` printing the argument it was started with.
#[tokio::test]
async fn a_running_agent_is_back_in_the_same_terminal_after_a_restart() {
    use crate::terminal;

    const PATIENCE: Duration = Duration::from_secs(20);
    /// Waits for terminal `id` to show `wanted`; returns everything it showed.
    async fn shows(terminals: &terminal::Service, id: &str, wanted: &str) -> String {
        let mut attachment = terminals.attach(id).unwrap();
        let mut seen = std::mem::take(&mut attachment.scrollback);
        let wait = async {
            while !String::from_utf8_lossy(&seen).contains(wanted) {
                match attachment.output.recv().await {
                    Some(terminal::Output::Data(bytes)) => seen.extend_from_slice(&bytes),
                    Some(terminal::Output::Reset(bytes)) => seen = bytes,
                    Some(terminal::Output::Exited(_)) => {}
                    None => std::future::pending().await,
                }
            }
        };
        let arrived = tokio::time::timeout(PATIENCE, wait).await.is_ok();
        let text = String::from_utf8_lossy(&seen).into_owned();
        assert!(arrived, "{wanted:?} did not arrive; saw {text:?}");
        text
    }
    async fn exited(events: &mut broadcast::Receiver<Event>, id: &str) {
        let wait = async {
            loop {
                let event = events.recv().await.unwrap();
                if event.topic == "terminal" && event.kind == "exited" && event.payload["id"] == id
                {
                    return;
                }
            }
        };
        tokio::time::timeout(PATIENCE, wait)
            .await
            .expect("the terminal's process ends");
    }

    let tmp = tempfile::tempdir().unwrap();
    let worktree = tmp.path().canonicalize().unwrap().join("wt");
    std::fs::create_dir_all(&worktree).unwrap();
    let ctx = Context {
        events: EventBus::new(),
        data_dir: tmp.path().join("data"),
    };
    let agents_dir = ctx.data_dir.join("agents");
    std::fs::create_dir_all(&agents_dir).unwrap();
    // Built-ins only, so it runs with any `PATH`.
    std::fs::write(
        agents_dir.join(providers::USER_PROVIDERS_FILE),
        r#"
        [[provider]]
        name = "Echo"
        program = "echo-agent"
        args = ["-c", 'printf "started with <%s>" "$0"; read line']
        resume_args = ["carry-on"]
        "#,
    )
    .unwrap();
    let build = || {
        let terminals = Arc::new(terminal::Service::with_options(
            ctx.clone(),
            terminal::Options {
                save_debounce: None,
                ..Default::default()
            },
        ));
        let runner = Arc::new(FakeRunner::default().at("echo-agent", "/bin/sh"));
        let agents = Service::with_runner(ctx.clone(), terminals.clone(), runner);
        (terminals, agents)
    };
    let mut events = ctx.events.subscribe();

    let (terminals, agents) = build();
    let session = agents
        .start(StartSession {
            provider: "echo".into(),
            worktree: worktree.to_string_lossy().into_owned(),
            prompt: Some("the-prompt".into()),
            title: Some("Echo at work".into()),
            model: None,
            effort: None,
        })
        .await
        .unwrap();
    shows(
        &terminals,
        &session.terminal_id,
        "started with <the-prompt>",
    )
    .await;
    terminals.flush();

    // The daemon stops: told first, then everything it owns goes away.
    agents.shutdown();
    terminals.shutdown();
    drop(agents);
    drop(terminals);
    exited(&mut events, &session.terminal_id).await;

    let (terminals, agents) = build();
    assert_eq!(agents.sessions().await, std::slice::from_ref(&session));
    let listed = terminals.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, session.terminal_id);
    assert_eq!(listed[0].title, "Echo at work");
    assert!(listed[0].running);
    let text = shows(&terminals, &session.terminal_id, "started with <carry-on>").await;
    assert!(
        text.starts_with("started with <the-prompt>"),
        "what it showed before the restart is still there: {text:?}"
    );
    assert_eq!(text.matches("the-prompt").count(), 1, "{text:?}");

    let mut agent_events = ctx.events.subscribe();
    terminals.remove(&session.terminal_id).unwrap();
    exited(&mut events, &session.terminal_id).await;
    next_agents_event(&mut agent_events, "finished").await;
    assert_eq!(agents.sessions().await[0].status, SessionStatus::Failed);
}

// ---------------------------------------------------------------------------
// Models.

/// What Claude Code prints before and as its answer to `initialize`, with
/// made-up account details where the real ones are.
const CLAUDE_ANSWER: &str = r#"{"type":"system","subtype":"hook_started"}
not json
{"type":"control_response","response":{"subtype":"success","request_id":"models-1","response":{"account":{"email":"someone@example.com"},"models":[{"value":"default","displayName":"Default (recommended)","description":"Opus 5.5 · For complex work","resolvedModel":"claude-opus-5-5"},{"value":"opus","displayName":"Opus 5.5","description":"For complex work","resolvedModel":"claude-opus-5-5"},{"value":"sonnet","displayName":"Sonnet 5.5","description":"Most efficient","resolvedModel":"claude-sonnet-5-5"}]}}}"#;
const CODEX_MODELS: &str = r#"{"models":[{"slug":"gpt-reserve","display_name":"GPT-Reserve","description":"Hidden","visibility":"hide"},{"slug":"gpt-6-luna","display_name":"GPT-6-Luna","description":"Fast","visibility":"list","supported_reasoning_levels":[{"effort":"low"},{"effort":"high"}]}]}"#;
const AGY_MODELS: &str = "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\ngemini-4-neon-low\tGemini Neon (Low)\n";

/// Every built-in installed and able to list its models; `codex` is signed
/// out unless `codex_status` says otherwise.
fn listing_runner(codex_status: Option<i32>) -> FakeRunner {
    FakeRunner::default()
        .with("claude", Some("2.1.0 (Claude Code)"), Some(0))
        .with("codex", Some("codex-cli 0.179.0"), codex_status)
        .with("gemini", Some("0.9"), None)
        .with("opencode", Some("opencode v2.5.1"), None)
        .with("agy", Some("1.6.6"), Some(0))
        .printing("claude", CLAUDE_ANSWER)
        .printing("codex", CODEX_MODELS)
        .printing("opencode", "opencode/big-pickle\nollama/qwen4:35b\n")
        .printing("agy", AGY_MODELS)
}

fn model_ids(entry: &ProviderModels) -> Vec<&str> {
    entry.models.iter().map(|model| model.id.as_str()).collect()
}

/// How many commands that list models have been run so far.
fn listings(runner: &FakeRunner) -> usize {
    runner.directories().len()
}

#[tokio::test]
async fn models_are_listed_per_provider_as_each_cli_reports_them() {
    let fx = Fixture::new(listing_runner(Some(0)));
    let models = fx.service.models(false).await;
    let providers: Vec<&str> = models.iter().map(|entry| entry.provider.as_str()).collect();
    assert_eq!(providers, ["claude", "codex", "gemini", "opencode", "agy"]);

    let claude = &models[0];
    assert_eq!(claude.name, "Claude Code");
    assert!(claude.chat);
    // Its `default` entry is not a model; it says what the default is.
    // Opus 5.6 is not in this CLI's list, and is offered all the same.
    assert_eq!(model_ids(claude), ["opus", "claude-opus-5-6", "sonnet"]);
    assert_eq!(claude.default_label.as_deref(), Some("Opus 5.5"));
    assert_eq!(claude.models[1].name, "Opus 5.6");
    assert!(claude.models[1].shown);
    assert_eq!(claude.models[2].name, "Sonnet 5.5");
    assert_eq!(
        claude.models[2].description.as_deref(),
        Some("Most efficient")
    );
    assert!(!format!("{models:?}").contains("someone@example.com"));

    let codex = &models[1];
    assert!(codex.chat);
    assert_eq!(model_ids(codex), ["gpt-6-luna"]);
    assert_eq!(codex.models[0].name, "GPT-6-Luna");
    assert_eq!(codex.default_label, None);

    // Nothing lists Gemini CLI's models: only its default to pick.
    assert_eq!(
        (models[2].name.as_str(), models[2].models.len()),
        ("Gemini CLI", 0)
    );
    assert_eq!(
        model_ids(&models[3]),
        ["opencode/big-pickle", "ollama/qwen4:35b"]
    );

    let agy = &models[4];
    assert_eq!(model_ids(agy), ["gemini-4-neon-high", "gemini-4-neon-low"]);
    assert_eq!(agy.models[0].name, "Gemini Neon (High)");
    assert_eq!(agy.models[0].description, None);

    // Each CLI was run with its own listing command, in the data directory.
    let calls = fx.runner.calls();
    for command in [
        "/fake/bin/claude -p --input-format stream-json --output-format stream-json --verbose",
        "/fake/bin/codex debug models",
        "/fake/bin/opencode models",
        "/fake/bin/agy models",
    ] {
        assert!(
            calls.iter().any(|call| call == command),
            "{command}: {calls:?}"
        );
    }
    let data_dir = fx.tmp.path().join("data");
    assert_eq!(fx.runner.directories(), vec![data_dir; 4]);
}

#[tokio::test]
async fn the_menu_shows_three_models_of_a_provider_until_more_are_chosen() {
    let agy = "a-high\tA (High)\na-low\tA (Low)\nb-low\tB (Low)\nc\tC\nd\tD\n";
    let fx = Fixture::new(listing_runner(Some(0)).printing("agy", agy));
    let shown = |models: &[ProviderModels]| -> Vec<String> {
        let agy = models.iter().find(|entry| entry.provider == "agy").unwrap();
        // Every model is listed; the menu's are marked.
        assert_eq!(agy.models.len(), 5);
        let shown = agy.models.iter().filter(|model| model.shown);
        shown.map(|model| model.id.clone()).collect()
    };
    // One model at two effort levels counts once.
    assert_eq!(
        shown(&fx.service.models(false).await),
        ["a-high", "b-low", "c"]
    );

    fx.service.show_model("agy", "d", true).unwrap();
    fx.service.show_model(" agy ", " b-low ", false).unwrap();
    // The choice applies to a list that is kept, too.
    let before = listings(&fx.runner);
    assert_eq!(shown(&fx.service.models(false).await), ["a-high", "c", "d"]);
    assert_eq!(listings(&fx.runner), before);
    // The other providers' menus are as they were.
    let models = fx.service.models(false).await;
    assert!(models[0].models.iter().all(|model| model.shown));

    assert!(matches!(
        fx.service.show_model("nope", "d", true),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(
        fx.service.show_model("agy", "-d", true),
        Err(Error::Invalid(_))
    ));

    // Kept over a restart of the daemon.
    let fx = fx.restart(listing_runner(Some(0)).printing("agy", agy));
    assert_eq!(shown(&fx.service.models(false).await), ["a-high", "c", "d"]);
}

#[tokio::test]
async fn providers_that_are_signed_out_or_not_installed_have_no_models_entry() {
    let runner = FakeRunner::default()
        .with("claude", Some("2.1.0"), Some(1))
        .with("codex", Some("0.179"), None)
        .with("agy", Some("1.6.6"), Some(0))
        .printing("claude", CLAUDE_ANSWER)
        .printing("codex", CODEX_MODELS)
        .printing("agy", AGY_MODELS);
    let fx = Fixture::new(runner);
    let models = fx.service.models(false).await;
    // claude is signed out; gemini and opencode are not installed. A provider
    // whose sign-in state is unknown is listed.
    let providers: Vec<&str> = models.iter().map(|entry| entry.provider.as_str()).collect();
    assert_eq!(providers, ["codex", "agy"]);
    // The signed-out one was not even asked.
    assert!(!fx
        .runner
        .calls()
        .iter()
        .any(|call| call.contains("stream-json")));
    assert!(Fixture::new(FakeRunner::default())
        .service
        .models(false)
        .await
        .is_empty());
}

#[tokio::test]
async fn model_lists_are_kept_until_asked_to_refresh_or_the_sign_in_state_changes() {
    let fx = Fixture::new(listing_runner(Some(0)));
    let first = fx.service.models(false).await;
    assert_eq!(listings(&fx.runner), 4);

    // Again at once: the same answer, and no CLI is run for it.
    assert_eq!(fx.service.models(false).await, first);
    assert_eq!(listings(&fx.runner), 4);

    // `refresh` asks every CLI again.
    fx.runner.print("agy", Some("new-model\tNew\n"));
    assert_eq!(fx.service.models(false).await, first);
    let refreshed = fx.service.models(true).await;
    assert_eq!(listings(&fx.runner), 8);
    assert_eq!(model_ids(&refreshed[4]), ["new-model"]);
    assert_eq!(refreshed[..4], first[..4]);

    // A provider whose sign-in state changed is asked again; the others not.
    fx.runner.print(
        "codex",
        Some(r#"{"models":[{"slug":"other","visibility":"list"}]}"#),
    );
    fx.runner.sign("codex", None);
    let changed = fx.service.models(false).await;
    assert_eq!(listings(&fx.runner), 9);
    assert_eq!(model_ids(&changed[1]), ["other"]);

    // Signed out: gone, without being asked. Signed in again: asked again.
    fx.runner.sign("codex", Some(1));
    let without = fx.service.models(false).await;
    assert_eq!(without.len(), 4);
    assert!(without.iter().all(|entry| entry.provider != "codex"));
    assert_eq!(listings(&fx.runner), 9);
    fx.runner.sign("codex", Some(0));
    assert_eq!(fx.service.models(false).await.len(), 5);
    assert_eq!(listings(&fx.runner), 10);
}

#[tokio::test]
async fn a_cli_that_gives_no_list_is_there_with_no_models() {
    let fx = Fixture::new(listing_runner(Some(0)));
    // One fails, one prints something that is no list, one never answers.
    fx.runner.print("codex", None);
    fx.runner
        .print("agy", Some("error: something about someone@example.com\n"));
    fx.runner
        .print("claude", Some("{\"type\":\"system\"}\nnot json\n"));
    fx.runner.print("opencode", None);
    let models = fx.service.models(false).await;
    assert_eq!(models.len(), 5);
    for entry in &models {
        assert!(entry.models.is_empty(), "{entry:?}");
        assert_eq!(entry.default_label, None);
    }
    assert!(!format!("{models:?}").contains("someone@example.com"));
    assert_eq!(listings(&fx.runner), 4);

    // It is left alone for a moment, not asked again with every call, and a
    // refresh asks it at once.
    fx.runner.print("codex", Some(CODEX_MODELS));
    assert!(fx.service.models(false).await[1].models.is_empty());
    assert_eq!(listings(&fx.runner), 4);
    assert_eq!(model_ids(&fx.service.models(true).await[1]), ["gpt-6-luna"]);
}

#[tokio::test]
async fn user_providers_list_models_from_a_command_or_a_fixed_list() {
    let runner = FakeRunner::default()
        .with("aider", None, None)
        .with("fixed", None, None)
        .with("flagless", None, None)
        .printing("aider", "gpt-x\nlocal/qwen:7b\n")
        .printing("flagless", "never-read\n");
    let fx = Fixture::new(runner);
    fx.write_user_providers(
        r#"
        [[provider]]
        name = "Aider"
        program = "aider"
        model_flag = "--model"
        models_args = ["--list-models", "all"]

        [[provider]]
        name = "Fixed"
        program = "fixed"
        model_flag = "-m"
        models = ["one", "two"]

        [[provider]]
        name = "Flagless"
        program = "flagless"
        models_args = ["models"]
        "#,
    );
    let models = fx.service.models(false).await;
    let listed: Vec<(&str, Vec<&str>)> = models
        .iter()
        .map(|entry| (entry.provider.as_str(), model_ids(entry)))
        .collect();
    assert_eq!(
        listed,
        [
            ("aider", vec!["gpt-x", "local/qwen:7b"]),
            ("fixed", vec!["one", "two"]),
            // No flag to pass a model with, so none is offered.
            ("flagless", vec![]),
        ]
    );
    assert!(models.iter().all(|entry| !entry.chat));
    assert_eq!(fx.runner.calls(), ["/fake/bin/aider --list-models all"]);

    let mut request = fx.request("fixed");
    request.model = Some("two".into());
    request.prompt = Some("go".into());
    fx.service.start(request).await.unwrap();
    assert_eq!(fx.spawner.requests()[0].args, ["-m", "two", "go"]);
}

// ---------------------------------------------------------------------------
// Files that cannot be used, news that cannot be read.

/// Something in the way of both files: they can be neither read nor written.
#[tokio::test]
async fn agents_still_run_when_their_files_can_be_neither_read_nor_written() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.sessions_file()).unwrap();
    std::fs::create_dir_all(fx.spawned_file()).unwrap();
    let fx = fx.restart(all_installed());
    assert!(fx.service.sessions().await.is_empty());
    assert!(fx.remembered().is_empty());

    let session = fx.start_active_in("claude", "wt-a").await;
    assert_eq!(session.status, SessionStatus::Running);
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
    fx.exit(&session.terminal_id, Some(0));
    next_agents_event(&mut events, "finished").await;
    fx.service.forget(&session.id).await.unwrap();
    assert!(fx.service.sessions().await.is_empty());
    assert_eq!(fx.remembered().len(), 1);
}

#[tokio::test]
async fn a_worktree_that_is_gone_is_dropped_even_when_the_record_cannot_be_rewritten() {
    let fx = Fixture::new(all_installed());
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;

    std::fs::remove_dir(fx.root().join("wt-new")).unwrap();
    // A directory where the new record would be written first.
    std::fs::create_dir(fx.spawned_file().with_extension("json.tmp")).unwrap();
    let fx = fx.restart(all_installed());
    assert!(fx.remembered().is_empty());
}

#[tokio::test]
async fn after_shutdown_no_worktree_is_added_to_the_record() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-a").await;
    std::fs::create_dir_all(fx.root().join("wt-new")).unwrap();
    let mut events = fx.events.subscribe();

    fx.service.shutdown();
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.remembered().len(), 1, "in memory it is known");

    let fx = fx.restart(all_installed());
    assert!(fx.remembered().is_empty());
}

#[tokio::test]
async fn worktree_news_that_cannot_be_read_is_skipped_and_the_next_is_not() {
    let fx = Fixture::new(all_installed());
    fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();
    for kind in ["created", "removed", "listed"] {
        for payload in [json!(null), json!({ "path": 7, "repo": [] })] {
            fx.events.publish("worktrees", kind, payload);
        }
    }
    fx.worktree_created("wt-new");
    next_agents_event(&mut events, "worktree_spawned").await;
    assert_eq!(fx.spawned().await, [[fx.worktree("wt-new")]]);
}

/// With no worktrees feature to ask, only the disk can tell what is gone.
#[tokio::test]
async fn falling_behind_the_bus_with_no_lists_to_ask_drops_what_is_not_on_disk() {
    let fx = Fixture::new(all_installed());
    let session = fx.start_active_in("claude", "wt-a").await;
    let mut events = fx.events.subscribe();
    for name in ["wt-kept", "wt-gone"] {
        std::fs::create_dir_all(fx.root().join(name)).unwrap();
        fx.spawner.active_now(&session.terminal_id);
        fx.worktree_created(name);
        next_agents_event(&mut events, "worktree_spawned").await;
    }
    assert_eq!(fx.remembered().len(), 2);

    std::fs::remove_dir(fx.root().join("wt-gone")).unwrap();
    for number in 0..1100 {
        fx.events
            .publish("agent_chat", "delta", json!({ "id": "c1", "n": number }));
    }
    settle(&fx.events).await;

    let kept = fx.worktree("wt-kept");
    assert_eq!(fx.spawned().await, [[kept.clone()]]);
    assert_eq!(fx.remembered(), [(kept, "claude".to_string())]);
    let gone = fx.worktree("wt-gone");
    for file in [fx.sessions_file(), fx.spawned_file()] {
        let text = std::fs::read_to_string(file).unwrap();
        assert!(!text.contains(&gone), "{text}");
    }
}

#[tokio::test]
async fn the_worktree_a_chat_starts_in_is_shown_as_a_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let ctx = Context {
        events: EventBus::new(),
        data_dir: tmp.path().join("data"),
    };
    let service = Service::with_chat_adapters(
        ctx,
        Arc::new(FakeSpawner::default()),
        Arc::new(
            FakeRunner::default()
                .with("claude", Some("claude 1.0.0"), Some(0))
                .at("claude", "/bin/sh"),
        ),
        testing::scripted_claude(),
    );
    let worktrees = Arc::new(testing::FakeWorktrees::default());
    service.attach_worktrees(worktrees.clone());
    let home = tmp.path().canonicalize().unwrap();
    let home = home.to_str().unwrap();
    let request = |provider: &str| workspace_protocol::agents::StartChat {
        provider: provider.into(),
        worktree: home.into(),
        prompt: None,
        title: None,
        mode: None,
        model: None,
        make_worktree: false,
        ..workspace_protocol::agents::StartChat::default()
    };

    // A chat that does not start is no reason to show anything.
    let refused = service.start_chat(request("no-such-provider")).await;
    assert!(refused.is_err(), "{refused:?}");
    assert_eq!(worktrees.shown(), Vec::<String>::new());

    let session = service.start_chat(request("claude")).await.unwrap();
    assert_eq!(session.home, home);
    assert_eq!(worktrees.shown(), [home]);
}

/// Runs git for test setup, ignoring the user's and the system's git config.
fn git(dir: &Path, args: &[&str]) {
    let output = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=Test"])
        .args(["-c", "user.email=test@example.invalid"])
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

/// The real worktrees feature, seen the way this service sees it.
#[tokio::test]
async fn the_worktrees_feature_lists_its_repositories_and_shows_a_worktree() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().canonicalize().unwrap();
    let (repo, broken) = (root.join("repo"), root.join("broken"));
    for dir in [&repo, &broken] {
        std::fs::create_dir(dir).unwrap();
        git(dir, &["init", "--quiet", "--initial-branch=main"]);
        git(dir, &["commit", "--quiet", "--allow-empty", "-m", "first"]);
    }
    let feature = crate::worktrees::Service::new(Context {
        events: EventBus::new(),
        data_dir: root.join("data"),
    });
    feature.add_repo(repo.to_str().unwrap()).await.unwrap();
    feature.add_repo(broken.to_str().unwrap()).await.unwrap();
    // Made by someone else, so it is not one of the user's workspaces yet.
    let made = root.join("made");
    git(
        &repo,
        &[
            "worktree",
            "add",
            "-q",
            "-b",
            "feat/x",
            made.to_str().unwrap(),
        ],
    );
    // Listing this one fails, which must not read as "it has no worktrees".
    std::fs::remove_dir_all(&broken).unwrap();

    let worktrees: &dyn Worktrees = &feature;
    let find = |listed: Vec<ListedRepo>| {
        assert_eq!(listed.len(), 1, "{listed:?}");
        assert_eq!(listed[0].repo, repo.to_str().unwrap());
        assert_eq!(listed[0].worktrees.len(), 2, "{listed:?}");
        let mut all = listed[0].worktrees.iter();
        all.find(|w| w.path == made.to_str().unwrap())
            .cloned()
            .unwrap()
    };
    let before = find(worktrees.repositories().await);
    assert_eq!(before.branch.as_deref(), Some("feat/x"));
    assert!(!before.shown);

    // A path that is nobody's worktree changes nothing.
    worktrees.show(root.to_str().unwrap()).await;
    assert!(!find(worktrees.repositories().await).shown);
    worktrees.show(made.to_str().unwrap()).await;
    assert!(find(worktrees.repositories().await).shown);
}
