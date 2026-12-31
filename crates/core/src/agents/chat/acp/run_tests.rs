//! Whole chats, with a script in the place of agy.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use super::super::{builtin_adapters, ChatAdapter, ChatCodec, Service};
use super::{AcpCodec, AntigravityAdapter};
use crate::agents::runner::{CommandRunner, Limits};
use crate::agents::testing::FakeRunner;
use crate::{Context, EventBus};
use tokio::sync::Notify;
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
        *nobody*) printf '%s\n' "{\"jsonrpc\":\"2.0\",\"id\":$id,\"error\":{\"code\":-32000,\"message\":\"x\"}}" ;;
        *forbidden*) answer '{"stopReason":"refusal"}' "$id" ;;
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

    fn limits_after(&self, error: &str) -> bool {
        AntigravityAdapter.limits_after(error)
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
    events: EventBus,
    tmp: tempfile::TempDir,
}

impl Bench {
    fn at(tmp: tempfile::TempDir) -> Self {
        let runner = FakeRunner::default()
            .at("agy", "/bin/sh")
            .printing("agy", super::usage::USAGE);
        Self::with(tmp, Arc::new(runner))
    }

    fn with(tmp: tempfile::TempDir, runner: Arc<dyn CommandRunner>) -> Self {
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let mut adapters: HashMap<String, Arc<dyn ChatAdapter>> = HashMap::new();
        adapters.insert("agy".into(), Arc::new(Scripted));
        Self {
            events: ctx.events.clone(),
            chat: Service::new(ctx, runner, adapters),
            tmp,
        }
    }

    async fn start(prompt: &str) -> (Self, String) {
        Self::start_in(prompt, None).await
    }

    async fn start_in(prompt: &str, mode: Option<ChatMode>) -> (Self, String) {
        let bench = Self::at(tempfile::tempdir().unwrap());
        let id = bench.begin(prompt, mode).await;
        (bench, id)
    }

    async fn begin(&self, prompt: &str, mode: Option<ChatMode>) -> String {
        let request = StartChat {
            provider: "agy".into(),
            worktree: self.tmp.path().to_str().unwrap().into(),
            prompt: Some(prompt.into()),
            mode,
            ..StartChat::default()
        };
        self.chat.start(request).await.unwrap().id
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

/// Counts how often the command is run, and answers when it is let go.
#[derive(Default)]
struct Slow {
    runs: AtomicUsize,
    go: Notify,
}

#[async_trait::async_trait]
impl CommandRunner for Slow {
    fn locate(&self, program: &str) -> Option<PathBuf> {
        (program == "agy").then(|| "/bin/sh".into())
    }
    async fn first_line(&self, _: &Path, _: &[String]) -> Option<String> {
        None
    }
    async fn exit_code(&self, _: &Path, _: &[String]) -> Option<i32> {
        None
    }
    async fn stdout(&self, _: &Path, _: &[String], _: &Path, _: Limits) -> Option<Vec<u8>> {
        self.runs.fetch_add(1, Ordering::SeqCst);
        self.go.notified().await;
        Some(super::usage::USAGE.as_bytes().to_vec())
    }
    async fn ask(
        &self,
        _: &Path,
        _: &[String],
        _: &Path,
        _: &str,
        _: &(dyn Fn(&str) -> bool + Send + Sync),
        _: Limits,
    ) -> Option<String> {
        None
    }
    fn knows_flag(&self, _: &Path, _: &str) -> bool {
        true
    }
}

#[tokio::test]
async fn a_chat_removed_while_the_limits_are_read_stays_gone() {
    let runner = Arc::new(Slow::default());
    let bench = Bench::with(tempfile::tempdir().unwrap(), runner.clone());
    let mut events = bench.events.subscribe();
    let id = bench.begin("Go", None).await;
    while runner.runs.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    bench.chat.remove(&id).await.unwrap();
    runner.go.notify_one();
    tokio::time::sleep(Duration::from_millis(200)).await;
    let mut kinds = Vec::new();
    while let Ok(event) = events.try_recv() {
        kinds.push(event.kind);
    }
    assert_eq!(
        kinds.last().map(|kind| &**kind),
        Some("removed"),
        "{kinds:?}"
    );
}

#[tokio::test]
async fn the_limits_are_read_after_a_refused_turn_but_not_signed_out() {
    let runner = Arc::new(Slow::default());
    let bench = Bench::with(tempfile::tempdir().unwrap(), runner.clone());
    let id = bench.begin("nobody", None).await;
    bench.until(&id, is(ChatStatus::Failed)).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(runner.runs.load(Ordering::SeqCst), 0);
    // A limit may have refused it.
    bench.begin("forbidden", None).await;
    while runner.runs.load(Ordering::SeqCst) == 0 {
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}
