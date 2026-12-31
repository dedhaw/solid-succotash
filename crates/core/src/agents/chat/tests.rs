//! The chat service against `testing::ScriptedClaude`: a shell script that
//! prints what Claude Code prints. No real CLI, no network, no sign-in.

use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast::Receiver;
use workspace_protocol::agents::{
    AnswerPermission, ChatDeltaEvent, ChatItem, ChatItemBody, ChatItemEvent, ChatSession,
    ChatStatus, ChatTranscript, PermissionDecision, PermissionStatus, StartChat, ToolKind,
    ToolStatus,
};
use workspace_protocol::Event;

use super::{mentions, recently_named, SPAWN_WINDOW_MS, TOPIC};
use crate::agents::testing::{scripted_claude, FakeRunner, FakeSpawner};
use crate::agents::Service;
use crate::{Context, Error, EventBus};

struct Harness {
    agents: Service,
    bus: EventBus,
    events: Receiver<Event>,
    tmp: tempfile::TempDir,
}

impl Harness {
    fn new() -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let events = ctx.events.subscribe();
        let bus = ctx.events.clone();
        let runner = FakeRunner::default()
            .with("claude", Some("claude 1.0.0"), Some(0))
            .with("codex", Some("codex 1.0.0"), Some(0))
            .at("claude", "/bin/sh");
        let agents = Service::with_chat_adapters(
            ctx,
            Arc::new(FakeSpawner::default()),
            Arc::new(runner),
            scripted_claude(),
        );
        Self {
            agents,
            bus,
            events,
            tmp,
        }
    }

    fn worktree(&self) -> String {
        self.tmp.path().to_str().unwrap().to_string()
    }

    async fn start(&self, prompt: Option<&str>) -> ChatSession {
        self.agents
            .chat
            .start(StartChat {
                provider: "claude".into(),
                worktree: self.worktree(),
                prompt: prompt.map(str::to_string),
                title: None,
            })
            .await
            .unwrap()
    }

    /// Polls until the session looks like `wanted`.
    async fn until(&self, id: &str, wanted: impl Fn(&ChatTranscript) -> bool) -> ChatTranscript {
        for _ in 0..1000 {
            let transcript = self.agents.chat.transcript(id).unwrap();
            if wanted(&transcript) {
                return transcript;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!(
            "the session never got there: {:#?}",
            self.agents.chat.transcript(id).unwrap()
        );
    }

    async fn until_status(&self, id: &str, status: ChatStatus) -> ChatTranscript {
        self.until(id, |transcript| transcript.session.status == status)
            .await
    }

    /// Every chat event published so far.
    fn drain(&mut self) -> Vec<Event> {
        let mut events = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            if event.topic == TOPIC {
                events.push(event);
            }
        }
        events
    }
}

fn bodies(transcript: &ChatTranscript) -> Vec<&ChatItemBody> {
    transcript.items.iter().map(|item| &item.body).collect()
}

fn texts(transcript: &ChatTranscript) -> Vec<&str> {
    transcript
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ChatItemBody::Assistant { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn allow() -> AnswerPermission {
    AnswerPermission {
        decision: PermissionDecision::Allow,
        message: None,
    }
}

/// Rebuilds a transcript from events alone, the way a client does.
fn replay(events: &[Event]) -> Vec<ChatItem> {
    let mut items: Vec<ChatItem> = Vec::new();
    let mut last_seq = 0;
    for event in events {
        match event.kind.as_str() {
            "item" => {
                let change: ChatItemEvent = serde_json::from_value(event.payload.clone()).unwrap();
                assert_eq!(change.seq, last_seq + 1, "seq must not skip or repeat");
                last_seq = change.seq;
                match items.iter_mut().find(|item| item.id == change.item.id) {
                    Some(item) => *item = change.item,
                    None => items.push(change.item),
                }
            }
            "delta" => {
                let delta: ChatDeltaEvent = serde_json::from_value(event.payload.clone()).unwrap();
                assert_eq!(delta.seq, last_seq + 1, "seq must not skip or repeat");
                last_seq = delta.seq;
                let item = items.iter_mut().find(|item| item.id == delta.item_id);
                match item.map(|item| &mut item.body) {
                    Some(ChatItemBody::Assistant { text, .. }) => text.push_str(&delta.text),
                    other => panic!("a delta for something that is not text: {other:?}"),
                }
            }
            "session" => {
                let seq = event.payload["seq"].as_u64().unwrap();
                assert_eq!(seq, last_seq + 1, "seq must not skip or repeat");
                last_seq = seq;
            }
            _ => {}
        }
    }
    items
}

#[tokio::test]
async fn a_turn_streams_into_the_transcript_and_ends_done() {
    let mut h = Harness::new();
    let session = h.start(Some("hello there")).await;
    assert_eq!(session.status, ChatStatus::Working);
    assert_eq!(session.title, "hello there");
    assert!(session.running);

    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(
        bodies(&transcript),
        vec![
            &ChatItemBody::User {
                text: "hello there".into()
            },
            &ChatItemBody::Assistant {
                text: "Hello".into(),
                streaming: false
            },
            &ChatItemBody::Result {
                ok: true,
                interrupted: false,
                error: None,
                duration_ms: Some(12)
            },
        ]
    );
    assert_eq!(transcript.session.model.as_deref(), Some("claude-test-1"));
    assert_eq!(transcript.session.cost_usd, Some(0.5));
    assert!(
        transcript.session.running,
        "the agent waits for the next message"
    );

    // The events alone rebuild the same transcript, and say how it went.
    let events = h.drain();
    assert_eq!(replay(&events), transcript.items);
    assert!(events.iter().any(|event| event.kind == "delta"));
    let statuses: Vec<String> = events
        .iter()
        .filter(|event| event.kind == "session")
        .map(|event| event.payload["status"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(statuses.first().map(String::as_str), Some("idle"));
    assert!(statuses.contains(&"working".to_string()));
    assert_eq!(statuses.last().map(String::as_str), Some("done"));

    // A second turn in the same process.
    h.agents.chat.send(&session.id, "hello again").unwrap();
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && transcript.items.len() == 6
        })
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "Hello"]);
}

#[tokio::test]
async fn tool_rows_carry_a_kind_a_relative_path_and_line_counts() {
    let h = Harness::new();
    let session = h.start(Some("edit the file")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    let tools: Vec<&ChatItemBody> = bodies(&transcript)
        .into_iter()
        .filter(|body| matches!(body, ChatItemBody::Tool { .. }))
        .collect();
    assert_eq!(
        tools,
        vec![
            &ChatItemBody::Tool {
                tool: "Read".into(),
                kind: ToolKind::Read,
                target: Some("lib/auth.ts".into()),
                status: ToolStatus::Done,
                added: None,
                removed: None,
                subagent: None,
            },
            &ChatItemBody::Tool {
                tool: "Edit".into(),
                kind: ToolKind::Edit,
                target: Some("lib/auth.ts".into()),
                status: ToolStatus::Done,
                added: Some(2),
                removed: Some(1),
                subagent: None,
            },
        ]
    );
}

#[tokio::test]
async fn an_allowed_permission_request_lets_the_tool_run() {
    let mut h = Harness::new();
    let session = h.start(Some("permission please")).await;
    let waiting = h.until_status(&session.id, ChatStatus::Needs).await;

    let [pending] = waiting.session.pending.as_slice() else {
        panic!(
            "expected one pending request: {:?}",
            waiting.session.pending
        );
    };
    assert_eq!(pending.request_id, "req-1");
    assert_eq!(pending.tool, "Bash");
    assert_eq!(pending.kind, ToolKind::Command);
    assert_eq!(pending.target.as_deref(), Some("npm install"));
    let card = waiting
        .items
        .iter()
        .find(|item| item.id == pending.item_id)
        .unwrap();
    assert!(matches!(
        card.body,
        ChatItemBody::Permission {
            status: PermissionStatus::Pending,
            ..
        }
    ));
    // The request reached every window as a session event.
    assert!(h.drain().iter().any(|event| event.kind == "session"
        && event.payload["status"] == "needs"
        && event.payload["pending"][0]["target"] == "npm install"));

    h.agents.chat.answer(&session.id, "req-1", allow()).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert!(transcript.session.pending.is_empty());
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Permission {
            status: PermissionStatus::Allowed,
            ..
        }
    )));
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Tool {
            status: ToolStatus::Done,
            ..
        }
    )));
    assert_eq!(texts(&transcript), vec!["Installed"]);

    // It can only be answered once.
    let again = h.agents.chat.answer(&session.id, "req-1", allow());
    assert!(matches!(again, Err(Error::NotFound(_))), "{again:?}");
}

#[tokio::test]
async fn a_denied_permission_request_stops_the_tool_not_the_turn() {
    let h = Harness::new();
    let session = h.start(Some("permission please")).await;
    h.until_status(&session.id, ChatStatus::Needs).await;
    h.agents
        .chat
        .answer(
            &session.id,
            "req-1",
            AnswerPermission {
                decision: PermissionDecision::Deny,
                message: Some("not on this branch".into()),
            },
        )
        .unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Permission {
            status: PermissionStatus::Denied,
            ..
        }
    )));
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Tool {
            status: ToolStatus::Denied,
            ..
        }
    )));
    assert_eq!(texts(&transcript), vec!["Not installed"]);
}

#[tokio::test]
async fn interrupting_a_turn_that_waits_for_permission_cancels_the_request() {
    let h = Harness::new();
    let session = h.start(Some("permission please")).await;
    h.until_status(&session.id, ChatStatus::Needs).await;

    h.agents.chat.interrupt(&session.id).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert!(transcript.session.pending.is_empty());
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Permission {
            status: PermissionStatus::Cancelled,
            ..
        }
    )));
    assert!(matches!(
        bodies(&transcript).last(),
        Some(ChatItemBody::Result {
            ok: false,
            interrupted: true,
            error: None,
            ..
        })
    ));
    // Too late to answer.
    let late = h.agents.chat.answer(&session.id, "req-1", allow());
    assert!(matches!(late, Err(Error::NotFound(_))), "{late:?}");

    // The agent is still there for the next message.
    assert!(transcript.session.running);
    h.agents.chat.send(&session.id, "hello").unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Hello"]);
}

#[tokio::test]
async fn interrupting_a_working_agent_ends_the_turn_and_keeps_the_session() {
    let h = Harness::new();
    let session = h.start(Some("hang on")).await;
    h.until(&session.id, |transcript| {
        texts(transcript) == vec!["Thinking"]
    })
    .await;

    // A second message has to wait for the turn.
    let busy = h.agents.chat.send(&session.id, "hello");
    assert!(matches!(busy, Err(Error::Invalid(_))), "{busy:?}");

    h.agents.chat.interrupt(&session.id).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(
        bodies(&transcript)[1..],
        [
            &ChatItemBody::Assistant {
                text: "Thinking".into(),
                streaming: false
            },
            &ChatItemBody::Result {
                ok: false,
                interrupted: true,
                error: None,
                duration_ms: Some(7)
            },
        ]
    );
    assert!(transcript.session.running);
    // With no turn running there is nothing to interrupt, and that is fine.
    h.agents.chat.interrupt(&session.id).unwrap();
}

#[tokio::test]
async fn a_crash_mid_stream_fails_the_session_and_closes_what_was_open() {
    let mut h = Harness::new();
    let session = h.start(Some("crash now")).await;
    let transcript = h
        .until(&session.id, |transcript| !transcript.session.running)
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Failed);
    assert_eq!(
        bodies(&transcript)[1..3],
        [
            &ChatItemBody::Assistant {
                text: "Half an ans".into(),
                streaming: false
            },
            &ChatItemBody::Tool {
                tool: "Bash".into(),
                kind: ToolKind::Command,
                target: Some("sleep 100".into()),
                status: ToolStatus::Failed,
                added: None,
                removed: None,
                subagent: None,
            },
        ]
    );
    let Some(ChatItemBody::Error { message }) = bodies(&transcript).last().copied() else {
        panic!("expected an error item last: {:#?}", transcript.items);
    };
    assert!(
        message.contains("Claude Code stopped unexpectedly"),
        "{message}"
    );
    assert!(message.contains("exit code 3"), "{message}");
    assert!(message.contains("fatal: something broke"), "{message}");

    let events = h.drain();
    assert_eq!(replay(&events), transcript.items);
    let last = events.iter().rev().find(|event| event.kind == "session");
    assert_eq!(last.unwrap().payload["status"], "failed");
    assert_eq!(last.unwrap().payload["running"], false);

    let gone = h.agents.chat.send(&session.id, "hello");
    assert!(matches!(gone, Err(Error::Invalid(_))), "{gone:?}");
}

#[tokio::test]
async fn malformed_lines_are_skipped_and_the_turn_goes_on() {
    let h = Harness::new();
    let session = h.start(Some("garbage in")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(
        bodies(&transcript),
        vec![
            &ChatItemBody::User {
                text: "garbage in".into()
            },
            &ChatItemBody::Assistant {
                text: "Still here".into(),
                streaming: false
            },
            &ChatItemBody::Result {
                ok: true,
                interrupted: false,
                error: None,
                duration_ms: Some(12)
            },
        ]
    );
}

#[tokio::test]
async fn sub_agents_are_listed_with_the_tool_calls_they_made() {
    let h = Harness::new();
    let session = h.start(Some("use a subagent")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;

    let [summary] = transcript.session.subagents.as_slice() else {
        panic!("expected one sub-agent: {:?}", transcript.session.subagents);
    };
    assert_eq!(summary.name, "Explore");
    assert_eq!(summary.description.as_deref(), Some("List the files"));
    assert_eq!(summary.status, ToolStatus::Done);

    let item = transcript
        .items
        .iter()
        .find(|item| item.id == summary.item_id)
        .unwrap();
    assert_eq!(
        item.body,
        ChatItemBody::Subagent {
            name: "Explore".into(),
            description: Some("List the files".into()),
            status: ToolStatus::Done,
        }
    );
    assert!(bodies(&transcript).contains(&&ChatItemBody::Tool {
        tool: "Bash".into(),
        kind: ToolKind::Command,
        target: Some("ls".into()),
        status: ToolStatus::Done,
        added: None,
        removed: None,
        subagent: Some(summary.item_id.clone()),
    }));
}

#[tokio::test]
async fn a_failed_turn_reports_why_and_leaves_the_agent_running() {
    let h = Harness::new();
    let session = h.start(Some("fail this")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Failed).await;
    assert_eq!(
        bodies(&transcript).last().copied(),
        Some(&ChatItemBody::Result {
            ok: false,
            interrupted: false,
            error: Some("Not signed in. Run the sign-in first.".into()),
            duration_ms: Some(3),
        })
    );
    assert!(transcript.session.running);
}

#[tokio::test]
async fn stopping_ends_the_process_and_keeps_the_transcript_until_removed() {
    let mut h = Harness::new();
    let session = h.start(Some("hang on")).await;
    h.until(&session.id, |transcript| {
        texts(transcript) == vec!["Thinking"]
    })
    .await;

    h.agents.chat.stop(&session.id).await.unwrap();
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert!(!transcript.session.running);
    assert_eq!(transcript.session.status, ChatStatus::Idle);
    assert!(
        !bodies(&transcript)
            .iter()
            .any(|body| matches!(body, ChatItemBody::Error { .. })),
        "stopping on purpose is not an error"
    );
    // Stopping twice is fine.
    h.agents.chat.stop(&session.id).await.unwrap();

    h.agents.chat.remove(&session.id).await.unwrap();
    assert!(h.agents.chat.sessions().is_empty());
    assert!(matches!(
        h.agents.chat.transcript(&session.id),
        Err(Error::NotFound(_))
    ));
    let events = h.drain();
    let last = events.last().unwrap();
    assert_eq!(
        (last.kind.as_str(), &last.payload["id"]),
        ("removed", &serde_json::json!(session.id))
    );
}

#[tokio::test]
async fn an_agent_that_exits_during_a_turn_fails_it_whatever_its_exit_code() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.send(&session.id, "quit").unwrap();
    let transcript = h
        .until(&session.id, |transcript| !transcript.session.running)
        .await;
    // It left in the middle of the turn "quit" started, so that turn failed.
    assert_eq!(transcript.session.status, ChatStatus::Failed);
    assert!(matches!(
        bodies(&transcript).last(),
        Some(ChatItemBody::Error { message }) if message.contains("exit code 0")
    ));
}

#[tokio::test]
async fn a_chat_without_a_prompt_starts_idle() {
    let h = Harness::new();
    let session = h.start(None).await;
    assert_eq!(session.status, ChatStatus::Idle);
    assert_eq!(session.title, "Claude Code");
    assert!(session.running);
    assert!(h
        .agents
        .chat
        .transcript(&session.id)
        .unwrap()
        .items
        .is_empty());
    assert_eq!(h.agents.chat.sessions(), vec![session]);
}

#[tokio::test]
async fn bad_requests_are_refused_with_a_reason() {
    let h = Harness::new();
    let start = |provider: &str, worktree: String| StartChat {
        provider: provider.into(),
        worktree,
        prompt: None,
        title: None,
    };
    let unknown = h.agents.chat.start(start("nope", h.worktree())).await;
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");

    // Installed, but it has no chat mode.
    let terminal_only = h.agents.chat.start(start("codex", h.worktree())).await;
    match terminal_only {
        Err(Error::Invalid(message)) => assert!(message.contains("terminal"), "{message}"),
        other => panic!("expected invalid, got {other:?}"),
    }

    let nowhere = h
        .agents
        .chat
        .start(start("claude", "relative/path".into()))
        .await;
    assert!(matches!(nowhere, Err(Error::Invalid(_))), "{nowhere:?}");

    let session = h.start(None).await;
    for text in ["", "   ", "nul\0byte"] {
        let refused = h.agents.chat.send(&session.id, text);
        assert!(matches!(refused, Err(Error::Invalid(_))), "{text:?}");
    }
    let missing = h.agents.chat.send("no-such-chat", "hello");
    assert!(matches!(missing, Err(Error::NotFound(_))), "{missing:?}");
    assert!(matches!(
        h.agents.chat.interrupt("no-such-chat"),
        Err(Error::NotFound(_))
    ));
    assert!(h
        .agents
        .chat
        .sessions()
        .iter()
        .all(|session| session.status == ChatStatus::Idle));
}

#[tokio::test]
async fn providers_say_whether_they_can_chat() {
    let h = Harness::new();
    let providers = h.agents.providers().await;
    let chat = |id: &str| {
        providers
            .iter()
            .find(|provider| provider.id == id)
            .unwrap()
            .chat
    };
    assert!(chat("claude"));
    assert!(!chat("codex"));
    assert!(!chat("gemini"));
    assert!(!chat("opencode"));
}

#[tokio::test]
async fn nothing_from_the_agent_but_the_named_fields_is_kept() {
    let mut h = Harness::new();
    let session = h.start(Some("hello")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    // The fake prints an account field on `init` and an expiry on `result`.
    let kept = format!(
        "{}{}",
        serde_json::to_string(&transcript).unwrap(),
        serde_json::to_string(&h.drain()).unwrap()
    );
    assert!(!kept.contains("must never be kept"), "{kept}");
    assert!(!kept.contains("apiKeySource"));
    assert!(!kept.contains("credential"));
}

impl Harness {
    /// A directory `name` to use as a worktree.
    fn dir(&self, name: &str) -> String {
        let path = self.tmp.path().join(name);
        std::fs::create_dir_all(&path).unwrap();
        path.to_str().unwrap().to_string()
    }

    async fn start_in(&self, name: &str, prompt: Option<&str>) -> ChatSession {
        let request = StartChat {
            provider: "claude".into(),
            worktree: self.dir(name),
            prompt: prompt.map(str::to_string),
            title: None,
        };
        self.agents.chat.start(request).await.unwrap()
    }

    /// Says, as the worktrees feature would, that `wt-new` on branch
    /// `feat/new` was made outside the app in the repository whose worktrees
    /// are `a` and `b`.
    fn worktree_created(&self) {
        self.bus.publish(
            "worktrees",
            "created",
            serde_json::json!({
                "repo": self.dir("a"),
                "repo_id": "r1",
                "path": self.tmp.path().join("wt-new"),
                "branch": "feat/new",
                "origin": "external",
                "worktrees": [self.dir("a"), self.dir("b"), self.tmp.path().join("wt-new")],
            }),
        );
    }

    fn new_worktree(&self) -> String {
        self.tmp.path().join("wt-new").to_str().unwrap().to_string()
    }

    /// Lets the agents service handle everything published so far.
    async fn settle(&self) {
        tokio::time::sleep(Duration::from_millis(30)).await;
    }

    fn spawned(&self) -> Vec<Vec<String>> {
        let sessions = self.agents.chat.sessions();
        sessions.into_iter().map(|s| s.spawned).collect()
    }
}

#[tokio::test]
async fn the_chat_that_ran_the_command_is_the_one_that_made_the_worktree() {
    let mut h = Harness::new();
    // Three agents run in the repository; only one made a worktree.
    let maker = h.start_in("b", Some("add a worktree")).await;
    h.until_status(&maker.id, ChatStatus::Done).await;
    let other = h.start_in("a", None).await;
    let terminal = crate::agents::StartSession {
        provider: "codex".into(),
        worktree: h.dir("a"),
        prompt: None,
        title: None,
    };
    h.agents.start(terminal).await.unwrap();
    h.drain();

    h.worktree_created();

    let transcript = h
        .until(&maker.id, |transcript| {
            !transcript.session.spawned.is_empty()
        })
        .await;
    assert_eq!(transcript.session.spawned, [h.new_worktree()]);
    assert!(h
        .agents
        .chat
        .transcript(&other.id)
        .unwrap()
        .session
        .spawned
        .is_empty());
    assert!(h.agents.sessions().await[0].spawned.is_empty());

    // Chat lists refresh from the session event; the rest from `agents`.
    h.settle().await;
    let mut session_events = Vec::new();
    let mut spawned_events = Vec::new();
    while let Ok(event) = h.events.try_recv() {
        match (event.topic.as_str(), event.kind.as_str()) {
            ("agent_chat", "session") => session_events.push(event.payload),
            ("agents", "worktree_spawned") => spawned_events.push(event.payload),
            _ => {}
        }
    }
    assert_eq!(session_events.len(), 1);
    assert_eq!(session_events[0]["id"], maker.id.as_str());
    assert_eq!(
        session_events[0]["spawned"],
        serde_json::json!([h.new_worktree()])
    );
    assert_eq!(session_events[0]["seq"], transcript.session.seq);
    assert_eq!(
        spawned_events,
        [serde_json::json!({
            "repo": h.dir("a"),
            "path": h.new_worktree(),
            "branch": "feat/new",
            "agent": {
                "kind": "chat",
                "id": maker.id,
                "provider": "claude",
                "worktree": h.dir("b"),
            },
        })]
    );
}

#[tokio::test]
async fn the_only_chat_running_in_the_repository_made_the_worktree() {
    let h = Harness::new();
    // It never named the worktree: its harness may have made it.
    let chat = h.start_in("a", None).await;

    h.worktree_created();

    h.until(&chat.id, |transcript| {
        transcript.session.spawned == [h.new_worktree()]
    })
    .await;
}

#[tokio::test]
async fn a_stopped_chat_and_two_silent_chats_are_linked_to_nothing() {
    let h = Harness::new();
    let stopped = h.start_in("a", None).await;
    h.agents.chat.stop(&stopped.id).await.unwrap();
    h.worktree_created();
    h.settle().await;
    assert!(h.spawned().iter().all(Vec::is_empty));

    // Two running, and neither named it: it could be either, so it is neither.
    h.start_in("a", None).await;
    h.start_in("b", None).await;
    h.worktree_created();
    h.settle().await;
    assert!(h.spawned().iter().all(Vec::is_empty));
}

fn tool(at_ms: u64, target: &str) -> ChatItem {
    ChatItem {
        id: "i1".into(),
        at_ms,
        body: ChatItemBody::Tool {
            tool: "Bash".into(),
            kind: ToolKind::Command,
            target: Some(target.into()),
            status: ToolStatus::Done,
            added: None,
            removed: None,
            subagent: None,
        },
    }
}

#[test]
fn only_a_recent_tool_call_counts_as_naming_a_worktree() {
    let now = 10 * SPAWN_WINDOW_MS;
    let named =
        |items: &[ChatItem]| recently_named(items, now, "/repos/app-fix/", Some("feat/fix"));

    assert!(named(&[tool(now - 1000, "git worktree add ../app-fix")]));
    assert!(named(&[tool(
        now - 1000,
        "git worktree add /repos/app-fix"
    )]));
    assert!(named(&[tool(
        now - 1000,
        "git branch feat/fix && ./make-worktree.sh"
    )]));
    assert!(!named(&[tool(now - 1000, "git status")]));
    assert!(!named(&[tool(
        now - SPAWN_WINDOW_MS - 1,
        "git worktree add ../app-fix"
    )]));

    // What the agent or the person said does not count, only what it ran.
    let said = ChatItem {
        id: "i2".into(),
        at_ms: now,
        body: ChatItemBody::User {
            text: "make a worktree called app-fix".into(),
        },
    };
    assert!(!named(&[said]));
}

#[test]
fn a_name_is_only_found_as_a_whole_word() {
    assert!(mentions("git worktree add ../fix -b x", "fix"));
    assert!(mentions("cd ../fix/src && ls", "fix"));
    assert!(mentions("git switch -c 'feat/fix'", "feat/fix"));
    assert!(mentions("made fix.", "fix"));
    assert!(!mentions("git commit -m prefix", "fix"));
    assert!(!mentions("git worktree add ../fix-2", "fix"));
    assert!(!mentions("cat fix.txt", "fix"));
    assert!(!mentions("cat my.fix", "fix"));
    assert!(!mentions("anything", ""));
}
