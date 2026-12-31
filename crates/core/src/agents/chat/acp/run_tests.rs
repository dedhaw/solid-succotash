//! Whole chats, with a script in the place of agy.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use super::super::{builtin_adapters, ChatAdapter, ChatCodec, Service};
use super::{AcpCodec, AntigravityAdapter};
use crate::agents::testing::FakeRunner;
use crate::{Context, EventBus};
use workspace_protocol::agents::{
    AnswerPermission, ChatItem, ChatItemBody, ChatMode, ChatStatus, ChatTranscript,
    PermissionDecision, RateLimit, StartChat, ToolStatus,
};

struct Scripted;

/// Speaks as `agy acp` 1.6.7 does, and writes down what it was sent.
const SCRIPT: &str = r#"
S=5146
say() { printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/update\",\"params\":{\"sessionId\":\"$S\",\"update\":$1}}"; }
answer() { printf '%s\n' "{\"jsonrpc\":\"2.0\",\"result\":$1,\"id\":$2}"; }
CALL='"toolCallId":"c","name":"run_command","kind":"execute","title":"make","rawInput":{"CommandLine":"make"}'
OPTIONS='[{"optionId":"allow","name":"Allow","kind":"allow_once"},{"optionId":"deny","name":"Deny","kind":"reject_once"}]'
while IFS= read -r line; do
  printf '%s\n' "$line" >> sent
  id=$(printf '%s' "$line" | sed 's/.*"id":\([0-9]*\).*/\1/')
  case "$line" in
    *'"method":"initialize"'*) answer '{"protocolVersion":1}' "$id" ;;
    *'"method":"session/new"'* | *'"method":"session/resume"'*)
      answer "{\"sessionId\":\"$S\",\"modes\":{\"currentModeId\":\"default\"},\"models\":{\"currentModelId\":\"gemini-low\"}}" "$id" ;;
    *'"method":"session/prompt"'*)
      turn=$id
      case "$line" in
        *crash*) exit 3 ;;
        *wait*) say "{\"sessionUpdate\":\"tool_call\",\"status\":\"in_progress\",$CALL}" ;;
        *ask*)
          say "{\"sessionUpdate\":\"tool_call\",\"status\":\"in_progress\",$CALL}"
          printf '%s\n' "{\"jsonrpc\":\"2.0\",\"method\":\"session/request_permission\",\"params\":{\"sessionId\":\"$S\",\"toolCall\":{\"sessionUpdate\":\"tool_call\",\"status\":\"pending\",$CALL},\"options\":$OPTIONS},\"id\":\"1\"}" ;;
        *)
          say '{"sessionUpdate":"agent_message_chunk","messageId":"s","content":{"type":"text","text":"Do"}}'
          say '{"sessionUpdate":"agent_message_chunk","messageId":"s","content":{"type":"text","text":"ne"}}'
          answer '{"stopReason":"end_turn"}' "$turn" ;;
      esac ;;
    *'"method":"session/set_mode"'*) answer '{}' "$id" ;;
    *'"method":"session/cancel"'*)
      say "{\"sessionUpdate\":\"tool_call_update\",\"status\":\"failed\",$CALL}"
      answer '{"stopReason":"cancelled"}' "$turn" ;;
    *'"optionId":"allow"'*)
      say "{\"sessionUpdate\":\"tool_call_update\",\"status\":\"completed\",$CALL}"
      answer '{"stopReason":"end_turn"}' "$turn" ;;
    *'"optionId":"deny"'*)
      say "{\"sessionUpdate\":\"tool_call_update\",\"status\":\"failed\",$CALL}"
      answer '{"stopReason":"end_turn"}' "$turn" ;;
  esac
done
"#;

impl ChatAdapter for Scripted {
    fn args(&self) -> Vec<String> {
        vec!["-c".into(), SCRIPT.into()]
    }

    fn resume_args(&self, session_id: &str) -> Option<Vec<String>> {
        AntigravityAdapter.resume_args(session_id)
    }

    fn default_mode(&self) -> Option<ChatMode> {
        AntigravityAdapter.default_mode()
    }

    fn modes(&self) -> &'static [ChatMode] {
        AntigravityAdapter.modes()
    }

    fn limits_args(&self) -> Option<Vec<String>> {
        AntigravityAdapter.limits_args()
    }

    fn limits(&self, output: &[u8], model: Option<&str>) -> Vec<RateLimit> {
        AntigravityAdapter.limits(output, model)
    }

    fn told_in_conversation(&self) -> bool {
        AntigravityAdapter.told_in_conversation()
    }

    /// Not the adapter's: that one reads the settings of whoever runs this.
    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        Box::new(AcpCodec::new("Antigravity", worktree))
    }
}

struct Bench {
    chat: Service,
    tmp: tempfile::TempDir,
}

impl Bench {
    fn at(tmp: tempfile::TempDir) -> Self {
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let mut adapters: HashMap<String, Arc<dyn ChatAdapter>> = HashMap::new();
        adapters.insert("agy".into(), Arc::new(Scripted));
        let runner = Arc::new(
            FakeRunner::default()
                .at("agy", "/bin/sh")
                .printing("agy", super::usage::USAGE),
        );
        Self {
            chat: Service::new(ctx, runner, adapters),
            tmp,
        }
    }

    async fn start(prompt: &str) -> (Self, String) {
        Self::start_in(prompt, None).await
    }

    async fn start_in(prompt: &str, mode: Option<ChatMode>) -> (Self, String) {
        let bench = Self::at(tempfile::tempdir().unwrap());
        let request = StartChat {
            provider: "agy".into(),
            worktree: bench.tmp.path().to_str().unwrap().into(),
            prompt: Some(prompt.into()),
            mode,
            ..StartChat::default()
        };
        let id = bench.chat.start(request).await.unwrap().id;
        (bench, id)
    }

    async fn until(&self, id: &str, done: impl Fn(&ChatTranscript) -> bool) -> ChatTranscript {
        for _ in 0..500 {
            let transcript = self.chat.transcript(id).unwrap();
            if done(&transcript) {
                return transcript;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        panic!("{:?}", self.chat.transcript(id));
    }

    fn sent(&self) -> String {
        std::fs::read_to_string(self.tmp.path().join("sent")).unwrap()
    }
}

fn is(status: ChatStatus) -> impl Fn(&ChatTranscript) -> bool {
    move |transcript| transcript.session.status == status
}

fn tool(transcript: &ChatTranscript) -> Option<ToolStatus> {
    let status = |item: &ChatItem| match item.body {
        ChatItemBody::Tool { status, .. } => Some(status),
        _ => None,
    };
    transcript.items.iter().find_map(status)
}

fn answers(transcript: &ChatTranscript) -> usize {
    let done = |item: &&ChatItem| matches!(&item.body, ChatItemBody::Assistant { text, streaming: false, .. } if text == "Done");
    transcript.items.iter().filter(done).count()
}

#[test]
fn antigravity_is_offered_as_a_chat() {
    let adapters = builtin_adapters();
    assert_eq!(adapters["agy"].args(), ["acp"]);
    assert!(adapters["agy"].takes_images());
}

#[tokio::test]
async fn it_has_no_mode_that_acts_by_itself() {
    // The app's usual mode, which agy does not have.
    let (bench, id) = Bench::start_in("hello", Some(ChatMode::Auto)).await;
    let transcript = bench.until(&id, is(ChatStatus::Done)).await;
    assert_eq!(transcript.session.mode, Some(ChatMode::Ask));
    assert!(bench.chat.set_mode(&id, ChatMode::Auto).is_err());
    let session = bench.chat.set_mode(&id, ChatMode::Plan).unwrap();
    assert_eq!(session.mode, Some(ChatMode::Plan));
    for _ in 0..500 {
        if bench.sent().contains(r#""modeId":"plan""#) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("{}", bench.sent());
}

#[tokio::test]
async fn it_answers_and_goes_on_after_a_restart() {
    let (bench, id) = Bench::start("hello").await;
    let done = is(ChatStatus::Done);
    bench.until(&id, |now| done(now) && answers(now) == 1).await;
    bench.chat.shutdown();
    let bench = Bench::at(bench.tmp);
    bench.chat.send(&id, "again").await.unwrap();
    bench.until(&id, |now| done(now) && answers(now) == 2).await;
    let sent = bench.sent();
    let resumed = sent.lines().find(|line| line.contains("session/resume"));
    assert!(resumed.unwrap().contains(r#""sessionId":"5146""#));
}

#[tokio::test]
async fn a_command_runs_only_when_the_person_allows_it() {
    for (decision, outcome, answer) in [
        (PermissionDecision::Allow, ToolStatus::Done, "allow"),
        (PermissionDecision::Deny, ToolStatus::Denied, "deny"),
    ] {
        let (bench, id) = Bench::start("ask").await;
        let transcript = bench.until(&id, is(ChatStatus::Needs)).await;
        assert_eq!(tool(&transcript), Some(ToolStatus::Running));
        assert!(!bench.sent().contains("optionId"));
        let request = transcript.session.pending[0].request_id.clone();
        let answered = AnswerPermission {
            decision,
            message: None,
            suggestion: None,
        };
        bench.chat.answer(&id, &request, answered).unwrap();
        let transcript = bench.until(&id, is(ChatStatus::Done)).await;
        assert_eq!(tool(&transcript), Some(outcome));
        let line = format!(r#""optionId":"{answer}""#);
        assert!(bench.sent().contains(&line));
    }
}

#[tokio::test]
async fn an_interrupt_ends_the_turn_and_the_chat_goes_on() {
    let (bench, id) = Bench::start("wait").await;
    bench.until(&id, |now| tool(now).is_some()).await;
    bench.chat.interrupt(&id).unwrap();
    let transcript = bench.until(&id, is(ChatStatus::Idle)).await;
    assert_eq!(tool(&transcript), Some(ToolStatus::Stopped));
    bench.chat.send(&id, "hello").await.unwrap();
    bench.until(&id, |now| answers(now) == 1).await;
}

#[tokio::test]
async fn a_crash_ends_the_chat_as_failed() {
    let (bench, id) = Bench::start("crash").await;
    bench.until(&id, is(ChatStatus::Failed)).await;
}

#[tokio::test]
async fn the_accounts_limits_are_there_after_a_turn() {
    let (bench, id) = Bench::start("Go").await;
    let chat = bench
        .until(&id, |chat| !chat.session.limits.is_empty())
        .await;
    let limits = &chat.session.limits;
    let windows: Vec<_> = limits.iter().map(|limit| limit.window.as_str()).collect();
    assert_eq!(windows, ["seven_day", "five_hour"]);
    assert_eq!(limits[1].status, "allowed_warning");
}
