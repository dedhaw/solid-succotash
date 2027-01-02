//! The chat service against `testing::ScriptedClaude`: a shell script that
//! prints what Claude Code prints. No real CLI, no network, no sign-in.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use tokio::sync::broadcast::Receiver;
use workspace_protocol::agents::{
    ActivityKind, AnswerPermission, AnswerQuestion, ChatActivity, ChatDeltaEvent, ChatItem,
    ChatItemBody, ChatItemEvent, ChatMode, ChatSession, ChatStatus, ChatTranscript, ContextUsage,
    DiffHunk, NoticeLevel, PermissionDecision, PermissionStatus, PermissionSuggestion, PullStep,
    PullStepKind, QuestionAnswer, QuestionStatus, RateLimit, StartChat, ToolKind, ToolStatus,
};
use workspace_protocol::Event;

use super::Sent;
use super::{
    detail_size, make_room, mentions, worktree_evidence, WorktreeCall, WorktreeEvidence,
    CONTINUE_MESSAGE, SPAWN_WINDOW_MS, TOPIC, WORKTREE_CALL_WINDOW_MS,
};
use crate::agents::testing::{scripted_claude, FakeRunner, FakeSpawner};
use crate::agents::{Service, FAN_OUT_WINDOW_MS};
use crate::{Context, Error, EventBus, Result};

mod effort;
mod mcp;

pub(super) struct Harness {
    pub(super) agents: Service,
    spawner: Arc<FakeSpawner>,
    bus: EventBus,
    events: Receiver<Event>,
    pub(super) tmp: Arc<tempfile::TempDir>,
}

impl Harness {
    pub(super) fn new() -> Self {
        Self::at(Arc::new(tempfile::tempdir().unwrap()), true)
    }

    /// A service on the data directory `tmp`, with what an earlier one saved
    /// there. `installed` says whether the provider's CLI can be found.
    pub(super) fn at(tmp: Arc<tempfile::TempDir>, installed: bool) -> Self {
        Self::with_runner(tmp, installed, |runner| runner)
    }

    pub(super) fn with_runner(
        tmp: Arc<tempfile::TempDir>,
        installed: bool,
        change: impl FnOnce(FakeRunner) -> FakeRunner,
    ) -> Self {
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let events = ctx.events.subscribe();
        let bus = ctx.events.clone();
        let runner = FakeRunner::default()
            .with("claude", Some("claude 1.0.0"), Some(0))
            .with("codex", Some("codex 1.0.0"), Some(0));
        let runner = if installed {
            runner.at("claude", "/bin/sh")
        } else {
            FakeRunner::default()
        };
        let spawner = Arc::new(FakeSpawner::default());
        let agents = Service::with_chat_adapters(
            ctx,
            spawner.clone(),
            Arc::new(change(runner)),
            scripted_claude(),
        );
        Self {
            agents,
            spawner,
            bus,
            events,
            tmp,
        }
    }

    /// The temporary directory as the file system names it, which is how
    /// the service names worktrees.
    pub(super) fn root(&self) -> std::path::PathBuf {
        self.tmp.path().canonicalize().unwrap()
    }

    pub(super) fn worktree(&self) -> String {
        self.root().to_str().unwrap().to_string()
    }

    pub(super) async fn start(&self, prompt: Option<&str>) -> ChatSession {
        self.agents
            .chat
            .start(StartChat {
                provider: "claude".into(),
                worktree: self.worktree(),
                prompt: prompt.map(str::to_string),
                title: None,
                mode: None,
                model: None,
                make_worktree: false,
                ..StartChat::default()
            })
            .await
            .unwrap()
    }

    async fn start_with_model(&self, model: &str) -> ChatSession {
        let request = StartChat {
            provider: "claude".into(),
            worktree: self.worktree(),
            prompt: None,
            title: None,
            mode: None,
            model: Some(model.into()),
            make_worktree: false,
            ..StartChat::default()
        };
        self.agents.chat.start(request).await.unwrap()
    }

    /// Polls until the session looks like `wanted`. The limit only stops a
    /// test that will never get there; a busy machine needs far less.
    pub(super) async fn until(
        &self,
        id: &str,
        wanted: impl Fn(&ChatTranscript) -> bool,
    ) -> ChatTranscript {
        for _ in 0..12_000 {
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

    pub(super) async fn until_status(&self, id: &str, status: ChatStatus) -> ChatTranscript {
        self.until(id, |transcript| transcript.session.status == status)
            .await
    }

    /// Every chat event published so far.
    pub(super) fn drain(&mut self) -> Vec<Event> {
        let mut events = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            if event.topic == TOPIC {
                events.push(event);
            }
        }
        events
    }

    /// Drains until the agents have been quiet for a moment: a turn that
    /// has just ended can still say so once more.
    async fn drain_quiet(&mut self) {
        loop {
            self.settle().await;
            tokio::time::sleep(Duration::from_millis(30)).await;
            if self.drain().is_empty() && self.events.is_empty() {
                return;
            }
        }
    }
}

fn bodies(transcript: &ChatTranscript) -> Vec<&ChatItemBody> {
    transcript.items.iter().map(|item| &item.body).collect()
}

pub(super) fn texts(transcript: &ChatTranscript) -> Vec<&str> {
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
        suggestion: None,
    }
}

/// Rebuilds a transcript from events alone, the way a client does.
pub(super) fn replay(events: &[Event]) -> Vec<ChatItem> {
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
                text: "hello there".into(),
                images: Vec::new(),
                queue_id: None,
            },
            &ChatItemBody::Assistant {
                text: "Hello".into(),
                streaming: false,
                subagent: None,
            },
            &ChatItemBody::Result {
                ok: true,
                interrupted: false,
                error: None,
                duration_ms: Some(12),
                cost_usd: None,
                num_turns: None,
                output_tokens: None,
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
    h.agents
        .chat
        .send(&session.id, "hello again")
        .await
        .unwrap();
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && transcript.items.len() == 6
        })
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "Hello"]);
}

#[tokio::test]
async fn what_hooks_say_to_the_person_is_shown_and_their_context_is_not() {
    let mut h = Harness::new();
    let session = h.start(Some("hooks please")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents
        .chat
        .send(&session.id, "hooks again")
        .await
        .unwrap();
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done
                && matches!(
                    transcript
                        .items
                        .iter()
                        .filter(|item| matches!(item.body, ChatItemBody::Result { .. }))
                        .count(),
                    2
                )
        })
        .await;
    let notices: Vec<&str> = transcript
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ChatItemBody::Notice { text, level } => {
                assert_eq!(*level, NoticeLevel::Info);
                Some(text.as_str())
            }
            _ => None,
        })
        .collect();
    // The start hook's message is said once, however often the hook runs.
    assert_eq!(
        notices,
        vec![
            "This session is recorded.",
            "UserPromptSubmit says: Be kind.",
            "UserPromptSubmit says: Be kind.",
        ]
    );
    let kept = format!(
        "{}{}",
        serde_json::to_string(&transcript).unwrap(),
        serde_json::to_string(&h.drain()).unwrap()
    );
    assert!(!kept.contains("must never be kept"), "{kept}");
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
                description: None,
                subagent: None,
                summary: None,
                output: None,
                diff: None,
                diff_truncated: false,
                background: false,
            },
            &ChatItemBody::Tool {
                tool: "Edit".into(),
                kind: ToolKind::Edit,
                target: Some("lib/auth.ts".into()),
                status: ToolStatus::Done,
                added: Some(2),
                removed: Some(1),
                description: None,
                subagent: None,
                summary: None,
                output: None,
                diff: Some(vec![DiffHunk {
                    old_start: 7,
                    new_start: 7,
                    lines: vec![
                        " one".into(),
                        "-two".into(),
                        "+three".into(),
                        "+four".into()
                    ],
                }]),
                diff_truncated: false,
                background: false,
            },
        ]
    );
}

#[tokio::test]
async fn tool_rows_carry_what_the_call_printed_or_why_it_failed() {
    let mut h = Harness::new();
    let session = h.start(Some("it prints")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    let rows: Vec<_> = bodies(&transcript)
        .into_iter()
        .filter_map(|body| match body {
            ChatItemBody::Tool {
                tool,
                target,
                status,
                summary,
                output,
                ..
            } => Some((
                tool.as_str(),
                target.as_deref(),
                *status,
                summary.as_deref(),
                output.as_deref(),
            )),
            _ => None,
        })
        .collect();
    assert_eq!(
        rows,
        vec![
            ("Bash", Some("echo hi"), ToolStatus::Done, None, Some("hi")),
            (
                "Bash",
                Some("cat nope.txt"),
                ToolStatus::Failed,
                None,
                Some("Exit code 1\ncat: nope.txt: No such file or directory")
            ),
            // A tool with no target says what it was used for.
            (
                "Skill",
                None,
                ToolStatus::Done,
                Some("review"),
                Some("Launching skill: review")
            ),
        ]
    );
    // The output reaches a window with the row it belongs to.
    let events = h.drain();
    assert!(events.iter().any(|event| event.kind == "item"
        && event.payload["item"]["status"] == "done"
        && event.payload["item"]["output"] == "hi"));
    assert!(!serde_json::to_string(&events)
        .unwrap()
        .contains("must never be kept"));
}

#[tokio::test]
async fn a_request_allowed_for_good_is_not_asked_again_in_this_chat_only() {
    let mut h = Harness::new();
    let session = h.start(Some("permission please")).await;
    let waiting = h.until_status(&session.id, ChatStatus::Needs).await;
    let [pending] = waiting.session.pending.as_slice() else {
        panic!("expected one pending request");
    };
    // What is asked and how to always allow it, for every window. The mode
    // this app does not have is not among the offers.
    assert_eq!(pending.description.as_deref(), Some("Install the packages"));
    let offers: Vec<(&str, &str)> = pending
        .suggestions
        .iter()
        .map(|one| (one.id.as_str(), one.label.as_str()))
        .collect();
    assert_eq!(
        offers,
        vec![
            ("s0", "Always allow `npm install *` in this chat"),
            ("s2", "Always allow edits in this chat"),
        ]
    );
    assert!(h.drain().iter().any(|event| event.kind == "session"
        && event.payload["pending"][0]["suggestions"][0]["id"] == "s0"
        && event.payload["pending"][0]["description"] == "Install the packages"));

    // Not an offer, or not with a refusal: said so, and the request waits on.
    let answer = |decision, suggestion: &str| AnswerPermission {
        decision,
        message: None,
        suggestion: Some(suggestion.into()),
    };
    for bad in [
        answer(PermissionDecision::Allow, "s1"),
        answer(PermissionDecision::Allow, "nope"),
        answer(PermissionDecision::Deny, "s0"),
    ] {
        let refused = h.agents.chat.answer(&session.id, "req-1", bad);
        assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    }
    let still = h.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(still.session.status, ChatStatus::Needs);

    // The fake checks that the rule came back scoped to the session.
    h.agents
        .chat
        .answer(
            &session.id,
            "req-1",
            answer(PermissionDecision::Allow, "s0"),
        )
        .unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Installed, always"]);
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Permission {
            status: PermissionStatus::Allowed,
            ..
        }
    )));
}

#[test]
fn old_items_lose_their_detail_when_a_chat_holds_too_much() {
    let row = |output: Option<&str>| ChatItem {
        id: "i1".into(),
        at_ms: 0,
        body: ChatItemBody::Tool {
            tool: "Bash".into(),
            kind: ToolKind::Command,
            target: Some("make".into()),
            description: None,
            status: ToolStatus::Done,
            added: None,
            removed: None,
            subagent: None,
            summary: None,
            output: output.map(str::to_string),
            diff: Some(vec![DiffHunk {
                old_start: 1,
                new_start: 1,
                lines: vec!["+12345678".into()],
            }]),
            diff_truncated: true,
            background: false,
        },
    };
    let said = ChatItem {
        id: "i0".into(),
        at_ms: 0,
        body: ChatItemBody::User {
            text: "long ".repeat(100),
            images: Vec::new(),
            queue_id: None,
        },
    };
    // Ten bytes of output and nine of diff a row; what is said is not detail.
    assert_eq!(detail_size(&row(Some("0123456789")).body), 19);
    assert_eq!(detail_size(&said.body), 0);

    let mut items = vec![said.clone()];
    items.extend((0..10).map(|_| row(Some("0123456789"))));
    let mut total: usize = items.iter().map(|item| detail_size(&item.body)).sum();
    assert_eq!(total, 190);
    // Within the limit: nothing happens.
    make_room(&mut items, &mut total, 190);
    assert_eq!(total, 190);
    // Over it: the oldest go, down to three quarters of the limit.
    make_room(&mut items, &mut total, 100);
    assert_eq!(total, 57);
    assert_eq!(
        total,
        items
            .iter()
            .map(|item| detail_size(&item.body))
            .sum::<usize>()
    );
    assert_eq!(items[0], said);
    for (index, item) in items.iter().enumerate().skip(1) {
        let ChatItemBody::Tool {
            target,
            output,
            diff,
            diff_truncated,
            ..
        } = &item.body
        else {
            panic!("a row stays a row");
        };
        assert_eq!(target.as_deref(), Some("make"));
        let kept = index > 7;
        assert_eq!(output.is_some(), kept, "{index}");
        assert_eq!((diff.is_some(), *diff_truncated), (kept, kept), "{index}");
    }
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
                suggestion: None,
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
    h.agents.chat.send(&session.id, "hello").await.unwrap();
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
    let busy = h.agents.chat.send(&session.id, "hello").await;
    assert!(matches!(busy, Err(Error::Invalid(_))), "{busy:?}");

    h.agents.chat.interrupt(&session.id).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(
        bodies(&transcript)[1..],
        [
            &ChatItemBody::Assistant {
                text: "Thinking".into(),
                streaming: false,
                subagent: None,
            },
            &ChatItemBody::Result {
                ok: false,
                interrupted: true,
                error: None,
                duration_ms: Some(7),
                cost_usd: None,
                num_turns: None,
                output_tokens: None,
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
                streaming: false,
                subagent: None,
            },
            &ChatItemBody::Tool {
                tool: "Bash".into(),
                kind: ToolKind::Command,
                target: Some("sleep 100".into()),
                status: ToolStatus::Failed,
                added: None,
                removed: None,
                description: Some("Wait a while".into()),
                subagent: None,
                summary: None,
                output: None,
                diff: None,
                diff_truncated: false,
                background: false,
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

    // It had said which conversation it was in, so a message can start it again.
    assert!(transcript.session.resumable);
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
                text: "garbage in".into(),
                images: Vec::new(),
                queue_id: None,
            },
            // Among the garbage is a request the app does not know.
            &ChatItemBody::Notice {
                text: "The agent asked the app for something it cannot do here \
                       (`something_new`). The request was refused."
                    .into(),
                level: NoticeLevel::Warning,
            },
            &ChatItemBody::Assistant {
                text: "Still here".into(),
                streaming: false,
                subagent: None,
            },
            &ChatItemBody::Result {
                ok: true,
                interrupted: false,
                error: None,
                duration_ms: Some(12),
                cost_usd: None,
                num_turns: None,
                output_tokens: None,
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
    let ChatItemBody::Subagent {
        started_at_ms: Some(started_at_ms),
        ..
    } = item.body
    else {
        panic!("its task_started line came: {:?}", item.body);
    };
    assert_eq!(
        item.body,
        ChatItemBody::Subagent {
            name: "Explore".into(),
            description: Some("List the files".into()),
            prompt: Some("List what is here".into()),
            status: ToolStatus::Done,
            background: false,
            activity: None,
            tool_uses: None,
            tokens: None,
            duration_ms: None,
            // Its report to the agent.
            result: Some("a.txt".into()),
            subagent: None,
            started_at_ms: Some(started_at_ms),
        }
    );
    // What it said is kept with it, and is no part of the agent's own words.
    assert!(bodies(&transcript).contains(&&ChatItemBody::Assistant {
        text: "Looking around".into(),
        streaming: false,
        subagent: Some(summary.item_id.clone()),
    }));
    assert!(bodies(&transcript).contains(&&ChatItemBody::Tool {
        tool: "Bash".into(),
        kind: ToolKind::Command,
        target: Some("ls".into()),
        status: ToolStatus::Done,
        added: None,
        removed: None,
        description: None,
        subagent: Some(summary.item_id.clone()),
        summary: None,
        output: Some("a.txt".into()),
        diff: None,
        diff_truncated: false,
        background: false,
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
            cost_usd: None,
            num_turns: None,
            output_tokens: None,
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
    h.agents.chat.send(&session.id, "quit").await.unwrap();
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

impl Harness {
    /// The names of the slash commands listed for a worktree, once there are any.
    async fn command_names(&self, worktree: &str) -> Vec<String> {
        for _ in 0..500 {
            let commands = self.agents.chat.commands("claude", worktree);
            if !commands.is_empty() {
                return commands.into_iter().map(|command| command.name).collect();
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("no slash commands were listed for {worktree}");
    }
}

#[tokio::test]
async fn a_started_agent_lists_its_slash_commands_for_its_worktree() {
    let h = Harness::new();
    // Nothing is started to find out: before any chat there is no list.
    assert!(h.agents.chat.commands("claude", &h.worktree()).is_empty());

    // Asked as soon as the agent is up, before anything is said to it.
    let session = h.start(None).await;
    assert_eq!(
        h.command_names(&h.worktree()).await,
        vec!["compact", "usage"]
    );
    let commands = h.agents.chat.commands("claude", &h.worktree());
    assert_eq!(commands[0].argument_hint.as_deref(), Some("<instructions>"));
    assert_eq!(commands[1].aliases, vec!["cost"]);
    // However the path is written.
    let slashed = format!("{}/", h.worktree());
    assert_eq!(h.agents.chat.commands(" claude ", &slashed).len(), 2);

    // A worktree no chat has run in gets the provider's newest list; another
    // provider gets none.
    assert_eq!(h.agents.chat.commands("claude", "/somewhere/else").len(), 2);
    assert!(h.agents.chat.commands("codex", &h.worktree()).is_empty());

    // The list outlasts the chat, and the question changed nothing a client sees.
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert!(transcript.items.is_empty());
    assert_eq!(transcript.session.status, ChatStatus::Idle);
    h.agents.chat.remove(&session.id).await.unwrap();
    assert_eq!(h.agents.chat.commands("claude", &h.worktree()).len(), 2);
}

#[tokio::test]
async fn a_restored_chat_lists_its_slash_commands_again() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.flush();

    let again = h.restarted();
    assert_eq!(
        again.command_names(&h.worktree()).await,
        vec!["compact", "usage"]
    );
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
        mode: None,
        model: None,
        make_worktree: false,
        ..StartChat::default()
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
        let refused = h.agents.chat.send(&session.id, text).await;
        assert!(matches!(refused, Err(Error::Invalid(_))), "{text:?}");
    }
    let missing = h.agents.chat.send("no-such-chat", "hello").await;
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

    // Nor is it in what is written to disk.
    h.agents.chat.flush();
    let saved = std::fs::read_to_string(h.saved_path(&session.id)).unwrap();
    assert!(saved.contains("Hello"), "the transcript is saved");
    assert!(!saved.contains("must never be kept"), "{saved}");
    assert!(!saved.contains("apiKeySource"));
    assert!(!saved.contains("credential"));
}

impl Harness {
    /// A directory `name` to use as a worktree.
    fn dir(&self, name: &str) -> String {
        let path = self.root().join(name);
        std::fs::create_dir_all(&path).unwrap();
        path.to_str().unwrap().to_string()
    }

    async fn start_in(&self, name: &str, prompt: Option<&str>) -> ChatSession {
        let request = StartChat {
            provider: "claude".into(),
            worktree: self.dir(name),
            prompt: prompt.map(str::to_string),
            title: None,
            mode: None,
            model: None,
            make_worktree: false,
            ..StartChat::default()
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
                "path": self.root().join("wt-new"),
                "branch": "feat/new",
                "origin": "external",
                "worktrees": [self.dir("a"), self.dir("b"), self.root().join("wt-new")],
            }),
        );
    }

    fn new_worktree(&self) -> String {
        self.root().join("wt-new").to_str().unwrap().to_string()
    }

    /// Waits until the agents service has handled everything published so far.
    async fn settle(&self) {
        crate::agents::tests::settle(&self.bus).await;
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
    // The last thing the agent tells after a turn.
    h.until_effort(&maker.id, "medium").await;
    let other = h.start_in("a", None).await;
    let terminal = crate::agents::StartSession {
        provider: "codex".into(),
        worktree: h.dir("a"),
        prompt: None,
        title: None,
        model: None,
        effort: None,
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
    // It made the worktree to work in: that is where it belongs now.
    assert_eq!(session_events[0]["home"], h.new_worktree().as_str());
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
            "moved": true,
            "from": h.dir("b"),
            "workspace": "",
        })]
    );
}

#[tokio::test]
async fn a_chat_that_gave_a_sub_agent_its_own_worktree_made_the_worktree() {
    let h = Harness::new();
    // It never names the worktree: the harness picks the name.
    let chat = h.start_in("a", Some("start a swarm")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;
    // Another chat runs in the repository and made nothing.
    let other = h.start_in("b", None).await;

    h.worktree_created();

    h.until(&chat.id, |transcript| {
        transcript.session.spawned == [h.new_worktree()]
    })
    .await;
    let other = h.agents.chat.transcript(&other.id).unwrap();
    assert!(other.session.spawned.is_empty());
    let remembered = h.agents.spawned();
    assert_eq!(remembered.len(), 1);
    assert_eq!(remembered[0].path, h.new_worktree());
    assert_eq!(
        remembered[0].kind,
        workspace_protocol::agents::AgentKind::Chat
    );
}

#[tokio::test]
async fn the_only_chat_in_the_repository_did_not_make_a_worktree_it_never_touched() {
    let h = Harness::new();
    // It ran tools, none of them to do with a worktree: a person made this one.
    let chat = h.start_in("a", Some("edit the file")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;

    h.worktree_created();
    h.settle().await;

    assert!(h.spawned().iter().all(Vec::is_empty));
    assert!(h.agents.spawned().is_empty());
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

// ---------------------------------------------------------------------------
// Chats outlive the daemon. A "restart" here is a second service built on the
// same data directory, after the first wrote its chats (`flush`, as a crash
// would leave them, or `shutdown`).
// ---------------------------------------------------------------------------

impl Harness {
    /// The daemon after a restart: what a new one finds on this one's disk.
    pub(super) fn restarted(&self) -> Harness {
        Harness::at(self.tmp.clone(), true)
    }

    fn saved_path(&self, id: &str) -> std::path::PathBuf {
        self.tmp
            .path()
            .join("data/agents/chats")
            .join(format!("{id}.json"))
    }

    fn saved(&self, id: &str) -> serde_json::Value {
        serde_json::from_slice(&std::fs::read(self.saved_path(id)).unwrap()).unwrap()
    }

    /// Rewrites a saved chat, as if something else had been saved.
    fn edit_saved(&self, id: &str, edit: impl FnOnce(&mut serde_json::Value)) {
        let mut saved = self.saved(id);
        edit(&mut saved);
        std::fs::write(self.saved_path(id), saved.to_string()).unwrap();
    }

    fn only_session(&self) -> ChatSession {
        let mut sessions = self.agents.chat.sessions();
        assert_eq!(sessions.len(), 1, "{sessions:#?}");
        sessions.remove(0)
    }
}

/// True if anything in the transcript is still open.
fn anything_open(transcript: &ChatTranscript) -> bool {
    transcript.items.iter().any(|item| {
        matches!(
            item.body,
            ChatItemBody::Assistant {
                streaming: true,
                ..
            } | ChatItemBody::Tool {
                status: ToolStatus::Running,
                ..
            } | ChatItemBody::Subagent {
                status: ToolStatus::Running,
                ..
            } | ChatItemBody::Permission {
                status: PermissionStatus::Pending,
                ..
            }
        )
    })
}

fn last_error(transcript: &ChatTranscript) -> &str {
    match &transcript.items.last().unwrap().body {
        ChatItemBody::Error { message } => message,
        other => panic!("the last item is not an error: {other:?}"),
    }
}

#[tokio::test]
async fn a_chat_comes_back_after_a_restart_under_the_same_id_with_its_transcript() {
    let h = Harness::new();
    let session = h.start(Some("hello there")).await;
    let before = h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.flush();

    let mut again = h.restarted();
    let after = again.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(again.only_session(), after.session);
    assert_eq!(after.items, before.items);
    assert_eq!(after.session.id, before.session.id);
    assert_eq!(after.session.title, "hello there");
    assert_eq!(after.session.worktree, before.session.worktree);
    assert_eq!(after.session.model.as_deref(), Some("claude-test-1"));
    assert_eq!(after.session.cost_usd, Some(0.5));
    assert_eq!(after.session.started_at_ms, before.session.started_at_ms);
    assert_eq!(after.session.status, ChatStatus::Done);
    assert!(
        after.session.asleep && after.session.resumable && !after.session.running,
        "its agent was idle: it is started again when there is something to do"
    );
    assert_eq!(after.session.updated_at_ms, before.session.updated_at_ms);
    assert!(
        after.session.seq > before.session.seq,
        "what happens now is newer than anything a client saw before"
    );
    // Listing it again is not news: nobody was told anything.
    assert_eq!(again.drain().len(), 0);
}

#[tokio::test]
async fn a_restored_chat_is_resumed_on_the_same_conversation_and_takes_the_next_message() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.flush();
    assert_eq!(h.saved(&session.id)["provider_session"], "fake-session-1");

    let mut again = h.restarted();
    // At once: the message waits for the agent if it is not up yet.
    let said = again
        .agents
        .chat
        .send(&session.id, "which one")
        .await
        .unwrap();
    assert_eq!(said.id, "i4", "item numbers go on where they were");
    let transcript = again
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && transcript.items.len() > 4
        })
        .await;
    // The fake says how it was started: with the adapter's resume arguments.
    assert_eq!(texts(&transcript), vec!["Hello", "resumed fake-session-1"]);
    assert!(transcript.session.running);

    // Events go on from the restored counter without a gap.
    let events = again.drain();
    let seqs: Vec<u64> = events
        .iter()
        .filter_map(|event| event.payload["seq"].as_u64())
        .collect();
    assert!(
        seqs.windows(2).all(|pair| pair[1] == pair[0] + 1),
        "{seqs:?}"
    );
    assert_eq!(*seqs.last().unwrap(), transcript.session.seq);
}

#[tokio::test]
async fn a_chat_waiting_for_permission_is_continued_with_the_request_cleared() {
    let h = Harness::new();
    let session = h.start(Some("permission please")).await;
    h.until_status(&session.id, ChatStatus::Needs).await;
    h.agents.chat.flush();

    let again = h.restarted();
    // Before anything else happens: nothing is left open or waiting.
    let transcript = again.agents.chat.transcript(&session.id).unwrap();
    assert!(transcript.session.pending.is_empty());
    assert!(!anything_open(&transcript), "{transcript:#?}");
    assert!(transcript.session.running);
    // The request died with the old process and cannot be answered.
    let stale = again.agents.chat.answer(&session.id, "req-1", allow());
    assert!(matches!(stale, Err(Error::NotFound(_))), "{stale:?}");

    let transcript = again
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done
        })
        .await;
    assert_eq!(
        bodies(&transcript),
        vec![
            &ChatItemBody::User {
                text: "permission please".into(),
                images: Vec::new(),
                queue_id: None,
            },
            &ChatItemBody::Tool {
                tool: "Bash".into(),
                kind: ToolKind::Command,
                target: Some("npm install".into()),
                status: ToolStatus::Stopped,
                added: None,
                removed: None,
                description: None,
                subagent: None,
                summary: None,
                output: None,
                diff: None,
                diff_truncated: false,
                background: false,
            },
            &ChatItemBody::Permission {
                request_id: "req-1".into(),
                tool: "Bash".into(),
                kind: ToolKind::Command,
                target: Some("npm install".into()),
                calls: vec![],
                status: PermissionStatus::Cancelled,
                description: Some("Install the packages".into()),
                detail: None,
                suggestions: vec![
                    PermissionSuggestion {
                        id: "s0".into(),
                        label: "Always allow `npm install *` in this chat".into(),
                    },
                    PermissionSuggestion {
                        id: "s2".into(),
                        label: "Always allow edits in this chat".into(),
                    },
                ],
            },
            // The turn that was cut short, the message that picks it up, and
            // the agent going on.
            &ChatItemBody::Result {
                ok: false,
                interrupted: true,
                error: None,
                duration_ms: None,
                cost_usd: None,
                num_turns: None,
                output_tokens: None,
            },
            &ChatItemBody::User {
                text: CONTINUE_MESSAGE.into(),
                images: Vec::new(),
                queue_id: None,
            },
            &ChatItemBody::Assistant {
                text: "Carrying on".into(),
                streaming: false,
                subagent: None,
            },
            &ChatItemBody::Result {
                ok: true,
                interrupted: false,
                error: None,
                duration_ms: Some(12),
                cost_usd: None,
                num_turns: None,
                output_tokens: None,
            },
        ]
    );
    assert!(transcript.session.running);
}

#[tokio::test]
async fn a_chat_working_on_a_turn_is_continued_with_its_text_and_sub_agents_closed() {
    let h = Harness::new();
    let session = h.start(Some("hang on")).await;
    h.until(&session.id, |transcript| texts(transcript) == ["Thinking"])
        .await;
    h.agents.chat.flush();
    // A sub-agent was running too.
    h.edit_saved(&session.id, |saved| {
        saved["session"]["subagents"] = serde_json::json!([
            { "item_id": "i9", "name": "Explore", "description": null, "status": "running" }
        ]);
    });

    let again = h.restarted();
    let transcript = again.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(transcript.session.status, ChatStatus::Working);
    assert!(!anything_open(&transcript));
    assert_eq!(transcript.session.subagents[0].status, ToolStatus::Stopped);
    // It is working: another message has to wait, as in any turn.
    assert!(again
        .agents
        .chat
        .send(&session.id, "and another")
        .await
        .is_err());

    let transcript = again.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Thinking", "Carrying on"]);
    assert!(transcript.items.iter().any(|item| item.body
        == ChatItemBody::User {
            text: CONTINUE_MESSAGE.into(),
            images: Vec::new(),
            queue_id: None,
        }));
}

/// The rule holds only as long as the CLI's process: each one is told.
#[tokio::test]
async fn a_chat_is_told_to_ask_before_it_leaves_the_sandbox_also_after_a_restart() {
    let h = Harness::new();
    let session = h.start(Some("would you leave the sandbox")).await;
    let first = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&first), vec!["I would ask"]);
    h.agents.chat.flush();

    let again = h.restarted();
    let chat = &again.agents.chat;
    chat.send(&session.id, "would you leave the sandbox now")
        .await
        .unwrap();
    let second = again
        .until(&session.id, |transcript| texts(transcript).len() == 2)
        .await;
    assert_eq!(texts(&second), vec!["I would ask", "I would ask"]);
}

#[tokio::test]
async fn an_ended_chat_comes_back_ended_and_is_not_started_by_the_restart() {
    let h = Harness::new();
    let stopped = h.start(Some("hello")).await;
    h.until_status(&stopped.id, ChatStatus::Done).await;
    h.agents.chat.stop(&stopped.id).await.unwrap();
    let crashed = h.start(Some("crash now")).await;
    h.until(&crashed.id, |transcript| !transcript.session.running)
        .await;
    let before = [
        h.agents.chat.transcript(&stopped.id).unwrap(),
        h.agents.chat.transcript(&crashed.id).unwrap(),
    ];
    h.agents.chat.flush();

    let mut again = h.restarted();
    for before in before {
        let id = &before.session.id;
        let after = again.agents.chat.transcript(id).unwrap();
        assert!(!after.session.running);
        assert_eq!(after.session.status, before.session.status);
        assert_eq!(after.items, before.items);
        assert!(after.session.resumable);
        // Stopping it again is nothing, and returns.
        again.agents.chat.stop(id).await.unwrap();
    }
    assert_eq!(again.drain().len(), 0, "nothing happened to them");
}

#[tokio::test]
async fn a_chat_that_cannot_be_continued_comes_back_ended_and_says_why() {
    let h = Harness::new();
    let no_conversation = h.start(Some("hello")).await;
    let no_worktree = h.start_in("gone", Some("hello")).await;
    let idle = h.start_in("gone", Some("hello")).await;
    for id in [&no_conversation.id, &no_worktree.id, &idle.id] {
        h.until_status(id, ChatStatus::Done).await;
    }
    h.agents.chat.flush();
    // The agent never said which conversation this is.
    h.edit_saved(&no_conversation.id, |saved| {
        saved["provider_session"] = serde_json::Value::Null;
    });
    // Both were in a turn.
    for id in [&no_conversation.id, &no_worktree.id] {
        h.edit_saved(id, |saved| saved["session"]["status"] = "working".into());
    }
    std::fs::remove_dir(h.dir("gone")).unwrap();

    let again = h.restarted();
    for (id, why) in [
        (&no_conversation.id, "had not yet started a conversation"),
        (&no_worktree.id, "is not a directory on this machine"),
    ] {
        let transcript = again
            .until(id, |transcript| !transcript.session.running)
            .await;
        assert_eq!(transcript.session.status, ChatStatus::Failed);
        let message = last_error(&transcript);
        assert!(message.contains("could not be continued"), "{message}");
        assert!(message.contains(why), "{message}");
        assert_eq!(texts(&transcript), vec!["Hello"], "the transcript is kept");
        assert!(again.agents.chat.send(id, "hello?").await.is_err());
    }

    // One that was idle has nothing to explain until something is asked of
    // it: it has ended, and its transcript says no more than it did.
    let transcript = again.agents.chat.transcript(&idle.id).unwrap();
    let session = &transcript.session;
    assert!(!session.running && !session.asleep && !session.resumable);
    assert_eq!(session.status, ChatStatus::Done);
    assert!(matches!(
        transcript.items.last().unwrap().body,
        ChatItemBody::Result { ok: true, .. }
    ));
    let refused = again.agents.chat.send(&idle.id, "hello?").await;
    assert!(
        matches!(&refused, Err(Error::Invalid(why)) if why.contains("is not a directory")),
        "{refused:?}"
    );

    // That is how it stays: it is not tried again at the next start.
    again.agents.chat.flush();
    let third = again.restarted();
    let transcript = third.agents.chat.transcript(&no_worktree.id).unwrap();
    assert!(!transcript.session.running);
    assert!(last_error(&transcript).contains("could not be continued"));
}

#[tokio::test]
async fn a_chat_whose_provider_is_no_longer_installed_comes_back_ended() {
    let h = Harness::new();
    let session = h.start(Some("hang on")).await;
    h.until_status(&session.id, ChatStatus::Working).await;
    h.agents.chat.flush();

    let again = Harness::at(h.tmp.clone(), false);
    let transcript = again
        .until(&session.id, |transcript| !transcript.session.running)
        .await;
    assert!(
        last_error(&transcript).contains("is not installed on this machine"),
        "{transcript:#?}"
    );
    assert!(!anything_open(&transcript));
    assert_eq!(transcript.session.status, ChatStatus::Failed);
}

#[tokio::test]
async fn a_chat_nobody_spoke_in_starts_afresh() {
    let h = Harness::new();
    let session = h.start(None).await;
    h.agents.chat.flush();
    assert!(h.saved(&session.id)["provider_session"].is_null());

    let again = h.restarted();
    again
        .agents
        .chat
        .send(&session.id, "which one")
        .await
        .unwrap();
    let transcript = again.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["fresh"]);
}

#[tokio::test]
async fn a_removed_chat_is_forgotten_for_good() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    let kept = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.until_status(&kept.id, ChatStatus::Done).await;
    h.agents.chat.flush();
    assert!(h.saved_path(&session.id).is_file());

    h.agents.chat.remove(&session.id).await.unwrap();
    assert!(!h.saved_path(&session.id).exists());
    // Nor does a later write bring it back.
    h.agents.chat.flush();
    assert!(!h.saved_path(&session.id).exists());

    let again = h.restarted();
    assert_eq!(again.only_session().id, kept.id);

    // Removing a restored chat before its agent is up again also works.
    again.agents.chat.remove(&kept.id).await.unwrap();
    assert!(again.agents.chat.sessions().is_empty());
    assert!(!again.saved_path(&kept.id).exists());
    assert!(again.restarted().agents.chat.sessions().is_empty());
}

#[tokio::test]
async fn saved_state_that_cannot_be_read_is_skipped() {
    let h = Harness::new();
    let good = h.start(Some("hello")).await;
    let broken = h.start(Some("hello")).await;
    let renamed = h.start(Some("hello")).await;
    let from_the_future = h.start(Some("hello")).await;
    for id in [&good.id, &broken.id, &renamed.id, &from_the_future.id] {
        h.until_status(id, ChatStatus::Done).await;
    }
    h.agents.chat.flush();
    std::fs::write(h.saved_path(&broken.id), "{ \"version\": 1, \"sess").unwrap();
    std::fs::rename(h.saved_path(&renamed.id), h.saved_path("someone-else")).unwrap();
    h.edit_saved(&from_the_future.id, |saved| saved["version"] = 99.into());
    std::fs::write(h.saved_path("notes"), "not a chat at all").unwrap();

    let again = h.restarted();
    assert_eq!(again.only_session().id, good.id);
    // And the one that could be read works.
    again
        .agents
        .chat
        .send(&good.id, "hello again")
        .await
        .unwrap();
    let transcript = again
        .until(&good.id, |transcript| texts(transcript).len() == 2)
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "Hello"]);
}

#[tokio::test]
async fn shutting_down_does_not_record_the_agents_dying_as_chats_ending() {
    let h = Harness::new();
    let working = h.start(Some("hang on")).await;
    let idle = h.start(Some("hello")).await;
    h.until(&working.id, |transcript| texts(transcript) == ["Thinking"])
        .await;
    h.until_status(&idle.id, ChatStatus::Done).await;

    // No flush first: shutting down writes what is pending.
    h.agents.chat.shutdown();
    // The agents go, as they do when the daemon does.
    for id in [&working.id, &idle.id] {
        h.until(id, |transcript| !transcript.session.running).await;
    }
    h.agents.chat.flush();
    for id in [&working.id, &idle.id] {
        assert_eq!(h.saved(id)["session"]["running"], true, "{id}");
    }
    assert_eq!(h.saved(&working.id)["session"]["status"], "working");

    let again = h.restarted();
    let transcript = again.until_status(&working.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Thinking", "Carrying on"]);
    assert!(transcript.session.running);
    again.agents.chat.send(&idle.id, "which one").await.unwrap();
    let transcript = again
        .until(&idle.id, |transcript| texts(transcript).len() == 2)
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "resumed fake-session-1"]);
}

#[tokio::test]
async fn a_chat_the_user_stopped_while_it_was_coming_back_stays_ended() {
    let h = Harness::new();
    let session = h.start(Some("hang on")).await;
    h.until_status(&session.id, ChatStatus::Working).await;
    h.agents.chat.flush();

    let again = h.restarted();
    // Before its agent has been started again.
    again.agents.chat.stop(&session.id).await.unwrap();
    let transcript = again.agents.chat.transcript(&session.id).unwrap();
    assert!(!transcript.session.running);
    assert_eq!(transcript.session.status, ChatStatus::Idle);
    assert!(!transcript.items.iter().any(|item| item.body
        == ChatItemBody::User {
            text: CONTINUE_MESSAGE.into(),
            images: Vec::new(),
            queue_id: None,
        }));
    again.agents.chat.flush();
    assert_eq!(again.saved(&session.id)["session"]["running"], false);
}

#[tokio::test]
async fn a_chat_the_user_interrupted_while_it_was_coming_back_does_not_go_on() {
    let h = Harness::new();
    let session = h.start(Some("hang on")).await;
    h.until(&session.id, |transcript| texts(transcript) == ["Thinking"])
        .await;
    h.agents.chat.flush();

    let again = h.restarted();
    again.agents.chat.interrupt(&session.id).unwrap();
    let transcript = again.until_status(&session.id, ChatStatus::Idle).await;
    assert!(
        transcript.session.running,
        "the agent is there for the next message"
    );
    again
        .agents
        .chat
        .send(&session.id, "which one")
        .await
        .unwrap();
    let transcript = again.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript).last(), Some(&"resumed fake-session-1"));
    assert!(!transcript.items.iter().any(|item| item.body
        == ChatItemBody::User {
            text: CONTINUE_MESSAGE.into(),
            images: Vec::new(),
            queue_id: None,
        }));
}

#[tokio::test]
async fn a_chat_starts_in_auto_mode_unless_another_is_asked_for() {
    let h = Harness::new();
    let session = h.start(Some("mode")).await;
    assert_eq!(session.mode, Some(ChatMode::Auto));
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    // The fake names the mode it was started in.
    assert_eq!(texts(&transcript), vec!["mode auto"]);
    assert_eq!(transcript.session.mode, Some(ChatMode::Auto));

    let request = StartChat {
        provider: "claude".into(),
        worktree: h.worktree(),
        prompt: Some("mode".into()),
        title: None,
        mode: Some(ChatMode::Plan),
        model: None,
        make_worktree: false,
        ..StartChat::default()
    };
    let session = h.agents.chat.start(request).await.unwrap();
    assert_eq!(session.mode, Some(ChatMode::Plan));
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["mode plan"]);
}

#[tokio::test]
async fn the_mode_of_a_running_chat_can_be_changed_and_survives_a_restart() {
    let mut h = Harness::new();
    let session = h.start(None).await;
    h.drain();
    let changed = h.agents.chat.set_mode(&session.id, ChatMode::Ask).unwrap();
    assert_eq!(changed.mode, Some(ChatMode::Ask));
    let events = h.drain();
    assert!(
        events
            .iter()
            .any(|event| event.kind == "session" && event.payload["mode"] == "ask"),
        "{events:?}"
    );

    h.agents.chat.send(&session.id, "mode").await.unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["mode default"]);
    assert_eq!(transcript.session.mode, Some(ChatMode::Ask));
    h.agents.chat.flush();

    let again = h.restarted();
    again.agents.chat.send(&session.id, "mode").await.unwrap();
    let transcript = again
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 2
        })
        .await;
    assert_eq!(texts(&transcript), vec!["mode default", "mode default"]);
    assert_eq!(transcript.session.mode, Some(ChatMode::Ask));
}

#[tokio::test]
async fn the_mode_of_an_ended_chat_cannot_be_changed() {
    let h = Harness::new();
    let session = h.start(None).await;
    h.agents.chat.stop(&session.id).await.unwrap();
    let refused = h.agents.chat.set_mode(&session.id, ChatMode::Plan);
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    let unknown = h.agents.chat.set_mode("nope", ChatMode::Plan);
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");
}

// ---------------------------------------------------------------------------
// Models.

#[tokio::test]
async fn a_chat_is_started_with_the_model_asked_for_and_again_after_a_restart() {
    let h = Harness::new();
    let plain = h.start(None).await;
    assert_eq!(plain.requested_model, None);
    h.agents.chat.stop(&plain.id).await.unwrap();
    h.agents.chat.remove(&plain.id).await.unwrap();

    let session = h.start_with_model("  sonnet ").await;
    assert_eq!(session.requested_model.as_deref(), Some("sonnet"));
    // Not what the agent uses until the agent says so.
    assert_eq!(session.model, None);
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    // The fake reports the model after `--model` in its arguments.
    assert_eq!(transcript.session.model.as_deref(), Some("sonnet"));
    assert_eq!(
        transcript.session.requested_model.as_deref(),
        Some("sonnet")
    );
    h.agents.chat.flush();
    assert_eq!(h.saved(&session.id)["session"]["requested_model"], "sonnet");

    // Carried on with the same model. Had it been started without, the fake
    // would report its own.
    h.edit_saved(&session.id, |saved| {
        saved["session"]["model"] = "stale".into()
    });
    let again = h.restarted();
    assert_eq!(
        again.only_session().requested_model.as_deref(),
        Some("sonnet")
    );
    again
        .agents
        .chat
        .send(&session.id, "which one")
        .await
        .unwrap();
    let transcript = again
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 2
        })
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "resumed fake-session-1"]);
    assert_eq!(transcript.session.model.as_deref(), Some("sonnet"));
    assert_eq!(
        transcript.session.requested_model.as_deref(),
        Some("sonnet")
    );
}

#[tokio::test]
async fn the_model_of_a_running_chat_can_be_changed_and_survives_a_restart() {
    let mut h = Harness::new();
    let session = h.start(None).await;
    h.drain();
    let set = |model: Option<&str>| {
        h.agents
            .chat
            .set_model(&session.id, model.map(str::to_string))
    };

    let changed = set(Some(" opus ")).unwrap();
    assert_eq!(changed.requested_model.as_deref(), Some("opus"));
    // The agent answers with the model's full name.
    let transcript = h
        .until(&session.id, |transcript| transcript.session.model.is_some())
        .await;
    assert_eq!(transcript.session.model.as_deref(), Some("full-opus"));
    assert_eq!(transcript.session.requested_model.as_deref(), Some("opus"));
    assert!(transcript.session.running);
    assert_eq!(transcript.session.status, ChatStatus::Idle);
    assert!(
        transcript.items.is_empty(),
        "changing the model says nothing"
    );

    // A model the agent does not know: what was asked for goes back to what
    // it was, and the chat goes on.
    let refused = set(Some("no-such-model")).unwrap();
    assert_eq!(refused.requested_model.as_deref(), Some("no-such-model"));
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.requested_model.as_deref() == Some("opus")
        })
        .await;
    assert_eq!(transcript.session.model.as_deref(), Some("full-opus"));
    assert!(transcript.session.running);

    // No model: back to the agent's own default.
    let cleared = set(None).unwrap();
    assert_eq!(cleared.requested_model, None);
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.model.as_deref() == Some("claude-test-1")
        })
        .await;
    assert_eq!(transcript.session.requested_model, None);
    assert_eq!(set(Some("  ")).unwrap().requested_model, None);

    let changed = set(Some("haiku")).unwrap();
    assert_eq!(changed.requested_model.as_deref(), Some("haiku"));
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(transcript.session.model.as_deref(), Some("full-haiku"));

    // Every change was announced as a `session` event.
    let events = h.drain();
    for model in ["opus", "no-such-model", "haiku"] {
        assert!(
            events
                .iter()
                .any(|event| event.kind == "session" && event.payload["requested_model"] == model),
            "{model}: {events:?}"
        );
    }
    assert!(events.iter().any(|event| event.kind == "session"
        && event.payload["requested_model"].is_null()
        && event.payload["model"] == "claude-test-1"));

    h.agents.chat.flush();
    let again = h.restarted();
    again.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = again
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 2
        })
        .await;
    // Started again with `--model haiku`, which the fake reports as it is.
    assert_eq!(transcript.session.model.as_deref(), Some("haiku"));
    assert_eq!(transcript.session.requested_model.as_deref(), Some("haiku"));
}

#[tokio::test]
async fn the_model_changes_in_the_middle_of_a_turn_which_goes_on() {
    let h = Harness::new();
    let session = h.start(Some("hang on")).await;
    h.until(&session.id, |transcript| {
        texts(transcript) == vec!["Thinking"]
    })
    .await;

    // Not held back until the turn ends: each CLI takes it at once.
    let changed = h
        .agents
        .chat
        .set_model(&session.id, Some("opus".into()))
        .unwrap();
    assert_eq!(changed.requested_model.as_deref(), Some("opus"));
    assert_eq!(changed.status, ChatStatus::Working);
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.model.as_deref() == Some("full-opus")
        })
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Working);
    assert_eq!(texts(&transcript), vec!["Thinking"]);

    // One it does not know goes back to the last one, and the turn goes on.
    h.agents
        .chat
        .set_model(&session.id, Some("no-such-model".into()))
        .unwrap();
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.requested_model.as_deref() == Some("opus")
        })
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Working);

    h.agents.chat.interrupt(&session.id).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(transcript.session.model.as_deref(), Some("full-opus"));
}

#[tokio::test]
async fn a_change_of_model_is_refused_for_a_bad_model_or_an_ended_chat() {
    let h = Harness::new();
    let session = h.start(None).await;
    let set = |id: &str, model: &str| h.agents.chat.set_model(id, Some(model.to_string()));
    for bad in ["--yolo", "a\0b", &"x".repeat(201)] {
        let refused = set(&session.id, bad);
        assert!(
            matches!(refused, Err(Error::Invalid(_))),
            "{bad:?}: {refused:?}"
        );
    }
    assert_eq!(h.only_session().requested_model, None);
    let unknown = set("nope", "opus");
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");

    h.agents.chat.stop(&session.id).await.unwrap();
    let refused = set(&session.id, "opus");
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    let refused = h.agents.chat.set_model(&session.id, None);
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    assert_eq!(h.only_session().requested_model, None);

    // A model that cannot go on a command line starts no chat either.
    let request = StartChat {
        provider: "claude".into(),
        worktree: h.worktree(),
        prompt: None,
        title: None,
        mode: None,
        model: Some("--dangerously-skip-permissions".into()),
        make_worktree: false,
        ..StartChat::default()
    };
    let refused = h.agents.chat.start(request).await;
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    assert_eq!(h.agents.chat.sessions().len(), 1);
}

#[tokio::test]
async fn a_chat_saved_before_there_were_models_comes_back_without_one() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.flush();
    h.edit_saved(&session.id, |saved| {
        let removed = saved["session"]
            .as_object_mut()
            .unwrap()
            .remove("requested_model");
        assert_eq!(removed, Some(serde_json::Value::Null));
    });

    let again = h.restarted();
    let restored = again.only_session();
    assert_eq!(restored.requested_model, None);
    assert!(restored.asleep);
    again
        .agents
        .chat
        .send(&session.id, "which one")
        .await
        .unwrap();
    let transcript = again
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 2
        })
        .await;
    assert_eq!(transcript.session.model.as_deref(), Some("claude-test-1"));
}

fn said(transcript: &ChatTranscript) -> Vec<&str> {
    transcript
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ChatItemBody::User { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

#[tokio::test]
async fn a_chat_of_a_workspace_without_a_worktree_is_asked_to_make_one() {
    let h = Harness::new();
    let request = StartChat {
        provider: "claude".into(),
        worktree: h.worktree(),
        prompt: Some("hello".into()),
        title: None,
        mode: None,
        make_worktree: true,
        model: None,
        ..StartChat::default()
    };
    let session = h.agents.chat.start(request).await.unwrap();
    assert_eq!(session.title, "hello");
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    // The agent read the request with the first message; the transcript keeps
    // the user's own words only.
    assert_eq!(texts(&transcript), vec!["Asked to make a worktree"]);
    assert_eq!(said(&transcript), vec!["hello"]);

    // Once: the next message goes as it is.
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = h
        .until(&session.id, |transcript| texts(transcript).len() == 2)
        .await;
    assert_eq!(
        texts(&transcript),
        vec!["Asked to make a worktree", "Hello"]
    );
}

#[tokio::test]
async fn the_request_to_make_a_worktree_waits_for_the_first_message() {
    let h = Harness::new();
    let request = StartChat {
        provider: "claude".into(),
        worktree: h.worktree(),
        prompt: None,
        title: None,
        mode: None,
        make_worktree: true,
        model: None,
        ..StartChat::default()
    };
    let session = h.agents.chat.start(request).await.unwrap();
    assert_eq!(session.status, ChatStatus::Idle);
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Asked to make a worktree"]);
    assert_eq!(said(&transcript), vec!["hello"]);
}

#[tokio::test]
async fn a_chat_is_given_a_worktree_and_told_to_work_there() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    let made = h.root().join("wt-named");
    std::fs::create_dir_all(&made).unwrap();
    let made = made.to_str().unwrap().to_string();

    let adopted = h.agents.adopt_worktree(&session.id, &made).await.unwrap();
    assert_eq!(adopted.spawned, vec![made.clone()]);
    // Again changes nothing, and neither does the worktree it started in.
    let again = h.agents.adopt_worktree(&session.id, &made).await.unwrap();
    assert_eq!(again.spawned, vec![made.clone()]);
    let own = h.agents.adopt_worktree(&session.id, &h.worktree()).await;
    assert_eq!(own.unwrap().spawned, vec![made.clone()]);

    h.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = h
        .until(&session.id, |transcript| texts(transcript).len() == 2)
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "Told where to work"]);
    assert_eq!(said(&transcript), vec!["hello", "hello"]);

    let unknown = h.agents.adopt_worktree("nope", &made).await;
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");
    let missing = h
        .agents
        .adopt_worktree(&session.id, "/no/such/worktree")
        .await;
    assert!(matches!(missing, Err(Error::Invalid(_))), "{missing:?}");
    let relative = h.agents.adopt_worktree(&session.id, "wt-named").await;
    assert!(matches!(relative, Err(Error::Invalid(_))), "{relative:?}");
}

// ---------------------------------------------------------------------------
// A chat that has ended is started again by the next message sent to it.
// ---------------------------------------------------------------------------

impl Harness {
    /// A chat in which "hello" was answered, then stopped.
    async fn stopped_chat(&self) -> ChatSession {
        let session = self.start(Some("hello")).await;
        self.until_status(&session.id, ChatStatus::Done).await;
        self.agents.chat.stop(&session.id).await.unwrap();
        let transcript = self.agents.chat.transcript(&session.id).unwrap();
        assert!(!transcript.session.running);
        transcript.session
    }
}

#[tokio::test]
async fn a_message_to_an_ended_chat_starts_its_agent_again_on_the_same_conversation() {
    let mut h = Harness::new();
    let stopped = h.stopped_chat().await;
    assert!(stopped.resumable, "{stopped:#?}");
    h.drain();

    let said = h.agents.chat.send(&stopped.id, "which one").await.unwrap();
    assert_eq!(said.id, "i4", "the transcript goes on");
    let transcript = h
        .until(&stopped.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 2
        })
        .await;
    assert_eq!(
        texts(&transcript),
        vec!["Hello", "resumed fake-session-1"],
        "the same conversation, in a new process"
    );
    assert_eq!(transcript.session.id, stopped.id);
    assert!(transcript.session.running);
    assert!(!transcript.session.resumable, "it is alive, not ended");
    assert_eq!(transcript.session.started_at_ms, stopped.started_at_ms);

    // One `session` event says it is alive and working; the message follows.
    let events = h.drain();
    let first = &events[0];
    assert_eq!(first.kind, "session");
    assert_eq!(
        (
            &first.payload["running"],
            &first.payload["status"],
            &first.payload["resumable"]
        ),
        (
            &serde_json::json!(true),
            &serde_json::json!("working"),
            &serde_json::json!(false)
        )
    );
    assert_eq!(events[1].kind, "item");
    assert_eq!(events[1].payload["item"]["text"], "which one");
    let seqs: Vec<u64> = events
        .iter()
        .map(|event| event.payload["seq"].as_u64().unwrap())
        .collect();
    assert!(
        seqs.windows(2).all(|pair| pair[1] == pair[0] + 1),
        "{seqs:?}"
    );
    assert!(seqs[0] > stopped.seq);

    // It can be stopped and started again, as often as wanted.
    h.agents.chat.stop(&stopped.id).await.unwrap();
    assert!(h.only_session().resumable);
    h.agents.chat.send(&stopped.id, "hello").await.unwrap();
    let transcript = h
        .until(&stopped.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 3
        })
        .await;
    assert!(transcript.session.running);
}

#[tokio::test]
async fn a_chat_that_crashed_or_left_by_itself_can_be_started_again_too() {
    let h = Harness::new();
    let crashed = h.start(Some("crash now")).await;
    let transcript = h
        .until(&crashed.id, |transcript| !transcript.session.running)
        .await;
    assert!(transcript.session.resumable);
    h.agents.chat.send(&crashed.id, "which one").await.unwrap();
    let transcript = h.until_status(&crashed.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript).last(), Some(&"resumed fake-session-1"));
    assert!(!anything_open(&transcript));
}

#[tokio::test]
async fn a_revived_chat_keeps_its_mode_and_its_model() {
    let h = Harness::new();
    let request = StartChat {
        provider: "claude".into(),
        worktree: h.worktree(),
        prompt: Some("hello".into()),
        title: None,
        mode: Some(ChatMode::Plan),
        model: Some("opus".into()),
        make_worktree: false,
        ..StartChat::default()
    };
    let session = h.agents.chat.start(request).await.unwrap();
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.stop(&session.id).await.unwrap();

    h.agents.chat.send(&session.id, "mode").await.unwrap();
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 2
        })
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "mode plan"]);
    assert_eq!(transcript.session.mode, Some(ChatMode::Plan));
    assert_eq!(transcript.session.requested_model.as_deref(), Some("opus"));
    assert_eq!(
        transcript.session.model.as_deref(),
        Some("opus"),
        "started with --model again"
    );
}

#[tokio::test]
async fn a_mode_or_model_chosen_while_a_chat_is_ended_is_used_when_it_starts_again() {
    let mut h = Harness::new();
    let stopped = h.stopped_chat().await;
    h.drain();

    let changed = h
        .agents
        .chat
        .set_mode(&stopped.id, ChatMode::AcceptEdits)
        .unwrap();
    assert_eq!(changed.mode, Some(ChatMode::AcceptEdits));
    let changed = h
        .agents
        .chat
        .set_model(&stopped.id, Some("sonnet".into()))
        .unwrap();
    assert_eq!(changed.requested_model.as_deref(), Some("sonnet"));
    assert!(!changed.running, "nothing is started for it");
    assert!(changed.resumable);
    let events = h.drain();
    assert_eq!(events.len(), 2, "{events:?}");
    assert!(events.iter().all(|event| event.kind == "session"));
    assert_eq!(events[1].payload["mode"], "accept_edits");
    assert_eq!(events[1].payload["requested_model"], "sonnet");
    // The usual checks still apply.
    let bad = h.agents.chat.set_model(&stopped.id, Some("-m".into()));
    assert!(matches!(bad, Err(Error::Invalid(_))), "{bad:?}");

    // It survives a restart, ended as it is.
    h.agents.chat.flush();
    let again = h.restarted();
    again.agents.chat.send(&stopped.id, "mode").await.unwrap();
    let transcript = again
        .until(&stopped.id, |transcript| {
            transcript.session.status == ChatStatus::Done && texts(transcript).len() == 2
        })
        .await;
    assert_eq!(texts(&transcript), vec!["Hello", "mode acceptEdits"]);
    assert_eq!(transcript.session.mode, Some(ChatMode::AcceptEdits));
    assert_eq!(transcript.session.model.as_deref(), Some("sonnet"));
}

#[tokio::test]
async fn a_cli_that_refuses_to_resume_ends_the_chat_for_good() {
    let h = Harness::new();
    let stopped = h.stopped_chat().await;
    std::fs::write(h.tmp.path().join(".refuse-resume"), "").unwrap();

    h.agents
        .chat
        .send(&stopped.id, "hello again")
        .await
        .unwrap();
    let transcript = h
        .until(&stopped.id, |transcript| !transcript.session.running)
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Failed);
    let message = last_error(&transcript);
    assert!(message.contains("stopped unexpectedly"), "{message}");
    assert!(message.contains("No conversation found"), "{message}");
    assert_eq!(texts(&transcript), vec!["Hello"], "the transcript is kept");
    assert!(
        !transcript.session.resumable,
        "it is not tried again: the next message starts a new chat"
    );

    // Not even once the CLI would take it, nor after a restart.
    std::fs::remove_file(h.tmp.path().join(".refuse-resume")).unwrap();
    let refused = h.agents.chat.send(&stopped.id, "and again").await;
    assert!(
        matches!(&refused, Err(Error::Invalid(message)) if message.contains("has ended")),
        "{refused:?}"
    );
    let refused = h.agents.chat.set_mode(&stopped.id, ChatMode::Plan);
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    h.agents.chat.flush();
    let again = h.restarted();
    assert!(!again.only_session().resumable);
    assert!(again.agents.chat.send(&stopped.id, "hello").await.is_err());
    assert_eq!(
        again.agents.chat.transcript(&stopped.id).unwrap().items,
        transcript.items,
        "a refused message leaves no trace"
    );
}

#[tokio::test]
async fn a_chat_whose_worktree_is_gone_is_not_resumable_and_says_why() {
    let mut h = Harness::new();
    let session = h.start_in("gone", Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.stop(&session.id).await.unwrap();
    assert!(h.only_session().resumable);
    std::fs::remove_dir(h.dir("gone")).unwrap();
    h.drain();

    let refused = h.agents.chat.send(&session.id, "hello").await.unwrap_err();
    let message = refused.to_string();
    assert!(message.contains("has ended"), "{message}");
    assert!(message.contains("is not a directory"), "{message}");
    assert!(!h.only_session().resumable);
    let events = h.drain();
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0].payload["resumable"], false);

    // Reading the chat looks again: the worktree is back.
    h.dir("gone");
    assert!(
        h.agents
            .chat
            .transcript(&session.id)
            .unwrap()
            .session
            .resumable
    );

    // Without the CLI there is nothing to start it with.
    h.agents.chat.flush();
    let without = Harness::at(h.tmp.clone(), false);
    assert!(!without.only_session().resumable);
}

#[tokio::test]
async fn a_chat_in_which_nothing_was_said_cannot_be_started_again() {
    let h = Harness::new();
    let session = h.start(None).await;
    h.agents.chat.stop(&session.id).await.unwrap();
    assert!(!h.only_session().resumable);
    let refused = h.agents.chat.send(&session.id, "hello").await;
    assert!(
        matches!(&refused, Err(Error::Invalid(message)) if message == "this chat has ended; start a new one"),
        "{refused:?}"
    );
}

#[tokio::test]
async fn a_stop_right_after_a_revive_is_honoured_and_the_chat_stays_resumable() {
    let h = Harness::new();
    let stopped = h.stopped_chat().await;
    // The agent has not answered, perhaps not even started, when the stop comes.
    h.agents.chat.send(&stopped.id, "hang on").await.unwrap();
    h.agents.chat.stop(&stopped.id).await.unwrap();
    let transcript = h.agents.chat.transcript(&stopped.id).unwrap();
    assert!(!transcript.session.running);
    assert_eq!(transcript.session.status, ChatStatus::Idle);
    assert!(!anything_open(&transcript));
    assert!(
        !transcript
            .items
            .iter()
            .any(|item| matches!(item.body, ChatItemBody::Error { .. })),
        "a stop is not a failure: {transcript:#?}"
    );
    assert!(
        transcript.session.resumable,
        "stopping it is not the CLI refusing to resume"
    );

    // And a message sent while it is still going is sent once it has gone.
    h.agents.chat.send(&stopped.id, "hang on").await.unwrap();
    let (stop, said) = tokio::join!(
        h.agents.chat.stop(&stopped.id),
        h.agents.chat.send(&stopped.id, "which one")
    );
    stop.unwrap();
    said.unwrap();
    let transcript = h.until_status(&stopped.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript).last(), Some(&"resumed fake-session-1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn two_messages_racing_to_revive_a_chat_start_one_agent() {
    let h = Arc::new(Harness::new());
    let stopped = h.stopped_chat().await;
    let barrier = Arc::new(tokio::sync::Barrier::new(2));
    let send = |text: &'static str| {
        let (h, id, barrier) = (h.clone(), stopped.id.clone(), barrier.clone());
        tokio::spawn(async move {
            barrier.wait().await;
            h.agents.chat.send(&id, text).await
        })
    };
    let (first, second) = (send("hang one"), send("hang two"));
    let results = [first.await.unwrap(), second.await.unwrap()];
    let sent = results.iter().filter(|result| result.is_ok()).count();
    assert_eq!(sent, 1, "{results:?}");
    let refused = results.iter().find_map(|result| result.as_ref().err());
    assert!(
        refused.unwrap().to_string().contains("still working"),
        "{refused:?}"
    );
    let transcript = h.agents.chat.transcript(&stopped.id).unwrap();
    let said = transcript
        .items
        .iter()
        .filter(
            |item| matches!(&item.body, ChatItemBody::User { text, .. } if text.starts_with("hang")),
        )
        .count();
    assert_eq!(said, 1);
    assert!(transcript.session.running);
    h.agents.chat.stop(&stopped.id).await.unwrap();
}

#[tokio::test]
async fn an_agent_that_leaves_by_itself_between_turns_says_so() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    // It answers, then exits with code 0 without anyone having stopped it.
    h.agents.chat.send(&session.id, "bye").await.unwrap();
    let transcript = h
        .until(&session.id, |transcript| !transcript.session.running)
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Done);
    assert_eq!(
        bodies(&transcript).last(),
        Some(&&ChatItemBody::Notice {
            text: "Claude Code ended the session.".into(),
            level: NoticeLevel::Info
        })
    );
    assert!(transcript.session.resumable);

    // A chat that was stopped says nothing: the user knows.
    let stopped = h.stopped_chat().await;
    let transcript = h.agents.chat.transcript(&stopped.id).unwrap();
    assert!(matches!(
        bodies(&transcript).last(),
        Some(ChatItemBody::Result { .. })
    ));
}

#[tokio::test]
async fn a_chat_can_be_renamed_alive_or_ended() {
    let mut h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.until_effort(&session.id, "medium").await;
    h.drain();
    let renamed = h
        .agents
        .chat
        .rename(&session.id, "  Fix the\nlogin  ")
        .unwrap();
    assert_eq!(renamed.title, "Fix the login");
    let events = h.drain();
    assert_eq!(events.len(), 1, "{events:?}");
    assert_eq!(events[0].kind, "session");
    assert_eq!(events[0].payload["title"], "Fix the login");

    for bad in ["", "   ", &"x".repeat(121)] {
        let refused = h.agents.chat.rename(&session.id, bad);
        assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    }
    let unknown = h.agents.chat.rename("nope", "A title");
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");
    assert_eq!(h.only_session().title, "Fix the login");

    h.agents.chat.stop(&session.id).await.unwrap();
    h.agents.chat.rename(&session.id, "Login, fixed").unwrap();
    h.agents.chat.flush();
    let again = h.restarted();
    assert_eq!(again.only_session().title, "Login, fixed");
}

#[tokio::test]
async fn a_restart_writes_again_only_the_chats_it_changed() {
    let h = Harness::new();
    let ended = h.stopped_chat().await;
    let mid_turn = h.start(Some("hang on")).await;
    h.until(&mid_turn.id, |transcript| texts(transcript) == ["Thinking"])
        .await;
    h.agents.chat.flush();
    let files =
        |h: &Harness| [&ended.id, &mid_turn.id].map(|id| std::fs::read(h.saved_path(id)).unwrap());
    let before = files(&h);

    let again = h.restarted();
    again.agents.chat.transcript(&ended.id).unwrap();
    again.agents.chat.flush();
    let after = files(&again);
    assert!(
        before[0] == after[0],
        "an ended chat is as it was saved: its file is left alone"
    );
    assert!(
        before[1] != after[1],
        "a chat cut short in a turn was closed and picked up: that is written"
    );
    again.agents.chat.stop(&mid_turn.id).await.unwrap();
}

// ---------------------------------------------------------------------------
// Turns the agent starts by itself, and what the user cut short.
// ---------------------------------------------------------------------------

fn results(transcript: &ChatTranscript) -> usize {
    transcript
        .items
        .iter()
        .filter(|item| matches!(item.body, ChatItemBody::Result { .. }))
        .count()
}

/// The status of the sub-agent and of its one call.
fn background_work(transcript: &ChatTranscript) -> (ToolStatus, ToolStatus) {
    let subagent = transcript.items.iter().find_map(|item| match &item.body {
        ChatItemBody::Subagent { status, .. } => Some((item.id.clone(), *status)),
        _ => None,
    });
    let (id, subagent) = subagent.expect("a sub-agent");
    let call = transcript.items.iter().find_map(|item| match &item.body {
        ChatItemBody::Tool {
            status,
            subagent: Some(of),
            ..
        } if *of == id => Some(*status),
        _ => None,
    });
    (subagent, call.expect("the sub-agent's call"))
}

impl Harness {
    /// A chat whose turn ended while its sub-agent still runs in the
    /// background.
    pub(super) async fn with_background_agent(&self) -> ChatSession {
        let session = self.start(Some("background")).await;
        self.until_status(&session.id, ChatStatus::Done)
            .await
            .session
    }

    /// Any line lets the fake go on; this one changes nothing that matters.
    pub(super) fn nudge(&self, id: &str) {
        self.agents.chat.set_mode(id, ChatMode::Auto).unwrap();
    }
}

#[tokio::test]
async fn a_chat_says_that_its_agent_waits_for_a_pull_requests_checks() {
    let h = Harness::new();
    let session = h.start(Some("greenlight")).await;
    // The turn is over, and the command that waits goes on behind it.
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(
        transcript.session.pull_step,
        Some(PullStep {
            kind: PullStepKind::Checks,
            number: Some(12),
            checks: None,
        })
    );
    // The command ended: nothing is waited for any more.
    h.nudge(&session.id);
    let transcript = h
        .until(&session.id, |transcript| results(transcript) == 2)
        .await;
    assert_eq!(transcript.session.pull_step, None);
}

#[tokio::test]
async fn a_turn_the_agent_starts_by_itself_shows_as_working_and_ends_like_any_other() {
    let h = Harness::new();
    let session = h.with_background_agent().await;
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(texts(&transcript), vec!["Started"]);
    assert_eq!(results(&transcript), 1);
    // The turn is over; what the sub-agent is doing in the background is not.
    assert_eq!(
        background_work(&transcript),
        (ToolStatus::Running, ToolStatus::Running)
    );
    assert_eq!(transcript.session.subagents[0].status, ToolStatus::Running);

    // The sub-agent ends, which wakes the agent: nobody sent a message.
    h.nudge(&session.id);
    let transcript = h
        .until(&session.id, |transcript| texts(transcript).len() == 2)
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Working);
    assert_eq!(
        background_work(&transcript),
        (ToolStatus::Done, ToolStatus::Done)
    );
    let busy = h.agents.chat.send(&session.id, "hello").await;
    assert!(
        matches!(&busy, Err(Error::Invalid(message)) if message.contains("still working")),
        "{busy:?}"
    );

    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Started", "The agent finished"]);
    assert_eq!(results(&transcript), 2);
    assert_eq!(transcript.session.cost_usd, Some(0.75));
    assert!(!anything_open(&transcript));
}

#[tokio::test]
async fn a_turn_the_agent_started_by_itself_does_not_end_the_users_turn() {
    let h = Harness::new();
    let session = h.with_background_agent().await;
    // The message arrives just as the sub-agent ends: the agent first runs
    // the turn that woke it, then the user's.
    h.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = h
        .until(&session.id, |transcript| results(transcript) == 2)
        .await;
    assert_eq!(texts(&transcript), vec!["Started", "The agent finished"]);
    assert_eq!(
        transcript.session.status,
        ChatStatus::Working,
        "the message has not been answered yet"
    );
    let busy = h.agents.chat.send(&session.id, "hello").await;
    assert!(matches!(busy, Err(Error::Invalid(_))), "{busy:?}");

    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(
        texts(&transcript),
        vec!["Started", "The agent finished", "Hello"]
    );
    assert_eq!(results(&transcript), 3);
}

#[tokio::test]
async fn a_turn_the_agent_started_by_itself_can_be_interrupted() {
    let h = Harness::new();
    let session = h.with_background_agent().await;
    h.nudge(&session.id);
    h.until(&session.id, |transcript| {
        transcript.session.status == ChatStatus::Working && texts(transcript).len() == 2
    })
    .await;

    h.agents.chat.interrupt(&session.id).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(
        bodies(&transcript).last(),
        Some(&&ChatItemBody::Result {
            ok: false,
            interrupted: true,
            error: None,
            duration_ms: Some(7),
            cost_usd: None,
            num_turns: None,
            output_tokens: None,
        })
    );
    assert!(transcript.session.running);
    assert!(!anything_open(&transcript));
}

#[tokio::test]
async fn a_call_the_user_cut_short_is_stopped_not_failed() {
    let h = Harness::new();
    let call = |transcript: &ChatTranscript| {
        transcript.items.iter().find_map(|item| match &item.body {
            ChatItemBody::Tool { status, .. } => Some(*status),
            _ => None,
        })
    };
    // Interrupted: the CLI ends the call with an error of its own.
    let session = h.start(Some("busy")).await;
    h.until(&session.id, |transcript| {
        call(transcript) == Some(ToolStatus::Running)
    })
    .await;
    h.agents.chat.interrupt(&session.id).unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(call(&transcript), Some(ToolStatus::Stopped));

    // Stopped: the agent is gone before it says anything about the call.
    let session = h.start(Some("crash now")).await;
    let crashed = h
        .until(&session.id, |transcript| !transcript.session.running)
        .await;
    assert_eq!(
        call(&crashed),
        Some(ToolStatus::Failed),
        "a crash is a failure"
    );
    let session = h.start(Some("busy")).await;
    h.until(&session.id, |transcript| {
        call(transcript) == Some(ToolStatus::Running)
    })
    .await;
    h.agents.chat.stop(&session.id).await.unwrap();
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(call(&transcript), Some(ToolStatus::Stopped));
    assert!(!anything_open(&transcript));
}

// ---------------------------------------------------------------------------
// Which chat a worktree belongs to, and which workspace a chat belongs to.
// ---------------------------------------------------------------------------

impl Harness {
    /// Like `worktree_created`, for a worktree `name` on `branch`.
    fn other_worktree_created(&self, name: &str, branch: &str) {
        self.bus.publish(
            "worktrees",
            "created",
            serde_json::json!({
                "repo": self.dir("a"),
                "repo_id": "r1",
                "path": self.root().join(name),
                "branch": branch,
                "origin": "external",
                "worktrees": [self.dir("a"), self.dir("b"), self.root().join(name)],
            }),
        );
    }

    fn session_of(&self, id: &str) -> ChatSession {
        self.agents.chat.transcript(id).unwrap().session
    }

    fn spawned_of(&self, id: &str) -> Vec<String> {
        self.session_of(id).spawned
    }

    /// Says that the worktree at `path` of the repository `a` was removed.
    fn removed(&self, path: &str) {
        self.bus.publish(
            "worktrees",
            "removed",
            serde_json::json!({ "repo": self.dir("a"), "repo_id": "r1", "path": path }),
        );
    }

    async fn start_for_a_draft(&self, name: &str, prompt: Option<&str>) -> ChatSession {
        let request = StartChat {
            provider: "claude".into(),
            worktree: self.dir(name),
            prompt: prompt.map(str::to_string),
            title: None,
            mode: None,
            model: None,
            make_worktree: true,
            ..StartChat::default()
        };
        self.agents.chat.start(request).await.unwrap()
    }
}

/// A worktree removed while the daemon was not running is never announced as
/// removed, so a restored chat drops what is no longer there.
#[tokio::test]
async fn a_restored_chat_does_not_keep_a_worktree_that_went_while_the_daemon_was_down() {
    let h = Harness::new();
    let maker = h.start_in("b", Some("add a worktree")).await;
    h.until_status(&maker.id, ChatStatus::Done).await;
    std::fs::create_dir_all(h.new_worktree()).unwrap();
    h.worktree_created();
    h.until(&maker.id, |t| !t.session.spawned.is_empty()).await;
    h.agents.chat.stop(&maker.id).await.unwrap();
    h.agents.chat.shutdown();

    std::fs::remove_dir(h.new_worktree()).unwrap();
    let again = h.restarted();
    assert!(again.agents.spawned().is_empty());
    assert_eq!(again.spawned_of(&maker.id), Vec::<String>::new());
}

/// And so it does not stand in the way of whoever makes one there next.
#[tokio::test]
async fn a_worktree_remade_after_a_restart_goes_to_the_chat_that_remade_it() {
    let h = Harness::new();
    let old = h.start_in("b", Some("add a worktree")).await;
    h.until_status(&old.id, ChatStatus::Done).await;
    h.worktree_created();
    h.until(&old.id, |t| !t.session.spawned.is_empty()).await;
    h.agents.chat.stop(&old.id).await.unwrap();
    h.agents.chat.shutdown();

    // `wt-new` never existed on disk here: it is gone when the daemon starts.
    let again = h.restarted();
    let new = again.start_in("a", Some("add a worktree")).await;
    again.until_status(&new.id, ChatStatus::Done).await;
    again.worktree_created();
    again.settle().await;

    assert_eq!(again.spawned_of(&new.id), [again.new_worktree()]);
    assert_eq!(again.spawned_of(&old.id), Vec::<String>::new());
}

/// A chat that is merely open is no rival of the agent whose terminal is
/// active: chats stay alive for as long as they are listed.
#[tokio::test]
async fn an_idle_chat_in_the_repository_does_not_stop_a_terminal_agent_being_credited() {
    let h = Harness::new();
    let idle = h.start_in("b", None).await;
    let terminal = crate::agents::StartSession {
        provider: "codex".into(),
        worktree: h.dir("a"),
        prompt: None,
        title: None,
        model: None,
        effort: None,
    };
    let session = h.agents.start(terminal).await.unwrap();
    h.spawner.active_now(&session.terminal_id);

    h.worktree_created();
    h.settle().await;

    assert!(h.spawned_of(&idle.id).is_empty());
    assert_eq!(h.agents.sessions().await[0].spawned, [h.new_worktree()]);
}

/// A chat in the middle of a turn is one: nobody is guessed then.
#[tokio::test]
async fn a_chat_in_a_turn_in_the_repository_leaves_a_terminal_agents_worktree_to_nobody() {
    let h = Harness::new();
    let busy = h.start_in("b", Some("hang")).await;
    h.until_status(&busy.id, ChatStatus::Working).await;
    let terminal = crate::agents::StartSession {
        provider: "codex".into(),
        worktree: h.dir("a"),
        prompt: None,
        title: None,
        model: None,
        effort: None,
    };
    let session = h.agents.start(terminal).await.unwrap();
    h.spawner.active_now(&session.terminal_id);

    h.worktree_created();
    h.settle().await;

    assert!(h.spawned_of(&busy.id).is_empty());
    assert!(h.agents.sessions().await[0].spawned.is_empty());
}

/// Only a call that creates worktrees can name one: a search for the word
/// does not take the worktree from the chat whose harness made it.
#[tokio::test]
async fn a_chat_that_only_searched_for_the_name_did_not_make_the_worktree() {
    let h = Harness::new();
    let searcher = h.start_in("b", Some("lookfor it")).await;
    h.until_status(&searcher.id, ChatStatus::Done).await;
    let maker = h.start_in("a", Some("start a swarm")).await;
    h.until_status(&maker.id, ChatStatus::Done).await;

    h.worktree_created();
    h.settle().await;

    assert_eq!(h.spawned_of(&searcher.id), Vec::<String>::new());
    assert_eq!(h.spawned_of(&maker.id), [h.new_worktree()]);
}

/// One call is credited with one worktree: the next one in the repository,
/// made by somebody else a few seconds later, is not the chat's too.
#[tokio::test]
async fn one_worktree_call_is_credited_with_one_worktree() {
    let h = Harness::new();
    let chat = h.start_in("b", Some("add a worktree")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.worktree_created();
    h.until(&chat.id, |t| !t.session.spawned.is_empty()).await;

    h.other_worktree_created("by-hand", "by-hand");
    h.settle().await;

    assert_eq!(h.spawned_of(&chat.id), [h.new_worktree()]);
}

/// Two chats whose harness each makes a worktree, one after the other within
/// a minute: each gets its own, because the first call is used up.
#[tokio::test]
async fn two_chats_that_each_made_a_worktree_in_the_same_minute_each_get_one() {
    let h = Harness::new();
    let one = h.start_in("a", Some("start a swarm")).await;
    h.until_status(&one.id, ChatStatus::Done).await;
    h.other_worktree_created("agent-1", "worktree-agent-1");
    h.settle().await;
    let two = h.start_in("b", Some("start a swarm")).await;
    h.until_status(&two.id, ChatStatus::Done).await;
    h.other_worktree_created("agent-2", "worktree-agent-2");
    h.settle().await;

    let path = |name: &str| h.root().join(name).to_str().unwrap().to_string();
    assert_eq!(h.spawned_of(&one.id), [path("agent-1")]);
    assert_eq!(h.spawned_of(&two.id), [path("agent-2")]);
}

/// `EnterWorktree` is given the worktree's name: that names it, whoever else
/// is making worktrees at the time.
#[tokio::test]
async fn enter_worktree_names_the_worktree_it_makes() {
    let h = Harness::new();
    let maker = h.start_in("a", Some("enterwt")).await;
    h.until_status(&maker.id, ChatStatus::Done).await;
    let other = h.start_in("b", Some("start a swarm")).await;
    h.until_status(&other.id, ChatStatus::Done).await;

    h.worktree_created();
    h.settle().await;

    assert_eq!(
        (h.spawned_of(&maker.id), h.spawned_of(&other.id)),
        (vec![h.new_worktree()], Vec::<String>::new())
    );
}

/// The evidence is timed from when the call ended, and a call under way
/// counts however long it has waited for the person's permission.
#[tokio::test]
async fn a_worktree_call_that_waited_long_for_permission_is_still_the_chats() {
    let h = Harness::new();
    let chat = h.start_in("a", Some("askwt")).await;
    h.until_status(&chat.id, ChatStatus::Needs).await;
    {
        // As if it had asked six minutes ago.
        let entry = h.agents.chat.entry(&chat.id).unwrap();
        let mut state = entry.state.lock().unwrap();
        assert_eq!(state.worktree_calls.len(), 1);
        state.worktree_calls[0].at_ms -= 6 * 60 * 1000;
    }
    h.agents.chat.answer(&chat.id, "req-1", allow()).unwrap();
    h.until_status(&chat.id, ChatStatus::Done).await;

    h.worktree_created();
    h.settle().await;

    assert_eq!(h.spawned_of(&chat.id), [h.new_worktree()]);
}

fn call(names: Option<&str>, running: bool, at_ms: u64, used: bool) -> WorktreeCall {
    WorktreeCall {
        key: "t1".into(),
        names: names.map(str::to_string),
        for_subagent: false,
        running,
        at_ms,
        used,
    }
}

#[test]
fn only_a_call_that_creates_worktrees_and_is_recent_or_under_way_is_evidence() {
    let now = 10 * SPAWN_WINDOW_MS;
    let evidence = |calls: &[WorktreeCall]| {
        worktree_evidence(calls, now, "/repos/app-fix/", Some("feat/fix"))
            .map(|(evidence, _)| evidence)
    };
    let ended = |names: &str, ago: u64| call(Some(names), false, now - ago, false);

    // Named by its directory, its path or its branch.
    for command in [
        "git worktree add ../app-fix",
        "git worktree add /repos/app-fix",
        "git worktree add ../x -b feat/fix",
    ] {
        assert_eq!(
            evidence(&[ended(command, 1000)]),
            Some(WorktreeEvidence::Named)
        );
    }
    // Another name: it made some worktree a moment ago, no more.
    let other = "git worktree add ../other";
    assert_eq!(
        evidence(&[ended(other, 1000)]),
        Some(WorktreeEvidence::Made)
    );
    assert_eq!(evidence(&[ended(other, WORKTREE_CALL_WINDOW_MS + 1)]), None);
    assert_eq!(
        evidence(&[call(None, false, now - 1000, false)]),
        Some(WorktreeEvidence::Made)
    );
    // Too long ago, unless it is still under way.
    let named = "git worktree add ../app-fix";
    assert_eq!(evidence(&[ended(named, SPAWN_WINDOW_MS + 1)]), None);
    let waiting = call(Some(named), true, now - 2 * SPAWN_WINDOW_MS, false);
    assert_eq!(evidence(&[waiting]), Some(WorktreeEvidence::Named));
    let waiting = call(None, true, now - 2 * SPAWN_WINDOW_MS, false);
    assert_eq!(evidence(&[waiting]), Some(WorktreeEvidence::Made));
    // A call that already has a worktree to its name stands for no other,
    // unless it names it.
    assert_eq!(evidence(&[call(Some(other), false, now, true)]), None);
    assert_eq!(evidence(&[call(None, false, now, true)]), None);
    assert_eq!(
        evidence(&[call(Some(named), false, now, true)]),
        Some(WorktreeEvidence::NamedEarlier)
    );
    // The strongest of several.
    assert_eq!(
        evidence(&[
            ended(other, 1000),
            call(Some(named), false, now, true),
            ended(named, 1000)
        ]),
        Some(WorktreeEvidence::Named)
    );
    assert_eq!(evidence(&[]), None);
}

/// A worktree is handed over by its directory, however the path is spelled.
#[tokio::test]
async fn adopting_another_spelling_of_a_path_adds_nothing() {
    let h = Harness::new();
    let chat = h.start_in("a", None).await;
    let slashed = format!("{}/", h.dir("a"));
    let own = h.agents.adopt_worktree(&chat.id, &slashed).await;
    assert_eq!(own.unwrap().spawned, Vec::<String>::new());

    std::fs::create_dir_all(h.new_worktree()).unwrap();
    let through_tmp = h.tmp.path().join("wt-new/");
    let through_tmp = through_tmp.to_str().unwrap();
    let once = h.agents.adopt_worktree(&chat.id, through_tmp).await;
    assert_eq!(once.unwrap().spawned, [h.new_worktree()]);
    let twice = h.agents.adopt_worktree(&chat.id, &h.new_worktree()).await;
    assert_eq!(twice.unwrap().spawned, [h.new_worktree()]);

    h.removed(&h.new_worktree());
    h.settle().await;
    assert_eq!(h.spawned_of(&chat.id), Vec::<String>::new());
}

/// A worktree has one agent: one that a chat made is not handed to another.
#[tokio::test]
async fn a_worktree_one_agent_made_cannot_be_handed_to_another() {
    let h = Harness::new();
    let maker = h.start_in("b", Some("add a worktree")).await;
    h.until_status(&maker.id, ChatStatus::Done).await;
    std::fs::create_dir_all(h.new_worktree()).unwrap();
    h.worktree_created();
    h.until(&maker.id, |t| !t.session.spawned.is_empty()).await;
    let other = h.start_in("a", None).await;

    let refused = h.agents.adopt_worktree(&other.id, &h.new_worktree()).await;
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    assert!(h.spawned_of(&other.id).is_empty());
    // Its own again changes nothing.
    let own = h.agents.adopt_worktree(&maker.id, &h.new_worktree()).await;
    assert_eq!(own.unwrap().spawned, [h.new_worktree()]);

    // Nor one a terminal agent made.
    let terminal = crate::agents::StartSession {
        provider: "codex".into(),
        worktree: h.dir("a"),
        prompt: None,
        title: None,
        model: None,
        effort: None,
    };
    let session = h.agents.start(terminal).await.unwrap();
    h.agents.chat.stop(&maker.id).await.unwrap();
    h.spawner.active_now(&session.terminal_id);
    std::fs::create_dir_all(h.root().join("by-terminal")).unwrap();
    h.other_worktree_created("by-terminal", "t");
    h.settle().await;
    let made = h.root().join("by-terminal").to_str().unwrap().to_string();
    assert_eq!(
        h.agents.sessions().await[0].spawned,
        std::slice::from_ref(&made)
    );
    let refused = h.agents.adopt_worktree(&other.id, &made).await;
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
}

/// A worktree handed to a chat is remembered as that agent's, like one the
/// agent made, also once the chat is removed.
#[tokio::test]
async fn an_adopted_worktree_is_remembered_after_the_chat_is_removed() {
    let h = Harness::new();
    let chat = h.start_in("a", None).await;
    std::fs::create_dir_all(h.new_worktree()).unwrap();
    h.agents
        .adopt_worktree(&chat.id, &h.new_worktree())
        .await
        .unwrap();
    h.agents.chat.remove(&chat.id).await.unwrap();

    let remembered: Vec<String> = h.agents.spawned().into_iter().map(|w| w.path).collect();
    assert_eq!(remembered, [h.new_worktree()]);
}

/// What the app still has to tell the agent is saved with the chat.
#[tokio::test]
async fn the_request_to_make_a_worktree_survives_a_restart() {
    let h = Harness::new();
    let session = h.start_for_a_draft("a", None).await;
    h.until_status(&session.id, ChatStatus::Idle).await;
    h.agents.chat.shutdown();

    let again = h.restarted();
    assert!(again.session_of(&session.id).awaiting_worktree);
    again.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = again.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Asked to make a worktree"]);

    // Said once, also across another restart.
    again.agents.chat.shutdown();
    let third = h.restarted();
    third.agents.chat.send(&session.id, "hello").await.unwrap();
    let transcript = third
        .until(&session.id, |transcript| texts(transcript).len() == 2)
        .await;
    assert_eq!(
        texts(&transcript),
        vec!["Asked to make a worktree", "Hello"]
    );
}

impl Harness {
    /// What was said about where agents are since the last `drain`, in
    /// order: ("session", the home it gives) for a chat's session event and
    /// ("spawned", the worktree) for `agents`/`worktree_spawned`, with that
    /// event's payload.
    async fn whereabouts(&mut self) -> Vec<(&'static str, String, serde_json::Value)> {
        self.settle().await;
        let text = |value: &serde_json::Value| value.as_str().unwrap().to_string();
        let mut events = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            events.push(event);
        }
        events
            .into_iter()
            .filter_map(|event| match (event.topic.as_str(), event.kind.as_str()) {
                ("agent_chat", "session") => {
                    Some(("session", text(&event.payload["home"]), event.payload))
                }
                ("agents", "worktree_spawned") => {
                    Some(("spawned", text(&event.payload["path"]), event.payload))
                }
                _ => None,
            })
            .collect()
    }

    fn path(&self, name: &str) -> String {
        self.root().join(name).to_str().unwrap().to_string()
    }
}

/// A chat belongs to one workspace: the worktree it started in, until it
/// makes one to work in. Then that one, and the session says so before the
/// worktree is announced as the chat's.
#[tokio::test]
async fn a_chat_moves_to_the_worktree_it_makes() {
    let mut h = Harness::new();
    let chat = h.start_in("a", Some("add a worktree")).await;
    assert_eq!(
        (chat.home.as_str(), chat.awaiting_worktree),
        (h.dir("a").as_str(), false)
    );
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.drain_quiet().await;
    std::fs::create_dir_all(h.new_worktree()).unwrap();
    h.worktree_created();

    let said = h.whereabouts().await;
    let order: Vec<(&str, &str)> = said
        .iter()
        .map(|(what, path, _)| (*what, &**path))
        .collect();
    let new = h.new_worktree();
    assert_eq!(order, [("session", &*new), ("spawned", &*new)]);
    assert_eq!(said[1].2["moved"], true);
    assert_eq!(said[1].2["from"], h.dir("a").as_str());
    let session = h.session_of(&chat.id);
    assert_eq!(session.spawned, [h.new_worktree()]);
    assert_eq!(session.home, h.new_worktree());
    // Where it was started does not change.
    assert_eq!(session.worktree, h.dir("a"));

    // It survives a restart.
    h.agents.chat.shutdown();
    let again = h.restarted();
    assert_eq!(again.session_of(&chat.id).home, h.new_worktree());

    // When its new home is removed it is back where it started.
    again.removed(&h.new_worktree());
    again.settle().await;
    assert_eq!(again.session_of(&chat.id).home, h.dir("a"));
}

impl Harness {
    /// A chat started in `a` that made `wt-new` for itself and moved there.
    async fn moved_chat(&mut self) -> ChatSession {
        let chat = self.start_in("a", Some("add a worktree")).await;
        self.until_status(&chat.id, ChatStatus::Done).await;
        std::fs::create_dir_all(self.new_worktree()).unwrap();
        self.worktree_created();
        self.settle().await;
        assert_eq!(self.session_of(&chat.id).home, self.new_worktree());
        self.drain();
        chat
    }

    /// The last thing the agent answered, once the turn is over.
    async fn answer_to(&self, id: &str, text: &str) -> String {
        let before = self.agents.chat.transcript(id).unwrap().items.len();
        self.agents.chat.send(id, text).await.unwrap();
        let transcript = self
            .until(id, |transcript| {
                transcript.items.len() > before + 1 && transcript.session.status == ChatStatus::Done
            })
            .await;
        texts(&transcript).last().unwrap().to_string()
    }
}

/// A chat whose work moved into another worktree is carried on there after a
/// restart: the provider finds the conversation by its id from there. The
/// agent is told so once, with the next message.
#[tokio::test]
async fn a_moved_chat_is_resumed_in_its_home_after_a_restart_and_told_so() {
    let mut h = Harness::new();
    let chat = h.moved_chat().await;
    h.agents.chat.shutdown();

    let again = h.restarted();
    let session = again.session_of(&chat.id);
    assert_eq!(session.home, h.new_worktree());
    assert_eq!(session.worktree, h.dir("a"));
    assert_eq!(
        again.answer_to(&chat.id, "whereami").await,
        "Told it works in wt-new"
    );
    // The note is said once; the agent runs in its home.
    assert_eq!(again.answer_to(&chat.id, "whereami").await, "in wt-new");
    let transcript = again.agents.chat.transcript(&chat.id).unwrap();
    // The transcript keeps the person's words only.
    assert!(transcript.items.iter().all(|item| !matches!(
        &item.body,
        ChatItemBody::User { text, .. } if text.contains("Keep working there")
    )));
}

/// One that was in the middle of a turn picks it up in its home.
#[tokio::test]
async fn a_moved_chat_cut_short_is_continued_in_its_home_after_a_restart() {
    let mut h = Harness::new();
    let chat = h.moved_chat().await;
    h.agents.chat.send(&chat.id, "hang on").await.unwrap();
    h.until(&chat.id, |transcript| {
        texts(transcript).last() == Some(&"Thinking")
    })
    .await;
    h.agents.chat.flush();

    let again = h.restarted();
    let transcript = again.until_status(&chat.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript).last(), Some(&"Told it works in wt-new"));
    assert!(transcript.items.iter().any(|item| item.body
        == ChatItemBody::User {
            text: CONTINUE_MESSAGE.into(),
            images: Vec::new(),
            queue_id: None,
        }));
    assert_eq!(transcript.session.home, h.new_worktree());
}

/// If its home is gone by the time the agent is started again, it starts
/// where it began, with nothing to be told.
#[tokio::test]
async fn a_moved_chat_whose_home_is_gone_is_resumed_where_it_began() {
    let mut h = Harness::new();
    let chat = h.moved_chat().await;
    // Ended, then its home goes without a word to the daemon: continued where it began.
    h.agents.chat.stop(&chat.id).await.unwrap();
    h.until(&chat.id, |transcript| !transcript.session.running)
        .await;
    std::fs::remove_dir_all(h.new_worktree()).unwrap();
    assert_eq!(h.answer_to(&chat.id, "whereami").await, "in a");

    // The same after a restart, its agent alive.
    h.agents.chat.shutdown();
    let again = h.restarted();
    assert_eq!(again.answer_to(&chat.id, "whereami").await, "in a");
}

/// An ended chat whose work moved is continued in its home by its next
/// message (the agent tab's /resume, then a message).
#[tokio::test]
async fn an_ended_moved_chat_is_continued_in_its_home() {
    let mut h = Harness::new();
    let chat = h.moved_chat().await;
    h.agents.chat.stop(&chat.id).await.unwrap();
    h.until(&chat.id, |transcript| !transcript.session.running)
        .await;
    assert!(h.session_of(&chat.id).resumable);

    assert_eq!(
        h.answer_to(&chat.id, "whereami").await,
        "Told it works in wt-new"
    );
    // After a restart too, ended again first.
    h.agents.chat.stop(&chat.id).await.unwrap();
    h.until(&chat.id, |transcript| !transcript.session.running)
        .await;
    h.agents.chat.shutdown();
    let again = h.restarted();
    assert!(!again.session_of(&chat.id).running);
    assert_eq!(
        again.answer_to(&chat.id, "whereami").await,
        "Told it works in wt-new"
    );
}

/// The same when it uses the harness's own worktree tool.
#[tokio::test]
async fn a_chat_moves_to_the_worktree_it_enters() {
    let mut h = Harness::new();
    let chat = h.start_in("a", Some("enterwt")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.drain_quiet().await;
    h.worktree_created();

    let said = h.whereabouts().await;
    let order: Vec<(&str, &str)> = said
        .iter()
        .map(|(what, path, _)| (*what, &**path))
        .collect();
    let new = h.new_worktree();
    assert_eq!(order, [("session", &*new), ("spawned", &*new)]);
    assert_eq!(said[1].2["moved"], true);
    assert_eq!(said[1].2["from"], h.dir("a").as_str());
    assert_eq!(h.session_of(&chat.id).home, h.new_worktree());
}

/// A worktree made for a sub-agent is for the sub-agent to work in: the
/// chat lists it and stays where it is.
#[tokio::test]
async fn a_chat_does_not_move_to_a_worktree_it_gave_a_sub_agent() {
    let mut h = Harness::new();
    let chat = h.start_in("a", Some("start a swarm")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.drain_quiet().await;
    h.worktree_created();

    let said = h.whereabouts().await;
    let order: Vec<(&str, &str)> = said
        .iter()
        .map(|(what, path, _)| (*what, &**path))
        .collect();
    let (start, new) = (h.dir("a"), h.new_worktree());
    assert_eq!(order, [("session", &*start), ("spawned", &*new)]);
    assert_eq!(said[1].2["moved"], false);
    assert_eq!(said[1].2["from"], h.dir("a").as_str());
    let session = h.session_of(&chat.id);
    assert_eq!(session.spawned, [h.new_worktree()]);
    assert_eq!(session.home, h.dir("a"));

    // One it makes for itself later does move it.
    h.agents.age_links(FAN_OUT_WINDOW_MS);
    h.agents
        .chat
        .send(&chat.id, "add a worktree")
        .await
        .unwrap();
    h.until(&chat.id, |transcript| texts(transcript).len() == 2)
        .await;
    h.other_worktree_created("mine", "feat/new");
    h.until(&chat.id, |t| t.session.spawned.len() == 2).await;
    assert_eq!(h.session_of(&chat.id).home, h.path("mine"));
}

/// Several worktrees at once are work being handed out: the chat stays where
/// it was before the first of them, and the session says it is back there
/// before the second worktree is announced.
#[tokio::test]
async fn a_chat_that_makes_several_worktrees_at_once_stays_where_it_was() {
    let mut h = Harness::new();
    let chat = h.start_in("b", Some("add a worktree")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.drain_quiet().await;

    h.worktree_created();
    h.other_worktree_created("wt-2", "feat/new");
    h.other_worktree_created("wt-3", "feat/new");

    let said = h.whereabouts().await;
    let order: Vec<(&str, &str)> = said
        .iter()
        .map(|(what, path, _)| (*what, &**path))
        .collect();
    let (start, new) = (h.dir("b"), h.new_worktree());
    let (second, third) = (h.path("wt-2"), h.path("wt-3"));
    assert_eq!(
        order,
        [
            ("session", &*new),
            ("spawned", &*new),
            ("session", &*start),
            ("spawned", &*second),
            ("session", &*start),
            ("spawned", &*third),
        ]
    );
    let facts: Vec<_> = said
        .iter()
        .filter(|(what, _, _)| *what == "spawned")
        .map(|(_, _, payload)| (payload["moved"].clone(), payload["from"].clone()))
        .collect();
    assert_eq!(
        facts,
        [
            (true.into(), h.dir("b").into()),
            (false.into(), h.new_worktree().into()),
            (false.into(), h.dir("b").into()),
        ]
    );
    let session = h.session_of(&chat.id);
    assert_eq!(session.home, h.dir("b"));
    assert_eq!(session.spawned.len(), 3);

    // Later, one by itself moves it as usual, and the next one again.
    for name in ["wt-4", "wt-5"] {
        h.agents.age_links(FAN_OUT_WINDOW_MS);
        h.other_worktree_created(name, "feat/new");
        h.settle().await;
        assert_eq!(h.session_of(&chat.id).home, h.path(name));
    }
}

/// One started in a workspace without a worktree: the first worktree it
/// makes is its home, whatever it is for and whatever comes right after.
#[tokio::test]
async fn a_chat_of_a_workspace_without_a_worktree_moves_to_the_first_worktree_it_makes() {
    let mut h = Harness::new();
    let chat = h.start_for_a_draft("a", Some("hello")).await;
    assert_eq!(
        (chat.home.as_str(), chat.awaiting_worktree),
        (h.dir("a").as_str(), true)
    );
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.agents
        .chat
        .send(&chat.id, "add a worktree")
        .await
        .unwrap();
    h.until(&chat.id, |transcript| texts(transcript).len() == 2)
        .await;
    h.drain_quiet().await;
    std::fs::create_dir_all(h.new_worktree()).unwrap();
    h.worktree_created();
    h.until(&chat.id, |t| !t.session.spawned.is_empty()).await;

    let session = h.session_of(&chat.id);
    assert_eq!(session.home, h.new_worktree());
    assert!(!session.awaiting_worktree);
    assert_eq!(session.worktree, h.dir("a"));
    // The session event says so.
    h.settle().await;
    let events = h.drain();
    let said = events
        .iter()
        .rfind(|event| event.kind == "session")
        .unwrap();
    assert_eq!(said.payload["home"], h.new_worktree().as_str());
    assert_eq!(said.payload["awaiting_worktree"], false);

    // One that comes right after it leaves the chat in its first.
    std::fs::create_dir_all(h.root().join("agent-1")).unwrap();
    h.other_worktree_created("agent-1", "feat/new");
    h.until(&chat.id, |t| t.session.spawned.len() == 2).await;
    assert_eq!(h.session_of(&chat.id).home, h.new_worktree());
    let said = h.whereabouts().await;
    assert_eq!(said.last().unwrap().2["moved"], false);
    assert_eq!(said.last().unwrap().2["from"], h.new_worktree().as_str());

    // It survives a restart.
    h.agents.chat.shutdown();
    let again = h.restarted();
    let session = again.session_of(&chat.id);
    assert_eq!(session.home, h.new_worktree());
    assert_eq!(session.spawned.len(), 2);

    // When its home is removed it is back where it started.
    again.removed(&h.new_worktree());
    again.settle().await;
    let session = again.session_of(&chat.id);
    assert_eq!(session.home, h.dir("a"));
    assert!(!session.awaiting_worktree);
    let made = again.root().join("agent-1").to_str().unwrap().to_string();
    assert_eq!(session.spawned, [made]);
}

/// The same for a worktree it is handed.
#[tokio::test]
async fn a_chat_of_a_workspace_without_a_worktree_moves_to_the_worktree_it_is_handed() {
    let mut h = Harness::new();
    let chat = h.start_for_a_draft("a", None).await;
    let other = h.start_in("a", None).await;
    std::fs::create_dir_all(h.new_worktree()).unwrap();
    std::fs::create_dir_all(h.root().join("second")).unwrap();
    let second = h.root().join("second").to_str().unwrap().to_string();

    let adopted = h.agents.adopt_worktree(&chat.id, &h.new_worktree()).await;
    let adopted = adopted.unwrap();
    assert_eq!(adopted.home, h.new_worktree());
    assert!(!adopted.awaiting_worktree);
    // Handed another, it is told to work there: it moves again.
    let again = h.agents.adopt_worktree(&chat.id, &second).await.unwrap();
    assert_eq!(again.home, second);
    assert_eq!(again.spawned, [h.new_worktree(), second.clone()]);
    // One it already has changes nothing.
    let same = h.agents.adopt_worktree(&chat.id, &h.new_worktree()).await;
    assert_eq!(same.unwrap().home, second);

    // A chat that was not waiting for one moves there too, and the session
    // event says so.
    h.removed(&second);
    h.settle().await;
    assert_eq!(h.session_of(&chat.id).home, h.dir("a"));
    h.drain_quiet().await;
    let handed = h.agents.adopt_worktree(&other.id, &second).await.unwrap();
    assert_eq!(handed.home, second);
    assert_eq!(handed.spawned, std::slice::from_ref(&second));
    let said = h.whereabouts().await;
    assert_eq!(said.len(), 1, "{said:?}");
    assert_eq!((said[0].0, &said[0].1), ("session", &second));
}

/// A worktree a chat is handed is where it was told to be: one it makes
/// right after is not a burst that takes that back.
#[tokio::test]
async fn a_worktree_a_chat_is_handed_is_not_part_of_a_burst() {
    let h = Harness::new();
    let chat = h.start_in("b", Some("add a worktree")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.worktree_created();
    h.settle().await;
    assert_eq!(h.session_of(&chat.id).home, h.new_worktree());

    let handed = h.dir("handed");
    let session = h.agents.adopt_worktree(&chat.id, &handed).await.unwrap();
    assert_eq!(session.home, handed);
    h.other_worktree_created("wt-2", "feat/new");
    h.settle().await;

    assert_eq!(h.session_of(&chat.id).home, h.path("wt-2"));
}

/// A chat whose own worktree is removed belongs to the repository's main
/// worktree from then on, so it is still in a workspace.
#[tokio::test]
async fn a_chat_whose_worktree_is_removed_moves_to_the_main_worktree() {
    let h = Harness::new();
    let chat = h.start_in("b", None).await;

    h.removed(&h.dir("b"));
    h.settle().await;

    let session = h.session_of(&chat.id);
    assert_eq!(session.home, h.dir("a"));
    assert_eq!(session.worktree, h.dir("b"));
}

/// A chat saved before there was a home is at home where it started, and a
/// path saved in another spelling is the one git lists.
#[tokio::test]
async fn a_chat_saved_before_there_were_homes_is_at_home_where_it_started() {
    let h = Harness::new();
    let chat = h.start(Some("hello")).await;
    h.until_status(&chat.id, ChatStatus::Done).await;
    h.agents.chat.shutdown();
    let spelled = format!("{}/", h.tmp.path().display());
    h.edit_saved(&chat.id, |saved| {
        let session = saved["session"].as_object_mut().unwrap();
        session.remove("home");
        session.remove("awaiting_worktree");
        session.insert("worktree".into(), spelled.clone().into());
        saved.as_object_mut().unwrap().remove("note");
    });

    let again = h.restarted();
    let session = again.only_session();
    assert_eq!(session.worktree, h.worktree());
    assert_eq!(session.home, h.worktree());
    assert!(!session.awaiting_worktree);
}

/// The one question item of a transcript.
fn question(transcript: &ChatTranscript) -> (&BTreeMap<String, Vec<String>>, QuestionStatus) {
    transcript
        .items
        .iter()
        .find_map(|item| match &item.body {
            ChatItemBody::Question {
                answers, status, ..
            } => Some((answers, *status)),
            _ => None,
        })
        .expect("a question")
}

fn answers(colour: &[&str], toppings: &[&str]) -> AnswerQuestion {
    let given = |labels: &[&str]| match labels {
        [one] => QuestionAnswer::One(one.to_string()),
        many => QuestionAnswer::Many(many.iter().map(|label| label.to_string()).collect()),
    };
    let mut answers = BTreeMap::new();
    if !colour.is_empty() {
        answers.insert("Which colour?".to_string(), given(colour));
    }
    if !toppings.is_empty() {
        answers.insert("Which toppings?".to_string(), given(toppings));
    }
    AnswerQuestion {
        answers,
        dismiss: false,
    }
}

#[tokio::test]
async fn a_question_of_the_agent_waits_for_the_person_and_takes_their_choice() {
    let mut h = Harness::new();
    let session = h.start(Some("choose please")).await;
    let waiting = h.until_status(&session.id, ChatStatus::Needs).await;

    // It needs a person, and it is no permission request.
    assert!(waiting.session.pending.is_empty());
    let [asked] = waiting.session.questions.as_slice() else {
        panic!("expected one question: {:?}", waiting.session.questions);
    };
    assert_eq!(asked.request_id, "ask-1");
    let [colour, toppings] = asked.questions.as_slice() else {
        panic!("expected two questions: {:?}", asked.questions);
    };
    assert_eq!(colour.question, "Which colour?");
    assert_eq!(colour.header.as_deref(), Some("Colour"));
    assert!(!colour.multi_select);
    assert_eq!(colour.options[1].label, "blue");
    assert_eq!(
        colour.options[1].description.as_deref(),
        Some("Like the sea")
    );
    assert!(toppings.multi_select);
    assert_eq!(toppings.options.len(), 3);
    assert_eq!(toppings.options[2].description, None);
    let item = waiting
        .items
        .iter()
        .find(|item| item.id == asked.item_id)
        .unwrap();
    assert_eq!(
        item.body,
        ChatItemBody::Question {
            request_id: "ask-1".into(),
            questions: asked.questions.clone(),
            answers: BTreeMap::new(),
            status: QuestionStatus::Pending,
        }
    );
    assert!(h.drain().iter().any(|event| event.kind == "session"
        && event.payload["status"] == "needs"
        && event.payload["questions"][0]["request_id"] == "ask-1"
        && event.payload["pending"] == serde_json::json!([])));

    // An answer that does not fit is said so, and the question waits on.
    for bad in [
        answers(&["blue"], &[]),
        answers(&["red", "blue"], &["ham"]),
        answers(&["  "], &["ham"]),
        AnswerQuestion {
            answers: [("Which size?".to_string(), QuestionAnswer::One("big".into()))].into(),
            dismiss: false,
        },
    ] {
        let refused = h.agents.chat.answer_question(&session.id, "ask-1", bad);
        assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    }
    let unknown = h
        .agents
        .chat
        .answer_question(&session.id, "ask-9", answers(&["blue"], &["ham"]));
    assert!(matches!(unknown, Err(Error::NotFound(_))), "{unknown:?}");
    // Nor is it a permission request.
    let not_that = h.agents.chat.answer(&session.id, "ask-1", allow());
    assert!(matches!(not_that, Err(Error::NotFound(_))), "{not_that:?}");
    let still = h.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(still.session.status, ChatStatus::Needs);

    // The fake checks the answer's shape: one label as a string, several
    // as a list, each by the question's text.
    h.agents
        .chat
        .answer_question(&session.id, "ask-1", answers(&["blue"], &["ham", "cheese"]))
        .unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Blue with ham and cheese"]);
    assert!(transcript.session.questions.is_empty());
    let (given, status) = question(&transcript);
    assert_eq!(status, QuestionStatus::Answered);
    assert_eq!(given["Which colour?"], vec!["blue"]);
    assert_eq!(given["Which toppings?"], vec!["ham", "cheese"]);
    // Answered once.
    let again = h
        .agents
        .chat
        .answer_question(&session.id, "ask-1", answers(&["red"], &["ham"]));
    assert!(matches!(again, Err(Error::NotFound(_))), "{again:?}");
}

#[tokio::test]
async fn a_question_can_be_answered_in_the_persons_own_words() {
    let h = Harness::new();
    let session = h.start(Some("choose please")).await;
    h.until_status(&session.id, ChatStatus::Needs).await;
    h.agents
        .chat
        .answer_question(
            &session.id,
            "ask-1",
            answers(&["  teal, please "], &["olives"]),
        )
        .unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Teal with olives"]);
    let (given, _) = question(&transcript);
    assert_eq!(given["Which colour?"], vec!["teal, please"]);
}

#[tokio::test]
async fn a_dismissed_question_lets_the_agent_go_on_without_an_answer() {
    let h = Harness::new();
    let session = h.start(Some("choose please")).await;
    h.until_status(&session.id, ChatStatus::Needs).await;
    h.agents
        .chat
        .answer_question(
            &session.id,
            "ask-1",
            AnswerQuestion {
                answers: BTreeMap::new(),
                dismiss: true,
            },
        )
        .unwrap();
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["No answer then"]);
    let (given, status) = question(&transcript);
    assert_eq!(status, QuestionStatus::Cancelled);
    assert!(given.is_empty());
    assert!(transcript.session.questions.is_empty());
}

#[tokio::test]
async fn a_question_nobody_answered_is_cancelled_when_the_turn_is_interrupted() {
    let h = Harness::new();
    let session = h.start(Some("choose please")).await;
    h.until_status(&session.id, ChatStatus::Needs).await;
    h.agents.chat.interrupt(&session.id).unwrap();
    let transcript = h
        .until(&session.id, |transcript| results(transcript) == 1)
        .await;
    assert_eq!(question(&transcript).1, QuestionStatus::Cancelled);
    assert!(transcript.session.questions.is_empty());
    assert_ne!(transcript.session.status, ChatStatus::Needs);
    let late = h
        .agents
        .chat
        .answer_question(&session.id, "ask-1", answers(&["blue"], &["ham"]));
    assert!(matches!(late, Err(Error::NotFound(_))), "{late:?}");
}

/// The `session` events that say what the agent is doing, as (kind, tokens).
fn told_activity(events: &[Event]) -> Vec<(String, Option<u64>)> {
    events
        .iter()
        .filter(|event| event.kind == "session" && !event.payload["activity"].is_null())
        .map(|event| {
            let activity = &event.payload["activity"];
            (
                activity["kind"].as_str().unwrap().to_string(),
                activity["tokens"].as_u64(),
            )
        })
        .collect()
}

#[tokio::test]
async fn thinking_is_shown_while_it_lasts_without_an_event_for_every_count() {
    let mut h = Harness::new();
    let session = h.start(Some("ponder")).await;
    // The fake counts 41 times, up to 450 tokens, as fast as it can print.
    let thinking = Some(ChatActivity {
        kind: ActivityKind::Thinking,
        tokens: Some(450),
    });
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.activity == thinking
        })
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Working);
    // What the turn has written so far comes with it: here, the thought.
    assert_eq!(transcript.session.turn_tokens, Some(450));
    let told = told_activity(&h.drain());
    assert!(
        !told.is_empty() && told.iter().all(|(kind, _)| kind == "thinking"),
        "{told:?}"
    );
    // About one a second, and the fake takes far less than ten.
    assert!(told.len() <= 10, "an event for every count: {told:?}");

    // The thought is over: so is the activity, and every client is told.
    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(transcript.session.activity, None);
    assert_eq!(transcript.session.turn_tokens, None);
    assert_eq!(texts(&transcript), vec!["Thought it through"]);
    let events = h.drain();
    let last = events.iter().rev().find(|event| event.kind == "session");
    assert!(last.unwrap().payload.get("activity").is_none());
    assert!(last.unwrap().payload.get("turn_tokens").is_none());
}

#[tokio::test]
async fn compacting_is_shown_while_it_lasts_and_the_notice_says_how_much_it_freed() {
    let mut h = Harness::new();
    let session = h.start(Some("squeeze")).await;
    let compacting = Some(ChatActivity {
        kind: ActivityKind::Compacting,
        tokens: None,
    });
    h.until(&session.id, |transcript| {
        transcript.session.activity == compacting
    })
    .await;
    assert_eq!(
        told_activity(&h.drain()),
        vec![("compacting".to_string(), None)]
    );

    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(transcript.session.activity, None);
    assert!(bodies(&transcript).contains(&&ChatItemBody::Notice {
        text: "The conversation was compacted, as asked: from 22,229 tokens to 4,139.".into(),
        level: NoticeLevel::Info,
    }));
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Result {
            ok: true,
            num_turns: Some(0),
            ..
        }
    )));
}

#[tokio::test]
async fn what_the_agent_was_doing_is_not_kept_over_a_restart() {
    let h = Harness::new();
    let session = h.start(Some("squeeze")).await;
    h.until(&session.id, |transcript| {
        transcript.session.activity.is_some()
    })
    .await;
    h.agents.chat.shutdown();

    let again = h.restarted();
    assert_eq!(again.only_session().activity, None);
}

/// The one command of a transcript: is it in the background, how it stands
/// and what it printed.
fn command(transcript: &ChatTranscript) -> (bool, ToolStatus, Option<&str>) {
    transcript
        .items
        .iter()
        .find_map(|item| match &item.body {
            ChatItemBody::Tool {
                background,
                status,
                output,
                ..
            } => Some((*background, *status, output.as_deref())),
            _ => None,
        })
        .expect("a command")
}

#[tokio::test]
async fn a_command_left_in_the_background_runs_on_after_the_turn_and_ends_by_itself() {
    let h = Harness::new();
    let session = h.start(Some("detach")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Left it running"]);
    // The turn is over; the command is not.
    assert_eq!(command(&transcript), (true, ToolStatus::Running, None));

    // It ends, which wakes the agent.
    h.nudge(&session.id);
    let transcript = h
        .until(&session.id, |transcript| results(transcript) == 2)
        .await;
    assert_eq!(
        command(&transcript),
        (
            true,
            ToolStatus::Done,
            Some("Background command \"Echo later\" completed (exit code 0)")
        )
    );
    assert_eq!(
        texts(&transcript),
        vec!["Left it running", "It printed later"]
    );
    // The second turn cost what the total grew by.
    let costs: Vec<Option<f64>> = bodies(&transcript)
        .iter()
        .filter_map(|body| match body {
            ChatItemBody::Result { cost_usd, .. } => Some(*cost_usd),
            _ => None,
        })
        .collect();
    assert_eq!(costs, vec![None, Some(0.25)]);
}

#[tokio::test]
async fn a_command_in_the_background_is_stopped_with_the_chat() {
    let h = Harness::new();
    let session = h.start(Some("detach")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    h.agents.chat.stop(&session.id).await.unwrap();
    let transcript = h
        .until(&session.id, |transcript| !transcript.session.running)
        .await;
    assert_eq!(command(&transcript).1, ToolStatus::Stopped);
}

#[tokio::test]
async fn a_turn_says_what_it_cost_and_the_session_how_full_it_is() {
    let h = Harness::new();
    let session = h.start(Some("spend")).await;
    // The agent is asked how full its context is once the turn has ended.
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.context.is_some()
        })
        .await;
    assert_eq!(transcript.session.status, ChatStatus::Done);
    assert_eq!(
        transcript.session.context,
        Some(ContextUsage {
            used_tokens: 22_930,
            max_tokens: 400_000,
            percent: 6,
        })
    );
    assert_eq!(
        transcript.session.limits,
        vec![
            RateLimit {
                window: "five_hour".into(),
                utilization: Some(0.92),
                resets_at_ms: Some(1_798_710_000_000),
                status: "allowed_warning".into(),
            },
            RateLimit {
                window: "seven_day".into(),
                utilization: Some(0.39),
                resets_at_ms: Some(1_798_740_000_000),
                status: "allowed".into(),
            },
        ]
    );
    assert_eq!(transcript.session.cost_usd, Some(0.0073));
    let Some(ChatItemBody::Result {
        cost_usd: Some(cost),
        output_tokens,
        num_turns,
        duration_ms,
        ..
    }) = bodies(&transcript).last().copied()
    else {
        panic!("expected a result with its cost: {:?}", transcript.items);
    };
    // This turn's own, of both models, not the session's total.
    assert!((cost - 0.0025).abs() < 1e-9, "{cost}");
    assert_eq!(
        (*output_tokens, *num_turns, *duration_ms),
        (Some(364), Some(2), Some(4383))
    );
    // Nothing else of those lines is kept.
    let saved = serde_json::to_string(&transcript).unwrap();
    assert!(!saved.contains("never"), "{saved}");
}

/// The sub-agent items of a transcript, oldest first.
fn subagents(transcript: &ChatTranscript) -> Vec<(&str, &ChatItemBody)> {
    transcript
        .items
        .iter()
        .filter(|item| matches!(item.body, ChatItemBody::Subagent { .. }))
        .map(|item| (item.id.as_str(), &item.body))
        .collect()
}

#[tokio::test]
async fn a_sub_agent_says_what_it_is_doing_what_it_took_and_what_it_found() {
    let h = Harness::new();
    let session = h.start(Some("nested")).await;
    let transcript = h
        .until(&session.id, |transcript| {
            subagents(transcript).iter().any(|(_, body)| {
                matches!(
                    body,
                    ChatItemBody::Subagent {
                        activity: Some(_),
                        ..
                    }
                )
            })
        })
        .await;
    let [(outer_id, outer), (inner_id, inner)] = subagents(&transcript)[..] else {
        panic!("expected two sub-agents: {:?}", transcript.items);
    };
    let started_at = |body: &ChatItemBody| match body {
        ChatItemBody::Subagent { started_at_ms, .. } => *started_at_ms,
        _ => None,
    };
    assert!(started_at(inner).is_some(), "its task_started line came");
    // The one a sub-agent started is listed under it, and so is its call.
    assert_eq!(
        *inner,
        ChatItemBody::Subagent {
            name: "Explore".into(),
            description: Some("List the files".into()),
            prompt: Some("List what is here".into()),
            status: ToolStatus::Running,
            background: false,
            activity: Some("Running List directory contents".into()),
            tool_uses: Some(1),
            tokens: Some(10_250),
            duration_ms: Some(982),
            result: None,
            subagent: Some(outer_id.to_string()),
            started_at_ms: started_at(inner),
        }
    );
    assert!(matches!(
        outer,
        ChatItemBody::Subagent {
            subagent: None,
            activity: None,
            status: ToolStatus::Running,
            ..
        }
    ));
    assert!(bodies(&transcript).iter().any(|body| matches!(
        body,
        ChatItemBody::Tool { subagent: Some(of), .. } if of == inner_id
    )));

    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    let [(_, outer), (_, inner)] = subagents(&transcript)[..] else {
        panic!("expected two sub-agents: {:?}", transcript.items);
    };
    // Each one's report, not the note to the agent it is wrapped in, and
    // what it took in the end.
    assert!(
        matches!(
            inner,
            ChatItemBody::Subagent {
                status: ToolStatus::Done,
                activity: None,
                result: Some(report),
                tool_uses: Some(1),
                tokens: Some(10_593),
                duration_ms: Some(2169),
                ..
            } if report == "One file: a.txt"
        ),
        "{inner:?}"
    );
    assert!(
        matches!(
            outer,
            ChatItemBody::Subagent {
                status: ToolStatus::Done,
                result: Some(report),
                tool_uses: Some(2),
                tokens: Some(20_100),
                duration_ms: Some(5100),
                ..
            } if report == "There is one file."
        ),
        "{outer:?}"
    );
    assert!(!serde_json::to_string(&transcript)
        .unwrap()
        .contains("never"));
}

#[tokio::test]
async fn a_sub_agent_in_the_background_is_marked_as_such() {
    let h = Harness::new();
    let session = h.with_background_agent().await;
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert!(matches!(
        subagents(&transcript)[..],
        [(
            _,
            ChatItemBody::Subagent {
                background: true,
                status: ToolStatus::Running,
                ..
            }
        )]
    ));
}

#[tokio::test]
async fn a_mode_the_app_does_not_offer_is_named_until_the_agent_leaves_it() {
    let h = Harness::new();
    let session = h.start(Some("bypass")).await;
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(
        transcript.session.other_mode.as_deref(),
        Some("bypassPermissions")
    );

    h.agents.chat.set_mode(&session.id, ChatMode::Plan).unwrap();
    let transcript = h
        .until(&session.id, |transcript| {
            transcript.session.other_mode.is_none()
        })
        .await;
    assert_eq!(transcript.session.mode, Some(ChatMode::Plan));
}

#[path = "housekeeping_tests.rs"]
mod housekeeping;
#[path = "image_tests.rs"]
mod images;

#[path = "awake_tests.rs"]
mod awake;

#[path = "seen_tests.rs"]
mod seen;

/// The `user` items of a transcript: what was said, and the queue id.
fn said_as(transcript: &ChatTranscript) -> Vec<(&str, Option<&str>)> {
    let said = transcript.items.iter().filter_map(|item| match &item.body {
        ChatItemBody::User { text, queue_id, .. } => Some((text.as_str(), queue_id.as_deref())),
        _ => None,
    });
    said.collect()
}

const QUEUED: &str = "7b0c6c4e-59a0-4d0a-9a53-0d1f6a8f4c11";
const QUEUED_NEXT: &str = "7b0c6c4e-59a0-4d0a-9a53-0d1f6a8f4c12";

impl Harness {
    /// A chat whose agent is in a tool call that runs until it is nudged.
    async fn working_slowly(&self, prompt: &str) -> ChatSession {
        let session = self.start(Some(prompt)).await;
        let running = |transcript: &ChatTranscript| {
            transcript.session.holds
                && transcript
                    .items
                    .iter()
                    .any(|item| matches!(item.body, ChatItemBody::Tool { .. }))
        };
        self.until(&session.id, running).await.session
    }

    async fn queue(&self, id: &str, text: &str, queue_id: &str) -> Result<Sent> {
        let chat = &self.agents.chat;
        chat.send_queued(id, text, &[], Some(queue_id)).await
    }
}

#[tokio::test]
async fn a_message_queued_while_the_agent_works_is_read_at_its_next_step() {
    let h = Harness::new();
    let session = h.working_slowly("work slowly").await;
    assert_eq!(session.status, ChatStatus::Working);

    let held = h.queue(&session.id, "and the tests", QUEUED).await;
    assert_eq!(held.unwrap(), Sent::Held);
    // Sent again, it is still one message. One without an id is refused.
    let again = h.queue(&session.id, "and the tests", QUEUED).await;
    assert_eq!(again.unwrap(), Sent::Held);
    let plain = h.agents.chat.send(&session.id, "hello").await;
    assert!(
        matches!(&plain, Err(Error::Invalid(message)) if message.contains("still working")),
        "{plain:?}"
    );
    // The agent has not read it: it is not in the transcript.
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(said_as(&transcript), vec![("work slowly", None)]);
    assert_eq!(transcript.session.status, ChatStatus::Working);

    // The tool call ends, and the agent reads the message in the same turn.
    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(
        said_as(&transcript),
        vec![("work slowly", None), ("and the tests", Some(QUEUED))]
    );
    assert_eq!(texts(&transcript), vec!["Took 1"]);
    assert_eq!(results(&transcript), 1);
    // It is where the agent read it: after the call, before the answer.
    let kinds: Vec<&str> = transcript
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ChatItemBody::User { .. } => Some("user"),
            ChatItemBody::Tool { .. } => Some("tool"),
            ChatItemBody::Assistant { .. } => Some("assistant"),
            _ => None,
        })
        .collect();
    assert_eq!(kinds, vec!["user", "tool", "user", "assistant"]);

    // A client that sends it once more is told what became of it.
    let items = transcript.items.len();
    let sent = h.queue(&session.id, "and the tests", QUEUED).await.unwrap();
    assert!(
        matches!(&sent, Sent::Said(item) if matches!(&item.body, ChatItemBody::User { text, .. } if text == "and the tests")),
        "{sent:?}"
    );
    let transcript = h.agents.chat.transcript(&session.id).unwrap();
    assert_eq!(transcript.items.len(), items);
    assert_eq!(transcript.session.status, ChatStatus::Done);
}

#[tokio::test]
async fn a_queued_message_with_no_turn_running_is_sent_at_once() {
    let h = Harness::new();
    let session = h.start(Some("hello")).await;
    h.until_status(&session.id, ChatStatus::Done).await;
    let sent = h.queue(&session.id, "hello again", QUEUED).await.unwrap();
    assert!(matches!(sent, Sent::Said(_)), "{sent:?}");
    let transcript = h
        .until(&session.id, |transcript| results(transcript) == 2)
        .await;
    assert_eq!(
        said_as(&transcript),
        vec![("hello", None), ("hello again", Some(QUEUED))]
    );
    let bad = h.queue(&session.id, "hello", "not-a-uuid").await;
    assert!(matches!(bad, Err(Error::Invalid(_))), "{bad:?}");
}

#[tokio::test]
async fn a_message_the_agent_holds_can_be_taken_back() {
    let h = Harness::new();
    let session = h.working_slowly("work slowly").await;
    h.queue(&session.id, "one", QUEUED).await.unwrap();
    h.queue(&session.id, "two", QUEUED_NEXT).await.unwrap();

    h.agents.chat.withdraw(&session.id, QUEUED).await.unwrap();
    let gone = h.agents.chat.withdraw(&session.id, QUEUED).await;
    assert!(matches!(gone, Err(Error::NotFound(_))), "{gone:?}");

    h.nudge(&session.id);
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(
        said_as(&transcript),
        vec![("work slowly", None), ("two", Some(QUEUED_NEXT))]
    );
    assert_eq!(texts(&transcript), vec!["Took 1"]);
    // Read, it cannot be taken back.
    let read = h.agents.chat.withdraw(&session.id, QUEUED_NEXT).await;
    assert!(
        matches!(&read, Err(Error::Invalid(message)) if message.contains("read this message")),
        "{read:?}"
    );
}

#[tokio::test]
async fn stopping_the_turn_takes_back_what_the_agent_holds() {
    let h = Harness::new();
    let session = h.working_slowly("work slowly").await;
    h.queue(&session.id, "one", QUEUED).await.unwrap();
    h.agents.chat.interrupt(&session.id).unwrap();
    // The chat rests: no answer is owed to a message that was taken back.
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(said_as(&transcript), vec![("work slowly", None)]);
    assert_eq!(results(&transcript), 1);
    // The client still has it in its queue, and sends it when told to.
    let sent = h.queue(&session.id, "hello", QUEUED).await.unwrap();
    assert!(matches!(sent, Sent::Said(_)), "{sent:?}");
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Hello"]);
}

#[tokio::test]
async fn a_held_message_the_turn_did_not_read_is_a_turn_of_its_own() {
    let h = Harness::new();
    let session = h.working_slowly("work slowly, then stop").await;
    h.queue(&session.id, "one", QUEUED).await.unwrap();
    h.nudge(&session.id);
    // The first turn ends, and the chat works on: the message is owed one.
    let transcript = h.until_status(&session.id, ChatStatus::Done).await;
    assert_eq!(texts(&transcript), vec!["Worked", "Then took 1"]);
    assert_eq!(results(&transcript), 2);
    assert_eq!(
        said_as(&transcript),
        vec![("work slowly, then stop", None), ("one", Some(QUEUED))]
    );
    let order: Vec<&str> = transcript
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ChatItemBody::User { text, .. } | ChatItemBody::Assistant { text, .. } => {
                Some(text.as_str())
            }
            _ => None,
        })
        .collect();
    assert_eq!(
        order,
        vec!["work slowly, then stop", "Worked", "one", "Then took 1"]
    );
}

#[tokio::test]
async fn a_chat_rests_when_a_message_is_given_back_after_the_turns_end() {
    let h = Harness::new();
    let session = h.working_slowly("work slowly to answer").await;
    h.queue(&session.id, "one", QUEUED).await.unwrap();
    h.agents.chat.interrupt(&session.id).unwrap();
    // The turn's end came first, and the chat worked on for the message.
    let transcript = h.until_status(&session.id, ChatStatus::Idle).await;
    assert_eq!(said_as(&transcript), vec![("work slowly to answer", None)]);
    assert_eq!(results(&transcript), 1);
}
