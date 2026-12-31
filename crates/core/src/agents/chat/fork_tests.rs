//! Copying chats, against a fake CLI that really has a memory: it keeps each
//! conversation in a file, copies it when asked to as Claude Code does, and
//! answers every message with all that was said to it so far.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use workspace_protocol::agents::{
    ChatItemBody, ChatMode, ChatSession, ChatStatus, ChatTranscript, LimitStop, StartChat,
    ToolStatus,
};

use super::claude::ClaudeAdapter;
use super::codex::CodexAdapter;
use super::fork::{title_of_copy, Lineage, Point};
use super::{ChatAdapter, ChatCodec, TOPIC};
use crate::agents::testing::{FakeRunner, FakeSpawner};
use crate::agents::Service;
use crate::{Context, Error, EventBus};

/// Conversations are files `.talk-<id>` in the worktree, a line a message:
/// its id, then its text. `.args` gets the arguments of every start.
///
/// | message | behaviour |
/// |---|---|
/// | `hang...` | waits for a line, then ends the turn as interrupted |
/// | `beside...` | starts a sub-agent in the background, then as any other |
/// | `/clear` | goes on in a new, empty conversation |
/// | any other | answers with every text so far, joined with `+` |
const SCRIPT: &str = r#"
PATH=/usr/bin:/bin
resume= at= fork= talk=
echo "$0 $*" >> .args
set -- "$0" "$@"
while [ $# -gt 0 ]; do
  case "$1" in
    --resume) resume=$2; shift ;;
    --resume-session-at) at=$2; shift ;;
    --fork-session) fork=1 ;;
  esac
  shift
done
n=0
sid="talk-$$"
if [ -n "$resume" ]; then
  [ -f ".$resume" ] || { echo "No conversation found with session ID: $resume" >&2; exit 1; }
  if [ -n "$at" ]; then
    grep -q "^$at " ".$resume" || { echo "No message found with message.uuid of: $at" >&2; exit 1; }
    talk=$(sed "/^$at /q" ".$resume")
  else
    talk=$(cat ".$resume")
  fi
  if [ -n "$fork" ]; then printf '%s\n' "$talk" > ".$sid"; else sid=$resume; fi
else
  : > ".$sid"
fi
total=$(grep -c . ".$sid")
say() { printf '%s\n' "$1"; }
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*) ;;
    *) continue ;;
  esac
  text=$(printf '%s' "$line" | sed 's/.*"text":"//; s/".*//')
  case "$line" in *'"type":"image"'*) text="$text with a picture" ;; esac
  if [ "$text" = "/clear" ]; then
    n=$((n + 1)); sid="talk-$$-$n"; : > ".$sid"; total=0
    say "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"$sid\"}"
    say "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"total_cost_usd\":0,\"model_usage_since_last_result\":{}}"
    continue
  fi
  n=$((n + 1)); id="m$$-$n"
  printf '%s %s\n' "$id" "$text" >> ".$sid"
  say "{\"type\":\"system\",\"subtype\":\"init\",\"session_id\":\"$sid\"}"
  say '{"type":"system","subtype":"status","status":"requesting"}'
  case "$text" in
    hang*)
      say "{\"type\":\"assistant\",\"uuid\":\"$id\",\"parent_tool_use_id\":null,\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"t$id\",\"name\":\"Bash\",\"input\":{\"command\":\"sleep 9\"}}]}}"
      read -r line
      say '{"type":"result","subtype":"error_during_execution","is_error":true}'
      continue ;;
    beside*)
      say "{\"type\":\"assistant\",\"uuid\":\"$id\",\"parent_tool_use_id\":null,\"message\":{\"content\":[{\"type\":\"tool_use\",\"id\":\"a$id\",\"name\":\"Agent\",\"input\":{\"description\":\"Look\",\"prompt\":\"Look\",\"subagent_type\":\"Explore\",\"run_in_background\":true}}]}}"
      say "{\"type\":\"assistant\",\"uuid\":\"not-ours\",\"parent_tool_use_id\":\"a$id\",\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"Looking\"}]}}" ;;
  esac
  total=$((total + 1))
  heard=$(sed 's/^[^ ]* //' ".$sid" | paste -s -d + -)
  say "{\"type\":\"assistant\",\"uuid\":\"$id\",\"parent_tool_use_id\":null,\"message\":{\"content\":[{\"type\":\"text\",\"text\":\"$heard\"}]}}"
  say "{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false,\"total_cost_usd\":$total,\"model_usage_since_last_result\":{\"m\":{\"costUSD\":1}}}"
done
"#;

struct Memory;

impl ChatAdapter for Memory {
    fn args(&self) -> Vec<String> {
        vec!["-c".into(), SCRIPT.into()]
    }
    fn resume_args(&self, session_id: &str) -> Option<Vec<String>> {
        ClaudeAdapter.resume_args(session_id)
    }
    fn fork_args(&self, session_id: &str, at: Option<&str>) -> Option<Vec<String>> {
        ClaudeAdapter.fork_args(session_id, at)
    }
    fn takes_images(&self) -> bool {
        true
    }
    fn default_mode(&self) -> Option<ChatMode> {
        ClaudeAdapter.default_mode()
    }
    fn mode_args(&self, mode: ChatMode) -> Vec<String> {
        ClaudeAdapter.mode_args(mode)
    }
    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        ClaudeAdapter.codec(worktree)
    }
}

/// The same CLI, of a provider that cannot copy a conversation.
struct NoCopies;

impl ChatAdapter for NoCopies {
    fn args(&self) -> Vec<String> {
        Memory.args()
    }
    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        Memory.codec(worktree)
    }
}

struct Harness {
    agents: Service,
    bus: EventBus,
    tmp: Arc<tempfile::TempDir>,
}

impl Harness {
    fn new() -> Self {
        Self::with(Arc::new(tempfile::tempdir().unwrap()), Arc::new(Memory))
    }

    fn with(tmp: Arc<tempfile::TempDir>, adapter: Arc<dyn ChatAdapter>) -> Self {
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let bus = ctx.events.clone();
        let runner = FakeRunner::default()
            .with("claude", Some("claude 1.0.0"), Some(0))
            .at("claude", "/bin/sh");
        let adapters = HashMap::from([("claude".to_string(), adapter)]);
        let agents = Service::with_chat_adapters(
            ctx,
            Arc::new(FakeSpawner::default()),
            Arc::new(runner),
            adapters,
        );
        Self { agents, bus, tmp }
    }

    /// The daemon goes and comes back.
    fn restart(self) -> Self {
        self.agents.chat.shutdown();
        let tmp = self.tmp.clone();
        drop(self);
        Self::with(tmp, Arc::new(Memory))
    }

    async fn start_as(&self, make_worktree: bool) -> ChatSession {
        let request = StartChat {
            provider: "claude".into(),
            worktree: self.root(),
            prompt: None,
            title: Some("Words".into()),
            mode: Some(ChatMode::Plan),
            model: Some("small".into()),
            make_worktree,
            ..StartChat::default()
        };
        self.agents.chat.start(request).await.unwrap()
    }

    fn root(&self) -> String {
        let root = self.tmp.path().canonicalize().unwrap();
        root.to_str().unwrap().to_string()
    }

    async fn until(&self, id: &str, wanted: impl Fn(&ChatTranscript) -> bool) -> ChatTranscript {
        for _ in 0..12_000 {
            let transcript = self.agents.chat.transcript(id).unwrap();
            if wanted(&transcript) {
                return transcript;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("{:#?}", self.agents.chat.transcript(id).unwrap());
    }

    /// Says `text` and returns the answer.
    async fn say(&self, id: &str, text: &str) -> String {
        let turns = |transcript: &ChatTranscript| {
            let ended = |body: &ChatItemBody| matches!(body, ChatItemBody::Result { .. });
            transcript.items.iter().filter(|i| ended(&i.body)).count()
        };
        let before = turns(&self.agents.chat.transcript(id).unwrap());
        self.agents.chat.send(id, text).await.unwrap();
        let after = self.until(id, |now| turns(now) > before).await;
        after
            .items
            .iter()
            .rev()
            .find_map(|item| match &item.body {
                ChatItemBody::Assistant { text, .. } => Some(text.clone()),
                _ => None,
            })
            .unwrap_or_default()
    }

    /// A chat that was told PLUM, then ROCKET.
    async fn two_words(&self) -> String {
        let id = self.start_as(false).await.id;
        assert_eq!(self.say(&id, "PLUM").await, "PLUM");
        assert_eq!(self.say(&id, "ROCKET").await, "PLUM+ROCKET");
        id
    }

    fn items(&self, id: &str) -> Vec<workspace_protocol::agents::ChatItem> {
        self.agents.chat.transcript(id).unwrap().items
    }

    /// Id of the user message `text`.
    fn message(&self, id: &str, text: &str) -> String {
        let said = |body: &ChatItemBody| matches!(body, ChatItemBody::User { text: said, .. } if said == text);
        let item = self.items(id).into_iter().find(|item| said(&item.body));
        item.unwrap().id
    }

    fn fork(&self, id: &str, before: Option<&str>) -> ChatSession {
        self.agents.chat.fork(id, before).unwrap()
    }

    fn refusal(&self, id: &str, before: Option<&str>) -> String {
        match self.agents.chat.fork(id, before) {
            Err(Error::Invalid(why)) | Err(Error::NotFound(why)) => why,
            other => panic!("{other:?}"),
        }
    }

    /// When the chat goes on by itself after a usage limit.
    fn continues_at(&self, id: &str) -> Option<u64> {
        let session = self.agents.chat.transcript(id).unwrap().session;
        session.limit_stop?.continues_at_ms
    }

    /// The arguments of each start of the CLI so far.
    fn starts(&self) -> Vec<String> {
        let args = std::fs::read_to_string(self.tmp.path().join(".args")).unwrap();
        args.lines().map(str::to_string).collect()
    }

    /// Changes the saved file of chat `id` while no daemon runs.
    fn edit_saved(&self, id: &str, change: impl Fn(&mut serde_json::Value)) {
        let path = self.tmp.path().join(format!("data/agents/chats/{id}.json"));
        let mut saved = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        change(&mut saved);
        std::fs::write(&path, serde_json::to_vec(&saved).unwrap()).unwrap();
    }
}

#[tokio::test]
async fn a_fork_knows_all_the_source_knew_and_then_each_goes_its_own_way() {
    let h = Harness::new();
    let source = h.two_words().await;
    let before = h.agents.chat.transcript(&source).unwrap();
    let mut events = h.bus.subscribe();

    let fork = h.fork(&source, None);
    assert_ne!(fork.id, source);
    assert_eq!(fork.title, "Words (copy)");
    assert_eq!(fork.status, ChatStatus::Idle);
    assert!(!fork.running && fork.resumable && fork.can_fork);
    assert_eq!(fork.mode, Some(ChatMode::Plan));
    assert_eq!(fork.requested_model.as_deref(), Some("small"));
    assert_eq!(fork.worktree, before.session.worktree);
    assert_eq!(fork.home, before.session.home);
    assert_eq!(fork.cost_usd, None);
    let from = fork.forked_from.clone().unwrap();
    assert_eq!((from.id.as_str(), from.title.as_str()), (&*source, "Words"));
    assert!(!from.rewound);
    assert_eq!(h.items(&fork.id), before.items);
    assert_eq!(h.agents.chat.sessions().len(), 2);
    let told = events.try_recv().unwrap();
    assert_eq!(
        (told.topic.as_str(), told.kind.as_str()),
        (TOPIC, "session")
    );
    assert_eq!(told.payload["id"], fork.id.as_str());
    assert_eq!(h.starts().len(), 1, "a copy starts no agent by itself");

    // What the source hears after the copy was made is not in the copy.
    assert_eq!(h.say(&source, "LEMON").await, "PLUM+ROCKET+LEMON");
    assert_eq!(h.say(&fork.id, "TIGER").await, "PLUM+ROCKET+TIGER");
    assert_eq!(h.say(&fork.id, "MANGO").await, "PLUM+ROCKET+TIGER+MANGO");
    assert_eq!(h.say(&source, "KIWI").await, "PLUM+ROCKET+LEMON+KIWI");
    assert_eq!(
        h.agents.chat.transcript(&source).unwrap().items[..before.items.len()],
        before.items[..]
    );
}

#[tokio::test]
async fn a_rewind_knows_only_what_came_before_the_message() {
    let h = Harness::new();
    let source = h.two_words().await;
    let whole = h.items(&source);
    let second = h.message(&source, "ROCKET");

    let back = h.fork(&source, Some(&second));
    assert_eq!(back.title, "Words (rewound)");
    assert!(back.forked_from.as_ref().unwrap().rewound);
    let cut = whole.iter().position(|item| item.id == second).unwrap();
    assert_eq!(h.items(&back.id), whole[..cut]);
    assert_eq!(h.say(&back.id, "TIGER").await, "PLUM+TIGER");
    assert_eq!(h.say(&source, "LEMON").await, "PLUM+ROCKET+LEMON");

    // A copy can be copied, at a message it got from the source too.
    let first = h.message(&back.id, "TIGER");
    let again = h.fork(&back.id, Some(&first));
    assert_eq!(again.title, "Words (rewound 2)");
    assert_eq!(h.say(&again.id, "KIWI").await, "PLUM+KIWI");
}

#[tokio::test]
async fn a_rewind_to_the_first_message_is_an_empty_chat() {
    let h = Harness::new();
    let source = h.two_words().await;
    let first = h.message(&source, "PLUM");
    assert_eq!(
        h.agents
            .chat
            .transcript(&source)
            .unwrap()
            .session
            .rewindable_from,
        Some(first.clone())
    );
    let back = h.fork(&source, Some(&first));
    assert!(h.items(&back.id).is_empty());
    assert!(back.resumable && back.rewindable_from.is_none());
    assert_eq!(h.say(&back.id, "KIWI").await, "KIWI");
    let last = h.starts().pop().unwrap();
    assert!(!last.contains("--resume"), "{last}");
}

#[tokio::test]
async fn a_copy_not_yet_spoken_to_survives_a_restart_and_two_copies_do_not_mix() {
    let h = Harness::new();
    let source = h.two_words().await;
    let second = h.message(&source, "ROCKET");
    let whole = h.fork(&source, None).id;
    let back = h.fork(&source, Some(&second)).id;
    let copy_of_copy = h.fork(&whole, None);
    assert_eq!(copy_of_copy.title, "Words (copy 2)");

    // Nor does the time of idle agents change it.
    let much_later = crate::agents::now_ms() + 24 * 60 * 60 * 1000;
    let begins = |h: &Harness| {
        let entry = h.agents.chat.entry(&whole).unwrap();
        let state = entry.state.lock().unwrap();
        (state.lineage.clone(), state.session.clone())
    };
    let before = begins(&h);
    assert!(before.0.start.is_some());
    assert_eq!(h.agents.chat.put_idle_to_sleep(much_later), 1);
    h.until(&source, |now| now.session.asleep).await;
    assert_eq!(begins(&h), before);

    let h = h.restart();
    let after = begins(&h);
    assert_eq!(after.0, before.0);
    assert!(!after.1.running && !after.1.asleep && after.1.resumable);
    assert_eq!(h.say(&source, "LEMON").await, "PLUM+ROCKET+LEMON");
    assert_eq!(h.say(&back, "TIGER").await, "PLUM+TIGER");
    assert_eq!(h.say(&whole, "MANGO").await, "PLUM+ROCKET+MANGO");
    assert_eq!(h.say(&copy_of_copy.id, "KIWI").await, "PLUM+ROCKET+KIWI");

    // Only the first start is a copy: from then on each has its own.
    let h = h.restart();
    assert_eq!(h.say(&back, "PEAR").await, "PLUM+TIGER+PEAR");
    h.agents.chat.stop(&whole).await.unwrap();
    assert_eq!(h.say(&whole, "FIG").await, "PLUM+ROCKET+MANGO+FIG");
    let last = h.starts().pop().unwrap();
    assert!(!last.contains("--fork-session"), "{last}");
}

#[tokio::test]
async fn a_copy_can_be_sent_pictures_first_and_keeps_those_it_shows() {
    let h = Harness::new();
    let file = h.tmp.path().join("shot.png");
    let mut png = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
    png.extend([0, 0, 0, 4, 0, 0, 0, 3, 8, 2, 0, 0, 0]);
    std::fs::write(&file, png).unwrap();
    let id = h.start_as(false).await.id;
    h.say(&id, "PLUM").await;

    // The first message of a copy, which starts its agent, has a picture.
    let picture = |path: &str| {
        vec![workspace_protocol::agents::ChatImageRef {
            path: path.into(),
            name: None,
        }]
    };
    let fork = h.fork(&id, None).id;
    let images = picture(file.to_str().unwrap());
    let chat = &h.agents.chat;
    chat.send_with(&fork, "LOOK", &images).await.unwrap();
    let heard = |body: &ChatItemBody| matches!(body, ChatItemBody::Assistant { text, .. } if text == "PLUM+LOOK with a picture");
    h.until(&fork, |now| {
        now.session.status == ChatStatus::Done && now.items.iter().any(|item| heard(&item.body))
    })
    .await;

    // A copy of that one shows the picture when its source has gone.
    let again = h.fork(&fork, None).id;
    chat.remove(&fork).await.unwrap();
    let kept = h
        .items(&again)
        .into_iter()
        .find_map(|item| match item.body {
            ChatItemBody::User { images, .. } if !images.is_empty() => Some(images[0].path.clone()),
            _ => None,
        });
    assert!(std::path::Path::new(&kept.unwrap()).exists());
}

#[tokio::test]
async fn while_a_turn_runs_a_fork_has_what_came_before_it() {
    let h = Harness::new();
    let id = h.start_as(false).await.id;
    assert!(h.refusal(&id, None).contains("nothing to copy yet"));
    h.agents.chat.send(&id, "hang first").await.unwrap();
    assert!(h.refusal(&id, None).contains("first turn"));
    h.agents.chat.interrupt(&id).unwrap();
    h.until(&id, |now| now.session.status == ChatStatus::Idle)
        .await;
    // What was cut short is part of the conversation.
    assert_eq!(h.say(&id, "PLUM").await, "hang first+PLUM");

    h.agents.chat.send(&id, "hang again").await.unwrap();
    h.until(&id, |now| {
        matches!(now.items.last().unwrap().body, ChatItemBody::Tool { .. })
    })
    .await;
    let fork = h.fork(&id, None);
    let mut items = h.items(&fork.id);
    let last = items.pop().unwrap();
    assert!(
        matches!(&last.body, ChatItemBody::Notice { text, .. } if text.contains("not in this copy"))
    );
    let settled = items.pop().unwrap();
    assert!(matches!(
        settled.body,
        ChatItemBody::Result { ok: true, .. }
    ));
    let back = h.fork(&id, Some(&h.message(&id, "PLUM")));
    assert_eq!(h.say(&fork.id, "KIWI").await, "hang first+PLUM+KIWI");
    assert_eq!(h.say(&back.id, "KIWI").await, "hang first+KIWI");
    let source = h.agents.chat.transcript(&id).unwrap().session;
    assert_eq!(source.status, ChatStatus::Working, "it was left alone");
}

#[tokio::test]
async fn a_sub_agent_that_still_runs_stays_with_the_source() {
    let h = Harness::new();
    let id = h.start_as(false).await.id;
    h.say(&id, "beside").await;
    let fork = h.fork(&id, None);
    assert_eq!(fork.subagents[0].status, ToolStatus::Stopped);
    let source = h.agents.chat.transcript(&id).unwrap().session;
    assert_eq!(source.subagents[0].status, ToolStatus::Running);
    let heard = h.say(&fork.id, "PLUM").await;
    assert!(heard.starts_with("beside+PLUM"), "{heard}");
    assert!(heard.contains("report to the other one"), "{heard}");
    let shown = h.message(&fork.id, "PLUM");
    // The sub-agent's own words were no place to go back to.
    let back = h.fork(&fork.id, Some(&shown));
    assert!(h.say(&back.id, "KIWI").await.starts_with("beside+KIWI"));
}

#[tokio::test]
async fn a_copy_is_told_of_the_shell_commands_its_conversation_does_not_know() {
    let h = Harness::new();
    let id = h.start_as(false).await.id;
    let ended = |now: &ChatTranscript| {
        let running = ToolStatus::Running;
        !now.items.iter().any(
            |item| matches!(&item.body, ChatItemBody::Shell { status, .. } if *status == running),
        )
    };
    let to_tell = |id: &str| {
        let entry = h.agents.chat.entry(id).unwrap();
        let state = entry.state.lock().unwrap();
        state.shell.untold.context().unwrap_or_default()
    };
    h.say(&id, "PLUM").await;
    h.agents.chat.run_shell(&id, "echo mango").unwrap();
    h.until(&id, ended).await;
    h.say(&id, "ROCKET").await;
    h.agents.chat.run_shell(&id, "echo kiwi").unwrap();
    h.until(&id, ended).await;

    // The source's agent was told of the first one, and so was the copy's.
    let fork = h.fork(&id, None).id;
    assert!(to_tell(&fork).contains("kiwi") && !to_tell(&fork).contains("mango"));
    // Not in a conversation that ends before the message that told it.
    let back = h.fork(&id, Some(&h.message(&id, "ROCKET"))).id;
    assert!(to_tell(&back).contains("mango") && !to_tell(&back).contains("kiwi"));
    h.say(&back, "FIG").await;
    assert_eq!(to_tell(&back), "");
    assert!(
        to_tell(&id).contains("kiwi"),
        "the source still has its own"
    );

    // One that runs is the source's, and goes on there.
    let item = h.agents.chat.run_shell(&id, "sleep 600").unwrap();
    let fork = h.fork(&id, None).id;
    assert!(h.items(&fork).iter().any(|copied| copied.id == item.id));
    assert!(ended(&h.agents.chat.transcript(&fork).unwrap()));
    assert!(!to_tell(&fork).contains("sleep 600"));
    assert!(!ended(&h.agents.chat.transcript(&id).unwrap()));
    h.agents.chat.stop_shell(&id, &item.id).unwrap();
}

#[tokio::test]
async fn a_note_the_source_was_not_told_yet_goes_with_the_copy() {
    let h = Harness::new();
    let id = h.start_as(true).await.id;
    let heard = h.say(&id, "PLUM").await;
    assert!(heard.contains("has no worktree yet"), "{heard}");
    // The first message told it; a copy from before must be told again.
    let back = h.fork(&id, Some(&h.message(&id, "PLUM")));
    assert!(back.awaiting_worktree);
    assert!(h
        .say(&back.id, "KIWI")
        .await
        .contains("has no worktree yet"));

    let made = std::path::Path::new(&h.root()).join("made");
    std::fs::create_dir(&made).unwrap();
    let made = made.to_str().unwrap();
    h.agents.chat.adopt(&id, made).unwrap();
    let fork = h.fork(&id, None);
    assert_eq!(fork.home, made);
    assert!(fork.spawned.is_empty(), "the source has it");
    assert!(h
        .say(&fork.id, "FIG")
        .await
        .contains("now has its own worktree"));
    let back = h.fork(&id, Some(&h.message(&id, "PLUM")));
    let heard = h.say(&back.id, "PEAR").await;
    assert!(
        heard.starts_with("PEAR") && heard.contains("now has its own worktree"),
        "{heard}"
    );
}

#[tokio::test]
async fn a_message_from_before_the_conversation_was_cleared_can_be_gone_back_to() {
    let h = Harness::new();
    let id = h.two_words().await;
    h.say(&id, "/clear").await;
    assert_eq!(h.say(&id, "FIG").await, "FIG");
    let clear = h.fork(&id, Some(&h.message(&id, "/clear")));
    assert_eq!(h.say(&clear.id, "KIWI").await, "PLUM+ROCKET+KIWI");
    let fresh = h.fork(&id, Some(&h.message(&id, "FIG")));
    assert_eq!(h.say(&fresh.id, "KIWI").await, "KIWI");
}

#[tokio::test]
async fn a_copy_costs_what_it_does_itself() {
    let h = Harness::new();
    let source = h.two_words().await;
    let fork = h.fork(&source, None).id;
    h.say(&fork, "KIWI").await;
    let cost = |id: &str| h.agents.chat.transcript(id).unwrap().session.cost_usd;
    // The CLI says 3: it counts on from the source's 2.
    assert_eq!((cost(&source), cost(&fork)), (Some(2.0), Some(1.0)));
    let h = h.restart();
    h.say(&fork, "FIG").await;
    let after = h.agents.chat.transcript(&fork).unwrap().session.cost_usd;
    assert_eq!(after, Some(2.0));

    // One that counts from nothing, or does not say what a turn cost.
    let copy = || Lineage {
        cost_unknown: true,
        ..Lineage::default()
    };
    let mut counts_anew = copy();
    assert_eq!(counts_anew.own_cost(0.5, Some(0.5)), 0.5);
    assert_eq!(counts_anew.own_cost(0.75, Some(0.25)), 0.75);
    assert_eq!(copy().own_cost(3.0, None), 3.0);
    let mut cleared = copy();
    assert_eq!(cleared.own_cost(3.0, Some(1.0)), 1.0);
    assert_eq!(cleared.own_cost(0.5, Some(0.5)), 0.5);
}

#[tokio::test]
async fn a_chat_saved_before_points_were_kept_can_be_forked_but_not_rewound() {
    let h = Harness::new();
    let id = h.two_words().await;
    h.agents.chat.stop(&id).await.unwrap();
    h.agents.chat.flush();
    h.agents.chat.shutdown();
    h.edit_saved(&id, |saved| {
        saved.as_object_mut().unwrap().remove("lineage").unwrap();
        let session = saved["session"].as_object_mut().unwrap();
        session.remove("can_fork");
        session.remove("rewindable_from");
    });
    let h = h.restart();
    let session = h.agents.chat.transcript(&id).unwrap().session;
    assert!(session.can_fork && session.rewindable_from.is_none());
    let old = h.message(&id, "ROCKET");
    assert!(h.refusal(&id, Some(&old)).contains("fork the whole chat"));

    // Where it ends is not known, so its copy is taken at once: the source
    // can go on before the copy is spoken to.
    let fork = h.fork(&id, None);
    assert!(fork.running);
    assert_eq!(fork.status, ChatStatus::Idle);
    // For the same reason it does not sleep before it has a conversation of
    // its own.
    let much_later = crate::agents::now_ms() + 24 * 60 * 60 * 1000;
    assert_eq!(h.agents.chat.put_idle_to_sleep(much_later), 0);
    for _ in 0..12_000 {
        let taken = std::fs::read_dir(h.tmp.path()).unwrap().flatten();
        let talks = |name: &str| name.starts_with(".talk-");
        if taken
            .filter(|f| talks(&f.file_name().to_string_lossy()))
            .count()
            == 2
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    assert_eq!(h.say(&id, "LEMON").await, "PLUM+ROCKET+LEMON");
    assert_eq!(h.say(&fork.id, "KIWI").await, "PLUM+ROCKET+KIWI");
    // From here on it can be rewound, to what was said since.
    assert_eq!(h.say(&id, "FIG").await, "PLUM+ROCKET+LEMON+FIG");
    let fig = h.message(&id, "FIG");
    let session = h.agents.chat.transcript(&id).unwrap().session;
    assert_eq!(session.rewindable_from, Some(fig.clone()));
    let back = h.fork(&id, Some(&fig));
    assert_eq!(h.say(&back.id, "PEAR").await, "PLUM+ROCKET+LEMON+PEAR");
}

#[tokio::test]
async fn a_chat_that_is_asleep_can_be_copied_and_goes_on_itself() {
    let h = Harness::new();
    let source = h.two_words().await;
    let much_later = crate::agents::now_ms() + 24 * 60 * 60 * 1000;
    assert_eq!(h.agents.chat.put_idle_to_sleep(much_later), 1);
    h.until(&source, |now| now.session.asleep).await;
    let rocket = h.message(&source, "ROCKET");

    let fork = h.fork(&source, None);
    let back = h.fork(&source, Some(&rocket));
    for copy in [&fork, &back] {
        // Never started, so not asleep either.
        assert!(!copy.running && !copy.asleep && copy.resumable);
    }
    assert_eq!(h.starts().len(), 1);
    assert_eq!(h.say(&source, "LEMON").await, "PLUM+ROCKET+LEMON");
    assert_eq!(h.say(&fork.id, "TIGER").await, "PLUM+ROCKET+TIGER");
    assert_eq!(h.say(&back.id, "MANGO").await, "PLUM+MANGO");
    // Where each message stood is still known after the sleep.
    let lemon = h.message(&source, "LEMON");
    let again = h.fork(&source, Some(&lemon)).id;
    assert_eq!(h.say(&again, "KIWI").await, "PLUM+ROCKET+KIWI");
}

#[tokio::test]
async fn a_copy_cut_off_before_its_first_turn_began_waits_for_the_message_again() {
    let h = Harness::new();
    let source = h.two_words().await;
    let fork = h.fork(&source, None).id;
    h.agents.chat.flush();
    h.agents.chat.shutdown();
    // As saved when the daemon went right after the message was sent.
    h.edit_saved(&fork, |saved| {
        saved["session"]["running"] = true.into();
        saved["session"]["status"] = "working".into();
    });
    let h = h.restart();
    let now = h.until(&fork, |now| !now.session.running).await;
    assert_eq!(now.session.status, ChatStatus::Idle);
    assert!(now.session.resumable, "{now:#?}");
    assert_eq!(h.say(&fork, "KIWI").await, "PLUM+ROCKET+KIWI");
}

#[tokio::test]
async fn a_copy_knows_where_the_transcripts_of_the_workflows_it_shows_are() {
    let harness = Harness::new();
    let id = harness.two_words().await;
    let (first, second) = (harness.message(&id, "PLUM"), harness.message(&id, "ROCKET"));
    let dirs = |id: &str| {
        let entry = harness.agents.chat.entry(id).unwrap();
        let dirs = entry.state.lock().unwrap().workflow_dirs.clone();
        dirs.into_keys().collect::<Vec<_>>()
    };
    {
        let entry = harness.agents.chat.entry(&id).unwrap();
        let mut state = entry.state.lock().unwrap();
        for item in [&first, &second] {
            state
                .workflow_dirs
                .insert(item.clone(), "/projects/wf".into());
        }
    }
    let whole = harness.fork(&id, None);
    assert_eq!(dirs(&whole.id), [first.clone(), second.clone()]);
    let rewound = harness.fork(&id, Some(&second));
    assert_eq!(dirs(&rewound.id), [first]);
}

#[tokio::test]
async fn what_cannot_be_copied_is_refused_with_the_reason() {
    let h = Harness::new();
    let id = h.two_words().await;
    assert!(h.refusal("nobody", None).contains("nobody"));
    assert!(h.refusal(&id, Some("i999")).contains("i999"));
    assert!(h.refusal(&id, Some("x")).contains("\"x\""));
    let answer = h.items(&id)[1].id.clone();
    assert!(h.refusal(&id, Some(&answer)).contains("message of yours"));

    // The CLI lost the conversation: the copy says so, the source is as it was.
    let fork = h.fork(&id, None).id;
    for file in std::fs::read_dir(h.tmp.path()).unwrap().flatten() {
        if file.file_name().to_string_lossy().starts_with(".talk-") {
            std::fs::remove_file(file.path()).unwrap();
        }
    }
    h.agents.chat.send(&fork, "KIWI").await.unwrap();
    let ended = h.until(&fork, |now| !now.session.running).await;
    assert_eq!(ended.session.status, ChatStatus::Failed);
    assert!(!ended.session.resumable);
    assert!(h
        .refusal(&fork, None)
        .contains("would not pick this conversation up"));
    assert!(h.agents.chat.transcript(&id).unwrap().session.running);

    let cannot = Harness::with(Arc::new(tempfile::tempdir().unwrap()), Arc::new(NoCopies));
    let id = cannot.two_words().await;
    let session = cannot.agents.chat.transcript(&id).unwrap().session;
    assert!(!session.can_fork && session.rewindable_from.is_none());
    assert!(cannot
        .refusal(&id, None)
        .contains("cannot copy a conversation"));
}

#[test]
fn a_copy_that_still_names_its_sources_conversation_has_none_of_its_own() {
    let start = Point {
        session: Some("theirs".into()),
        at: Some("m1".into()),
    };
    let mut copy = Lineage {
        tip: Some(start.clone()),
        start: Some(start.clone()),
        ..Lineage::default()
    };
    assert!(!copy.in_session("theirs", false));
    assert_eq!(copy.start, Some(start.clone()));
    assert!(copy.in_session("mine", false));
    assert_eq!((copy.start.clone(), copy.tip.clone()), (None, Some(start)));
    // An id that is not one never gets near a command line.
    copy.moved_to(Some("mine"), "--evil".into());
    assert_eq!(copy.tip.unwrap().at.as_deref(), Some("m1"));
}

#[test]
fn a_copys_title_is_marked_once_and_fits() {
    let title = |source: &str, rewound, taken: &[&str]| {
        let taken: Vec<String> = taken.iter().map(|title| title.to_string()).collect();
        title_of_copy(source, rewound, &taken)
    };
    assert_eq!(title("Fix it", false, &[]), "Fix it (copy)");
    let taken = ["Fix it (copy)", "Fix it (copy 2)"];
    assert_eq!(title("Fix it (copy)", false, &taken), "Fix it (copy 3)");
    assert_eq!(title("Fix it (copy 2)", true, &taken), "Fix it (rewound)");
    assert_eq!(title("Call f(copy)", false, &[]), "Call f(copy) (copy)");
    assert_eq!(
        title("Is it (copy that)", false, &[]),
        "Is it (copy that) (copy)"
    );
    let long = title(&"é".repeat(120), false, &[]);
    assert_eq!(long.chars().count(), 120);
    assert!(long.ends_with("… (copy)"));
}

#[tokio::test]
async fn a_copy_does_not_wait_for_a_limit_and_a_rewind_ends_the_wait() {
    let h = Harness::new();
    let source = h.two_words().await;
    let resets = super::now_ms() + 60 * 60 * 1000;
    {
        let entry = h.agents.chat.entry(&source).unwrap();
        let mut state = entry.state.lock().unwrap();
        state.session.continue_at_reset = true;
        state.session.limit_stop = Some(LimitStop {
            resets_at_ms: Some(resets),
            continues_at_ms: Some(resets),
        });
    }
    let fork = h.fork(&source, None);
    assert_eq!((fork.limit_stop, fork.continue_at_reset), (None, false));
    assert_eq!(h.continues_at(&source), Some(resets));
    // One that was refused changes nothing.
    h.refusal(&source, Some("i999"));
    assert_eq!(h.continues_at(&source), Some(resets));

    let back = h.fork(&source, Some(&h.message(&source, "ROCKET")));
    assert_eq!((back.limit_stop, back.continue_at_reset), (None, false));
    assert_eq!(h.continues_at(&source), None);
}

/// `codex app-server` with a memory: a file `.talk-<id>` for a conversation,
/// a line a turn. As 0.180.0 does, it copies a cut-off turn (`cut-…`) only
/// with a whole conversation, and refuses to copy up to one.
const CODEX: &str = r#"
PATH=/usr/bin:/bin
say() { printf '%s\n' "$1"; }
field() { printf '%s' "$line" | sed -n "s/.*\"$1\":\"\([^\"]*\)\".*/\1/p"; }
turn=0
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id":\([0-9]*\).*/\1/p')
  case "$line" in
    *'"method":"initialized"'*) ;;
    *'"method":"thread/start"'*)
      sid="t-$$"; : > ".talk-$sid"; say "{\"id\":$id,\"result\":{\"model\":\"m\",\"thread\":{\"id\":\"$sid\"}}}" ;;
    *'"method":"thread/resume"'*)
      sid=$(field threadId); say "{\"id\":$id,\"result\":{\"model\":\"m\",\"thread\":{\"id\":\"$sid\"}}}" ;;
    *'"method":"thread/fork"'*)
      from=$(field threadId); at=$(field lastTurnId); sid="t-$$"
      if [ -n "$at" ] && ! grep -q "^$at " ".talk-$from"; then
        say "{\"id\":$id,\"error\":{\"code\":-32600,\"message\":\"lastTurnId '$at' identifies an in-progress turn\"}}"; continue
      fi
      if [ -n "$at" ]; then sed "/^$at /q" ".talk-$from" > ".talk-$sid"; else cat ".talk-$from" > ".talk-$sid"; fi
      say "{\"id\":$id,\"result\":{\"model\":\"m\",\"thread\":{\"id\":\"$sid\"}}}" ;;
    *'"method":"turn/start"'*)
      say_mode=$(printf '%s' "$line" | sed -n 's/.*"mode":"\([a-z]*\)".*/\1/p')
      printf '%s\n' "${say_mode:-none}" >> .modes
      turn=$((turn + 1)); it="turn-$$-$turn"; text=$(field text)
      say "{\"id\":$id,\"result\":{\"turn\":{\"id\":\"$it\"}}}"
      say "{\"method\":\"turn/started\",\"params\":{\"threadId\":\"$sid\",\"turn\":{\"id\":\"$it\"}}}"
      case "$text" in hang*) printf 'cut-%s %s\n' "$it" "$text" >> ".talk-$sid"; continue ;; esac
      printf '%s %s\n' "$it" "$text" >> ".talk-$sid"
      heard=$(sed 's/^[^ ]* //' ".talk-$sid" | paste -s -d + -)
      say "{\"method\":\"item/completed\",\"params\":{\"threadId\":\"$sid\",\"item\":{\"type\":\"agentMessage\",\"id\":\"m-$it\",\"text\":\"$heard\"}}}"
      say "{\"method\":\"turn/completed\",\"params\":{\"threadId\":\"$sid\",\"turn\":{\"id\":\"$it\",\"status\":\"completed\"}}}" ;;
    *'"method":"skills/list"'*) say "{\"id\":$id,\"result\":{\"data\":[]}}" ;;
    *) [ -n "$id" ] && say "{\"id\":$id,\"result\":{}}" ;;
  esac
done
"#;

struct Codex;

impl ChatAdapter for Codex {
    fn args(&self) -> Vec<String> {
        vec!["-c".into(), CODEX.into()]
    }
    fn resume_args(&self, session_id: &str) -> Option<Vec<String>> {
        CodexAdapter.resume_args(session_id)
    }
    fn fork_args(&self, session_id: &str, at: Option<&str>) -> Option<Vec<String>> {
        CodexAdapter.fork_args(session_id, at)
    }
    fn told_in_conversation(&self) -> bool {
        true
    }
    fn default_mode(&self) -> Option<ChatMode> {
        CodexAdapter.default_mode()
    }
    fn modes(&self) -> &'static [ChatMode] {
        CodexAdapter.modes()
    }
    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        CodexAdapter.codec(worktree)
    }
}

impl Harness {
    fn codex() -> Self {
        Self::with(Arc::new(tempfile::tempdir().unwrap()), Arc::new(Codex))
    }

    /// The daemon goes; the saved file of `id` is changed; it comes back.
    fn codex_again(self, id: &str, change: impl Fn(&mut serde_json::Value)) -> Self {
        self.agents.chat.shutdown();
        self.edit_saved(id, change);
        let tmp = self.tmp.clone();
        drop(self);
        Self::with(tmp, Arc::new(Codex))
    }

    /// Says something that is never answered, and stops the agent.
    async fn cut_off(&self, id: &str) {
        self.agents.chat.send(id, "hang").await.unwrap();
        let talk = || {
            let session = self.agents.chat.transcript(id).unwrap().session;
            session.status == ChatStatus::Working
        };
        while !talk() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
        self.agents.chat.stop(id).await.unwrap();
        self.until(id, |now| !now.session.running).await;
    }

    fn notes(&self, id: &str) -> Vec<String> {
        let note = |item: workspace_protocol::agents::ChatItem| match item.body {
            ChatItemBody::Notice { text, .. } => Some(text),
            _ => None,
        };
        self.items(id).into_iter().filter_map(note).collect()
    }

    fn says(&self, id: &str, text: &str) -> bool {
        let said = |body: &ChatItemBody| matches!(body, ChatItemBody::User { text: said, .. } if said == text);
        self.items(id).iter().any(|item| said(&item.body))
    }
}

#[tokio::test]
async fn a_codex_chat_is_copied_whole_and_up_to_a_message() {
    let h = Harness::codex();
    let source = h.two_words().await;
    let fork = h.fork(&source, None).id;
    let back = h.fork(&source, Some(&h.message(&source, "ROCKET"))).id;
    assert_eq!(h.say(&source, "LEMON").await, "PLUM+ROCKET+LEMON");
    assert_eq!(h.say(&fork, "TIGER").await, "PLUM+ROCKET+TIGER");
    assert_eq!(h.say(&back, "MANGO").await, "PLUM+MANGO");
    assert!(h.notes(&fork).is_empty());
}

#[tokio::test]
async fn a_codex_chat_from_before_copies_were_there_keeps_its_memory() {
    let h = Harness::codex();
    let source = h.two_words().await;
    // The daemon did not know where the conversation was: nowhere.
    let h = h.codex_again(&source, |saved| {
        let points = serde_json::json!({ "1": {}, "3": {} });
        saved["lineage"] = serde_json::json!({ "tip": {}, "points": points });
    });
    let fork = h.fork(&source, None).id;
    assert_eq!(h.say(&fork, "TIGER").await, "PLUM+ROCKET+TIGER");
    // Not to a place that nobody knows, and it says so.
    let second = h.message(&source, "ROCKET");
    assert!(h.refusal(&source, Some(&second)).contains("before the app"));
    // From here on it is known.
    h.say(&source, "LEMON").await;
    h.say(&source, "KIWI").await;
    let back = h.fork(&source, Some(&h.message(&source, "KIWI"))).id;
    assert_eq!(h.say(&back, "MANGO").await, "PLUM+ROCKET+LEMON+MANGO");
}

#[tokio::test]
async fn a_codex_turn_that_was_cut_off_is_left_out_of_a_copy_and_that_is_said() {
    let h = Harness::codex();
    let source = h.two_words().await;
    h.cut_off(&source).await;
    // Also when another daemon has read the chat from its file.
    let h = h.codex_again(&source, |_| {});
    let fork = h.fork(&source, None).id;
    assert!(h.says(&fork, "ROCKET") && !h.says(&fork, "hang"));
    assert!(h.notes(&fork).iter().any(|note| note.contains("cut off")));
    assert_eq!(h.say(&fork, "TIGER").await, "PLUM+ROCKET+TIGER");

    // The source goes on and knows it, and so does a whole copy.
    assert_eq!(h.say(&source, "LEMON").await, "PLUM+ROCKET+hang+LEMON");
    let whole = h.fork(&source, None).id;
    assert!(h.says(&whole, "hang"));
    assert_eq!(h.say(&whole, "KIWI").await, "PLUM+ROCKET+hang+LEMON+KIWI");
    let back = h.fork(&source, Some(&h.message(&source, "LEMON"))).id;
    assert!(!h.says(&back, "hang"));
    assert!(h.notes(&back).iter().any(|note| note.contains("cut off")));
    assert_eq!(h.say(&back, "MANGO").await, "PLUM+ROCKET+MANGO");
}

#[tokio::test]
async fn a_codex_chat_cut_off_in_its_first_turn_has_nothing_to_copy() {
    let h = Harness::codex();
    let source = h.start_as(false).await.id;
    h.cut_off(&source).await;
    assert!(h.refusal(&source, None).contains("nothing to copy"));
}

#[tokio::test]
async fn a_copy_of_a_codex_chat_in_plan_mode_can_leave_it() {
    let h = Harness::codex();
    let told = || std::fs::read_to_string(h.tmp.path().join(".modes")).unwrap();
    // It starts in Plan.
    let source = h.two_words().await;
    let (fork, asks) = (h.fork(&source, None), h.fork(&source, None).id);
    assert_eq!(fork.mode, Some(ChatMode::Plan));
    h.agents.chat.set_mode(&asks, ChatMode::Ask).unwrap();
    assert_eq!(told(), "plan\nplan\n");

    h.say(&fork.id, "TIGER").await;
    assert!(told().ends_with("plan\nplan\nplan\n"));
    // Codex copies its plan mode along, so it has to be told.
    assert_eq!(h.say(&asks, "MANGO").await, "PLUM+ROCKET+MANGO");
    assert!(told().ends_with("plan\ndefault\n"));
    h.say(&asks, "KIWI").await;
    assert!(told().ends_with("default\nnone\n"));
}
