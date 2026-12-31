//! What goes wrong around a chat: agents that die, hang or cut their output
//! short, providers that can do less than Claude Code, updates that make no
//! sense, and a disk that cannot be read or written.
//!
//! The agents are small shell scripts. What only an odd agent would say is
//! put to the chat directly, with [`Bench::tell`].

use std::path::PathBuf;
use std::sync::MutexGuard;

use workspace_protocol::Event;

use super::*;
use crate::agents::testing::FakeRunner;

/// Reads what it is told and says nothing, until its input is closed.
const SILENT: &str = "while IFS= read -r line; do :; done";
/// Answers every line with "Heard" and ends the turn.
const ANSWERS: &str =
    "while IFS= read -r line; do printf '%s\\n' 'session s-1' 'Heard' 'end'; done";

/// A provider that is a shell script and can do nothing but talk, except for
/// what is switched on here.
#[derive(Clone, Copy)]
pub(super) struct Plain {
    script: &'static str,
    /// It can pick up an earlier conversation.
    resumes: bool,
    /// It speaks as Claude Code does, modes and all.
    claude: bool,
}

/// `session <id>` names the conversation, `end` ends the turn, and any other
/// line is something the agent said.
struct PlainCodec(u64);

impl ChatCodec for PlainCodec {
    fn decode(&mut self, line: &str) -> Vec<Update> {
        let line = line.trim_end();
        if let Some(id) = line.strip_prefix("session ") {
            return vec![Update::ProviderSession(id.into())];
        }
        if line == "end" {
            return vec![turn_end(true)];
        }
        self.0 += 1;
        vec![Update::TextEnd {
            key: format!("line-{}", self.0),
            text: Some(line.to_string()),
        }]
    }

    fn user_message(&mut self, text: &str) -> String {
        text.to_string()
    }

    fn interrupt(&mut self) -> Option<String> {
        None
    }

    fn answer(
        &mut self,
        _request_id: &str,
        _decision: PermissionDecision,
        _message: Option<&str>,
        _suggestion: Option<&str>,
    ) -> Option<String> {
        None
    }
}

impl ChatAdapter for Plain {
    fn args(&self) -> Vec<String> {
        vec!["-c".into(), self.script.into()]
    }

    fn resume_args(&self, session_id: &str) -> Option<Vec<String>> {
        self.resumes.then(|| vec![session_id.to_string()])
    }

    fn default_mode(&self) -> Option<ChatMode> {
        self.claude.then_some(ChatMode::Auto)
    }

    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        match self.claude {
            true => claude::ClaudeAdapter.codec(worktree),
            false => Box::new(PlainCodec(0)),
        }
    }
}

fn plain(script: &'static str) -> Plain {
    Plain {
        script,
        resumes: false,
        claude: false,
    }
}

fn resuming(script: &'static str) -> Plain {
    Plain {
        resumes: true,
        ..plain(script)
    }
}

pub(super) fn like_claude(script: &'static str) -> Plain {
    Plain {
        claude: true,
        ..resuming(script)
    }
}

pub(super) struct Bench {
    pub(super) chat: Service,
    events: tokio::sync::broadcast::Receiver<Event>,
    tmp: Arc<tempfile::TempDir>,
}

impl Bench {
    pub(super) fn new(adapter: Plain) -> Self {
        Self::at(Arc::new(tempfile::tempdir().unwrap()), Some(adapter))
    }

    /// A service on the data directory `tmp`. Without an adapter the
    /// provider cannot chat.
    fn at(tmp: Arc<tempfile::TempDir>, adapter: Option<Plain>) -> Self {
        Self::with_program(tmp, adapter, "/bin/sh")
    }

    fn with_program(tmp: Arc<tempfile::TempDir>, adapter: Option<Plain>, program: &str) -> Self {
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().join("data"),
        };
        let events = ctx.events.subscribe();
        let runner = FakeRunner::default().at("claude", program);
        let mut adapters: HashMap<String, Arc<dyn ChatAdapter>> = HashMap::new();
        if let Some(adapter) = adapter {
            adapters.insert("claude".into(), Arc::new(adapter));
        }
        Self {
            chat: Service::new(ctx, Arc::new(runner), adapters),
            events,
            tmp,
        }
    }

    /// The daemon after a restart, with this adapter.
    pub(super) fn restarted(&self, adapter: Option<Plain>) -> Self {
        Self::at(self.tmp.clone(), adapter)
    }

    /// A directory `name`, as the file system names it.
    pub(super) fn dir(&self, name: &str) -> PathBuf {
        let path = self.tmp.path().canonicalize().unwrap().join(name);
        std::fs::create_dir_all(&path).unwrap();
        path
    }

    async fn try_start(&self, prompt: Option<&str>, make_worktree: bool) -> Result<ChatSession> {
        let request = StartChat {
            provider: "claude".into(),
            worktree: self.dir("wt").to_str().unwrap().into(),
            prompt: prompt.map(str::to_string),
            title: None,
            mode: None,
            model: None,
            make_worktree,
            ..StartChat::default()
        };
        self.chat.start(request).await
    }

    pub(super) async fn start(&self, prompt: Option<&str>) -> String {
        self.try_start(prompt, false).await.unwrap().id
    }

    /// What the chat makes of `updates`, as if its agent had said them.
    pub(super) fn tell(&self, id: &str, updates: impl IntoIterator<Item = Update>) {
        let entry = self.chat.entry(id).unwrap();
        let mut state = entry.state.lock().unwrap();
        for update in updates {
            state.apply(update);
        }
        state.publish_session();
    }

    fn with_state<T>(&self, id: &str, look: impl FnOnce(MutexGuard<'_, State>) -> T) -> T {
        look(self.chat.entry(id).unwrap().state.lock().unwrap())
    }

    pub(super) fn transcript(&self, id: &str) -> ChatTranscript {
        self.chat.transcript(id).unwrap()
    }

    pub(super) fn session(&self, id: &str) -> ChatSession {
        self.transcript(id).session
    }

    /// Polls until the chat looks like `wanted`. The limit only stops a test
    /// that will never get there.
    pub(super) async fn until(
        &self,
        id: &str,
        wanted: impl Fn(&ChatTranscript) -> bool,
    ) -> ChatTranscript {
        for _ in 0..12_000 {
            let transcript = self.transcript(id);
            if wanted(&transcript) {
                return transcript;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        panic!("the chat never got there: {:#?}", self.transcript(id));
    }

    async fn until_gone(&self, id: &str) -> ChatTranscript {
        self.until(id, |transcript| !transcript.session.running)
            .await
    }

    pub(super) async fn until_done(&self, id: &str) -> ChatTranscript {
        self.until(id, |it| it.session.status == ChatStatus::Done)
            .await
    }

    /// The kinds of the chat events published since this was last asked.
    fn told(&mut self) -> Vec<String> {
        let mut kinds = Vec::new();
        while let Ok(event) = self.events.try_recv() {
            if event.topic == TOPIC {
                kinds.push(event.kind);
            }
        }
        kinds
    }

    pub(super) fn chats_dir(&self) -> PathBuf {
        self.tmp.path().join("data/agents/chats")
    }

    pub(super) fn saved(&self, id: &str) -> serde_json::Value {
        let file = self.chats_dir().join(format!("{id}.json"));
        serde_json::from_slice(&std::fs::read(file).unwrap()).unwrap()
    }

    fn edit_saved(&self, id: &str, edit: impl FnOnce(&mut serde_json::Value)) {
        let mut saved = self.saved(id);
        edit(&mut saved);
        let file = self.chats_dir().join(format!("{id}.json"));
        std::fs::write(file, saved.to_string()).unwrap();
    }
}

fn said(transcript: &ChatTranscript) -> Vec<&str> {
    transcript
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ChatItemBody::Assistant { text, .. } => Some(text.as_str()),
            _ => None,
        })
        .collect()
}

fn last_error(transcript: &ChatTranscript) -> &str {
    match transcript.items.last().map(|item| &item.body) {
        Some(ChatItemBody::Error { message }) => message,
        other => panic!("the last item is not an error: {other:?}"),
    }
}

/// The reason a request was refused as one that makes no sense.
fn refusal<T: std::fmt::Debug>(result: Result<T>) -> String {
    match result {
        Err(Error::Invalid(message)) => message,
        other => panic!("expected a refusal, got {other:?}"),
    }
}

fn turn_end(ok: bool) -> Update {
    Update::TurnEnd {
        ok,
        error: None,
        duration_ms: None,
        cost_usd: None,
        origin: None,
        turn_cost_usd: None,
        output_tokens: None,
        num_turns: None,
    }
}

fn call(tool: &str) -> ToolCall {
    ToolCall {
        tool: tool.into(),
        kind: ToolKind::Command,
        target: None,
        description: None,
        summary: None,
    }
}

fn tool(key: &str) -> Update {
    Update::Tool {
        key: key.into(),
        call: call("Bash"),
        parent: None,
    }
}

fn subagent(key: &str) -> Update {
    Update::Subagent {
        key: key.into(),
        name: "Explore".into(),
        description: None,
        prompt: None,
        parent: None,
        background: false,
    }
}

fn tool_end(key: &str, output: Option<&str>) -> Update {
    Update::ToolEnd {
        key: key.into(),
        status: ToolStatus::Done,
        added: None,
        removed: None,
        output: output.map(str::to_string),
        diff: None,
        diff_truncated: false,
    }
}

fn permission(request_id: &str) -> Update {
    Update::Permission {
        request_id: request_id.into(),
        call: call("Bash"),
        description: None,
        detail: None,
        suggestions: Vec::new(),
    }
}

fn permission_about(request_id: &str, about: &[&str]) -> Update {
    Update::PermissionAbout {
        about: about.iter().map(|key| key.to_string()).collect(),
        permission: Box::new(permission(request_id)),
    }
}

fn question(request_id: &str) -> Update {
    Update::Question {
        request_id: request_id.into(),
        questions: Vec::new(),
    }
}

fn progress(key: &str, activity: &str) -> Update {
    Update::SubagentProgress {
        key: key.into(),
        progress: SubagentProgress {
            activity: Some(activity.into()),
            ..SubagentProgress::default()
        },
    }
}

fn notice(text: &str) -> Update {
    Update::Notice {
        text: text.into(),
        level: NoticeLevel::Info,
        once: false,
    }
}

// ---- Agents that die, hang or cut their output short ----

#[tokio::test]
async fn an_agent_killed_in_the_middle_of_a_turn_is_said_to_be_killed() {
    let bench = Bench::new(plain("read -r line; printf 'Working on\\n'; kill -9 $$"));
    let id = bench.start(Some("go")).await;
    let transcript = bench.until_gone(&id).await;
    assert_eq!(transcript.session.status, ChatStatus::Failed);
    assert_eq!(said(&transcript), vec!["Working on"]);
    assert_eq!(
        last_error(&transcript),
        "Claude Code stopped unexpectedly (killed)."
    );
}

/// Whether the process whose id is in `file` in the worktree is there.
#[cfg(any(target_os = "macos", target_os = "linux"))]
fn child_runs(bench: &Bench, file: &str) -> bool {
    let pid = std::fs::read_to_string(bench.dir("wt").join(file)).unwrap();
    let alive = std::process::Command::new("/bin/kill")
        .args(["-0", pid.trim()])
        .stderr(Stdio::null())
        .status();
    alive.unwrap().success()
}

/// Starts a command in a process group of its own, as Claude Code does, says
/// so, and does what `then` says once there is a file `go`.
#[cfg(any(target_os = "macos", target_os = "linux"))]
macro_rules! with_a_command {
    ($then:literal) => {
        concat!(
            "set -m; read -r line; /bin/sleep 600 >/dev/null 2>&1 & echo $! > child; ",
            "echo Running; while [ ! -e go ]; do /bin/sleep 0.05; done; ",
            $then
        )
    };
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn the_command_of_an_agent_that_crashes_ends_with_it() {
    let bench = Bench::new(plain(with_a_command!("kill -9 $$")));
    let id = bench.start(Some("go")).await;
    bench.until(&id, |it| said(it) == ["Running"]).await;
    assert!(child_runs(&bench, "child"));
    // Long enough to be looked at.
    tokio::time::sleep(Duration::from_millis(2500)).await;
    std::fs::write(bench.dir("wt").join("go"), "").unwrap();
    let transcript = bench.until_gone(&id).await;
    assert_eq!(transcript.session.status, ChatStatus::Failed);
    assert!(!child_runs(&bench, "child"), "it outlived its agent");
}

/// Told to leave, this agent needs a moment to end its command, as Claude Code
/// and Codex do. The daemon must not be gone before that.
#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn the_daemon_ends_after_its_agents_have_ended_their_commands() {
    let mut bench = Bench::new(resuming(
        "set -m; read -r line; /bin/sleep 600 >/dev/null 2>&1 & echo $! > child; echo Running; \
         while read -r line; do :; done; /bin/sleep 0.3; kill $!; wait; exit 0",
    ));
    let id = bench.start(Some("go")).await;
    bench.until(&id, |it| said(it) == ["Running"]).await;
    bench.told();

    bench.chat.shutdown();
    assert!(child_runs(&bench, "child"));
    bench.chat.gone().await;
    assert!(!child_runs(&bench, "child"), "it outlived the daemon");

    // A client that heard of the turn's end would send what it has waiting.
    assert_eq!(bench.told(), Vec::<String>::new());
    let sent = bench.chat.send(&id, "next").await.unwrap_err();
    assert_eq!(sent.to_string(), "the app is closing");
    let started = bench.try_start(Some("another"), false).await.unwrap_err();
    assert_eq!(started.to_string(), "the app is closing");
    // Cut off, not ended: the next daemon goes on with it.
    assert_eq!(bench.saved(&id)["session"]["status"], "working");
    assert_eq!(bench.saved(&id)["session"]["running"], true);
}

/// Its agent works until it is asked to leave.
const WORKS: &str = "read -r line; echo Heard; while read -r line; do :; done";

fn continued(transcript: &ChatTranscript) -> usize {
    let asked = |item: &&ChatItem| matches!(&item.body, ChatItemBody::User { text, .. } if text == CONTINUE_MESSAGE);
    transcript.items.iter().filter(asked).count()
}

/// Told to quit just as it carries a chat on: the agent is not started any
/// more, which is no reason to give the chat up.
#[tokio::test]
async fn a_chat_that_was_about_to_be_carried_on_is_carried_on_by_the_next_daemon() {
    let bench = Bench::new(resuming(WORKS));
    let id = bench.start(Some("go")).await;
    bench.until(&id, |it| said(it) == ["Heard"]).await;
    bench.tell(&id, [Update::ProviderSession("one".into())]);
    bench.chat.shutdown();
    bench.chat.gone().await;

    let closing = bench.restarted(Some(resuming(WORKS)));
    closing.chat.launcher.closing.store(true, Ordering::Release);
    // It is refused in this time.
    tokio::time::sleep(Duration::from_millis(100)).await;
    closing.chat.flush();
    let saved = |bench: &Bench| {
        let session = &bench.saved(&id)["session"];
        (session["status"].clone(), session["running"].clone())
    };
    let cut_off = ("working".into(), true.into());
    assert_eq!(saved(&closing), cut_off, "written before the end");
    closing.chat.shutdown();
    closing.chat.gone().await;
    assert_eq!(saved(&closing), cut_off);
    assert_eq!(continued(&closing.transcript(&id)), 0);

    let next = bench.restarted(Some(resuming(WORKS)));
    let transcript = next.until(&id, |it| said(it).len() == 2).await;
    assert_eq!(continued(&transcript), 1);
    assert!(transcript.session.running);
}

/// A start that hangs holds its chat's lock for as long.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_that_is_stuck_does_not_hold_up_the_end_of_the_others() {
    let bench = Bench::new(resuming(WORKS));
    let (stuck, other) = (bench.start(Some("go")).await, bench.start(Some("go")).await);
    for id in [&stuck, &other] {
        bench.until(id, |it| said(it) == ["Heard"]).await;
    }
    bench.chat.flush();
    let entry = bench.chat.entry(&stuck).unwrap();
    let mut held = entry.state.lock().unwrap();
    held.session.title = "Changed while stuck".into();
    held.store.mark(&stuck);
    bench.tell(&other, [Update::ProviderSession("changed".into())]);

    std::thread::scope(|scope| {
        let ending = scope.spawn(|| bench.chat.shutdown());
        let left = Instant::now() + Duration::from_secs(60);
        while bench.session(&other).running || !bench.saved(&other).to_string().contains("changed")
        {
            assert!(Instant::now() < left, "it waited for the stuck one");
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!ending.is_finished());
        // In time after all: its change is not lost either.
        drop(held);
    });
    let saved = &bench.saved(&stuck)["session"];
    assert_eq!(saved["title"], "Changed while stuck");
    assert_eq!(saved["status"], "working");
}

/// A pipe nobody reads is a disk that hangs.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_disk_that_hangs_does_not_keep_the_agents_from_leaving() {
    let bench = Bench::new(resuming(WORKS));
    let ids = [bench.start(Some("go")).await, bench.start(Some("go")).await];
    for id in &ids {
        bench.until(id, |it| said(it) == ["Heard"]).await;
    }
    bench.chat.flush();
    let pipe = bench.chats_dir().join(format!("{}.json.tmp", ids[0]));
    let made = std::process::Command::new("/usr/bin/mkfifo")
        .arg(&pipe)
        .status();
    assert!(made.unwrap().success());
    for id in &ids {
        bench.tell(id, [Update::ProviderSession("changed".into())]);
    }

    std::thread::scope(|scope| {
        let ending = scope.spawn(|| bench.chat.shutdown());
        let left = Instant::now() + Duration::from_secs(60);
        while ids.iter().any(|id| bench.session(id).running) {
            if Instant::now() > left {
                let _ = std::fs::read(&pipe);
                panic!("the agents waited for the disk");
            }
            std::thread::sleep(Duration::from_millis(5));
        }
        assert!(!ending.is_finished());
        // The disk is back in time: every reader lets one write go on.
        while !ending.is_finished() {
            if let Ok(meta) = std::fs::symlink_metadata(&pipe) {
                use std::os::unix::fs::FileTypeExt;
                if meta.file_type().is_fifo() {
                    let mut open = std::fs::OpenOptions::new();
                    std::os::unix::fs::OpenOptionsExt::custom_flags(&mut open, libc::O_NONBLOCK);
                    let _ = open
                        .read(true)
                        .open(&pipe)
                        .map(|mut from| std::io::Read::read_to_end(&mut from, &mut Vec::new()));
                }
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    });
    let saved = bench.saved(&ids[1]);
    assert!(saved.to_string().contains("changed"));
    assert_eq!(saved["session"]["status"], "working");
}

#[tokio::test]
async fn the_last_line_counts_even_without_its_line_end() {
    let bench = Bench::new(plain("read -r line; printf 'First\\nLast words'; exit 3"));
    let id = bench.start(Some("go")).await;
    let transcript = bench.until_gone(&id).await;
    assert_eq!(said(&transcript), vec!["First", "Last words"]);
    assert!(last_error(&transcript).contains("exit code 3"));
}

#[tokio::test]
async fn a_message_cut_off_by_a_crash_is_skipped_and_the_crash_reported() {
    // Bytes that are no text, a whole message, and half of one.
    let bench = Bench::new(like_claude(
        r#"while IFS= read -r line; do case "$line" in *'"type":"user"'*) break;; esac; done
        printf '\377\376\n'
        printf '%s\n' '{"type":"assistant","message":{"content":[{"type":"text","text":"Whole"}]}}'
        printf '%s' '{"type":"assistant","message":{"content":[{"type":"text","te'
        exit 2"#,
    ));
    let id = bench.start(Some("go")).await;
    let transcript = bench.until_gone(&id).await;
    assert_eq!(said(&transcript), vec!["Whole"]);
    assert!(last_error(&transcript).contains("exit code 2"));
    assert_eq!(bench.with_state(&id, |state| state.malformed), 2);
}

/// What [`Lines`] makes of `text` with a limit of 5 bytes, read `step` bytes
/// at a time.
async fn split(text: &str, step: usize) -> Vec<String> {
    let (mut write, read) = tokio::io::duplex(step);
    let text = text.to_string();
    tokio::spawn(async move { write.write_all(text.as_bytes()).await });
    let mut lines = Lines::new(read, 5);
    let mut found = Vec::new();
    while let Some(line) = lines.next().await {
        found.push(match line {
            Line::Whole(line) => String::from_utf8(line.to_vec()).unwrap(),
            Line::TooLong(_) => "TOO LONG".into(),
        });
        assert!(lines.line.capacity() <= KEPT_LINE_BYTES);
    }
    found
}

#[tokio::test]
async fn a_line_over_the_limit_is_skipped_and_the_ones_around_it_are_not() {
    for step in [1, 3, 64] {
        assert_eq!(split("one\ntwo", step).await, ["one\n", "two"]);
        assert_eq!(
            split("1234\n12345\nend\n", step).await,
            ["1234\n", "TOO LONG", "end\n"]
        );
        assert_eq!(
            split("\n123456789\n\nend", step).await,
            ["\n", "TOO LONG", "\n", "end"]
        );
        // The last one never ends: said once, and nothing is kept of it.
        assert_eq!(
            split("one\n123456789123456789", step).await,
            ["one\n", "TOO LONG"]
        );
        assert_eq!(split("", step).await, Vec::<String>::new());
    }
}

#[tokio::test]
async fn a_chat_goes_on_after_a_line_too_long_to_read_and_says_so() {
    // More than the limit of 64 MB, three times.
    let bench = Bench::new(plain(
        "long() { /usr/bin/head -c 70000000 /dev/zero | /usr/bin/tr '\\0' x; echo; }; \
         read -r line; echo Before; long; long; echo After; long; echo End; read -r line",
    ));
    let id = bench.start(Some("go")).await;
    let transcript = bench.until(&id, |it| said(it).len() == 3).await;
    assert_eq!(said(&transcript), ["Before", "After", "End"]);
    let notices: Vec<_> = transcript
        .items
        .iter()
        .filter_map(|item| match &item.body {
            ChatItemBody::Notice { text, level } => Some((text.as_str(), *level)),
            _ => None,
        })
        .collect();
    // Something is missing in two places.
    let [(text, NoticeLevel::Warning), (_, NoticeLevel::Warning)] = notices[..] else {
        panic!("{notices:?}");
    };
    assert!(
        text.contains("more than 64 MB, which was skipped"),
        "{text}"
    );
}

#[tokio::test]
async fn a_line_too_long_to_read_can_still_end_the_turn() {
    // Its fields in the order of Claude Code 2.1.352, the type after the text.
    let bench = Bench::new(like_claude(
        r#"turn() {
            while IFS= read -r line; do case "$line" in *'"type":"user"'*) break;; esac; done
            printf '{"duration_api_ms":7,"session_id":"s1","total_cost_usd":0.25,"permission_denials":[],'
            printf '"is_error":%s,"num_turns":1,"subtype":"success","result":"' "$1"
            /usr/bin/head -c 70000000 /dev/zero | /usr/bin/tr '\0' x
            printf '","type":"result"}\n'
        }
        turn false; turn true; read -r line"#,
    ));
    let id = bench.start(Some("go")).await;
    let transcript = bench.until_done(&id).await;
    assert_eq!(transcript.session.cost_usd, Some(0.25));
    bench.chat.send(&id, "again").await.unwrap();
    let transcript = bench
        .until(&id, |it| it.session.status == ChatStatus::Failed)
        .await;
    assert!(transcript.session.running, "the agent is there for more");
}

#[tokio::test]
async fn a_crash_is_explained_by_the_end_of_a_long_error_output() {
    let bench = Bench::new(plain(
        "read -r line; n=0
        while [ $n -lt 400 ]; do printf 'an early complaint\\n' >&2; n=$((n + 1)); done
        printf 'the actual reason\\n' >&2; exit 1",
    ));
    let id = bench.start(Some("go")).await;
    let transcript = bench.until_gone(&id).await;
    let message = last_error(&transcript);
    assert!(message.ends_with("the actual reason"), "{message}");
    assert!(message.len() < STDERR_TAIL_BYTES + 200, "{}", message.len());
}

/// It closed its input but goes on: a message cannot reach it, which is
/// noticed by its end and not by a chat that hangs.
#[tokio::test]
async fn an_agent_that_no_longer_listens_is_still_heard_out() {
    let bench = Bench::new(plain(
        "exec 0<&-; echo Deaf; until [ -e go ]; do /bin/sleep 0.01; done; echo Bye; exit 4",
    ));
    let id = bench.start(None).await;
    bench.until(&id, |it| said(it) == ["Deaf"]).await;
    bench.chat.send(&id, "anyone there?").await.unwrap();
    std::fs::write(bench.dir("wt").join("go"), "").unwrap();
    let transcript = bench.until_gone(&id).await;
    assert_eq!(said(&transcript), vec!["Deaf", "Bye"]);
    assert_eq!(transcript.session.status, ChatStatus::Failed);
    assert!(last_error(&transcript).contains("exit code 4"));
}

#[tokio::test]
#[ignore = "slow"]
async fn an_agent_that_will_not_leave_is_killed_after_its_grace() {
    let bench = Bench::new(plain("echo Up; while :; do /bin/sleep 0.05; done"));
    let id = bench.start(None).await;
    bench.until(&id, |it| said(it) == ["Up"]).await;
    let stopped = tokio::time::timeout(Duration::from_secs(30), bench.chat.stop(&id)).await;
    stopped.expect("stopping never ended").unwrap();
    let transcript = bench.transcript(&id);
    assert!(!transcript.session.running);
    // Killing it was our doing: not a crash.
    assert_eq!(transcript.session.status, ChatStatus::Idle);
    assert_eq!(transcript.items.len(), 1, "{:#?}", transcript.items);
}

/// It starts commands until the moment it is killed, each in a group of its
/// own as the real ones do.
#[cfg(unix)]
#[tokio::test]
#[ignore = "slow"]
async fn also_the_newest_commands_of_an_agent_that_has_to_be_killed_are_ended() {
    let bench = Bench::new(plain(
        r#"echo Up; while read -r line; do :; done
        set -m
        while :; do /bin/sleep 60 >/dev/null 2>&1 & echo $! >> commands; /bin/sleep 0.02; done"#,
    ));
    let id = bench.start(None).await;
    bench.until(&id, |it| said(it) == ["Up"]).await;
    let stopped = tokio::time::timeout(Duration::from_secs(30), bench.chat.stop(&id)).await;
    let commands = std::fs::read_to_string(bench.dir("wt").join("commands")).unwrap();
    // `kill` succeeds for the ones that were still there.
    let kill = |pid: &&str| {
        let kill = std::process::Command::new("/bin/kill").arg(pid).output();
        kill.unwrap().status.success()
    };
    let left = commands.lines().filter(kill).count();
    stopped.expect("stopping never ended").unwrap();
    assert!(commands.lines().count() > 10, "{commands}");
    assert_eq!(left, 0, "of {}", commands.lines().count());
}

#[tokio::test]
#[ignore = "slow"]
async fn what_an_agent_left_running_does_not_keep_the_chat_open() {
    // The child holds the agent's output open long after the agent has gone.
    let bench = Bench::new(plain(
        "read -r line; /bin/sleep 60 2>/dev/null & echo $! > child; echo Bye; exit 5",
    ));
    let id = bench.start(Some("go")).await;
    let ended = tokio::time::timeout(Duration::from_secs(30), bench.until_gone(&id)).await;
    let child = std::fs::read_to_string(bench.dir("wt").join("child")).unwrap();
    let _ = std::process::Command::new("/bin/kill")
        .arg(child.trim())
        .status();
    let transcript = ended.expect("the chat waited for the child");
    assert_eq!(said(&transcript), vec!["Bye"]);
    assert!(last_error(&transcript).contains("exit code 5"));
}

#[tokio::test]
async fn a_cli_that_cannot_be_started_leaves_no_chat_behind() {
    let tmp = Arc::new(tempfile::tempdir().unwrap());
    let program = tmp.path().join("claude");
    std::fs::write(&program, "not a program").unwrap();
    let mut bench =
        Bench::with_program(tmp.clone(), Some(plain(SILENT)), program.to_str().unwrap());
    let failed = bench.try_start(Some("go"), false).await.unwrap_err();
    let message = failed.to_string();
    assert!(message.contains("could not start Claude Code"), "{message}");
    assert!(bench.chat.sessions().is_empty());
    assert!(bench.told().is_empty());
}

#[tokio::test]
async fn an_ended_chat_whose_cli_no_longer_starts_refuses_the_message() {
    let bench = Bench::new(resuming(ANSWERS));
    let id = bench.start(Some("go")).await;
    bench.until_done(&id).await;
    bench.chat.stop(&id).await.unwrap();
    bench.chat.flush();

    let program = bench.tmp.path().join("claude");
    std::fs::write(&program, "not a program").unwrap();
    let again = Bench::with_program(
        bench.tmp.clone(),
        Some(resuming(ANSWERS)),
        program.to_str().unwrap(),
    );
    let before = again.transcript(&id).items;
    let message = refusal(again.chat.send(&id, "hello?").await);
    assert!(message.contains("could not start Claude Code"), "{message}");
    let transcript = again.transcript(&id);
    assert_eq!(
        transcript.items, before,
        "a refused message leaves no trace"
    );
    assert!(!transcript.session.running);
}

// ---- Requests that come at the wrong time or for the wrong chat ----

#[tokio::test]
async fn nothing_can_be_asked_of_a_chat_that_does_not_exist() {
    let bench = Bench::new(plain(SILENT));
    let allow = AnswerPermission {
        decision: PermissionDecision::Allow,
        message: None,
        suggestion: None,
    };
    let dismiss = AnswerQuestion {
        answers: BTreeMap::new(),
        dismiss: true,
    };
    let chat = &bench.chat;
    let results = [
        ("send", chat.send("nope", "hi").await.map(drop)),
        ("stop", chat.stop("nope").await),
        ("remove", chat.remove("nope").await),
        ("rename", chat.rename("nope", "x").map(drop)),
        ("mode", chat.set_mode("nope", ChatMode::Ask).map(drop)),
        ("model", chat.set_model("nope", None).map(drop)),
        ("answer", chat.answer("nope", "r", allow)),
        ("question", chat.answer_question("nope", "r", dismiss)),
        ("transcript", chat.transcript("nope").map(drop)),
        ("adopt", chat.adopt("nope", "/x").map(drop)),
    ];
    for (what, result) in results {
        assert!(
            matches!(&result, Err(Error::NotFound(message)) if message.contains("nope")),
            "{what}: {result:?}"
        );
    }
}

#[tokio::test]
async fn a_chat_that_is_being_stopped_takes_no_change_of_mode_or_model() {
    let bench = Bench::new(like_claude(SILENT));
    let id = bench.start(None).await;
    let entry = bench.chat.entry(&id).unwrap();
    assert_eq!(entry.ask_to_leave(), Some(0));
    // Asked twice, it still leaves once.
    assert_eq!(entry.ask_to_leave(), Some(0));
    let ended = "this chat has ended; start a new one";
    assert_eq!(refusal(bench.chat.set_mode(&id, ChatMode::Plan)), ended);
    assert_eq!(refusal(bench.chat.set_model(&id, None)), ended);
    let transcript = bench.until_gone(&id).await;
    assert_eq!(transcript.session.mode, Some(ChatMode::Auto));
    assert_eq!(*entry.ended.borrow(), 1);
    assert_eq!(entry.ask_to_leave(), None);
}

#[test]
fn a_message_may_be_as_long_as_the_limit_and_no_longer() {
    let longest = "a".repeat(MAX_MESSAGE_BYTES);
    assert_eq!(validate_message(&longest).unwrap(), longest);
    // White space around it does not count.
    assert_eq!(validate_message(&format!(" {longest}\n")).unwrap(), longest);
    let message = refusal(validate_message(&format!("{longest}a")));
    assert!(message.contains("too long"), "{message}");
    assert!(message.contains("262145 bytes"), "{message}");
}

// ---- Providers that can do less than Claude Code ----

#[tokio::test]
async fn a_provider_without_modes_models_or_interrupts_says_so() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(Some("go")).await;
    let before = bench.session(&id);
    assert_eq!(before.mode, None);

    let message = refusal(bench.chat.interrupt(&id));
    assert_eq!(
        message,
        "Claude Code cannot be interrupted; stop it instead"
    );
    let message = refusal(bench.chat.set_mode(&id, ChatMode::Plan));
    assert_eq!(message, "Claude Code has no modes to choose from");
    let message = refusal(bench.chat.set_model(&id, Some("other".into())));
    assert!(
        message.contains("cannot change its model while it runs"),
        "{message}"
    );
    assert_eq!(bench.session(&id), before, "a refusal changes nothing");

    // Stopping is the way out it was pointed to.
    bench.chat.stop(&id).await.unwrap();
    assert_eq!(bench.session(&id).status, ChatStatus::Idle);
}

/// The person's answer cannot be put in the provider's words: the request is
/// left waiting, not marked as answered.
#[tokio::test]
async fn an_answer_the_provider_cannot_take_leaves_the_request_waiting() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(Some("go")).await;
    bench.tell(&id, [permission("r1"), question("q1")]);
    let allow = AnswerPermission {
        decision: PermissionDecision::Allow,
        message: None,
        suggestion: None,
    };
    let answered = bench.chat.answer(&id, "r1", allow);
    assert!(matches!(answered, Err(Error::NotFound(_))), "{answered:?}");
    for dismiss in [true, false] {
        let answers = BTreeMap::new();
        let answered = bench
            .chat
            .answer_question(&id, "q1", AnswerQuestion { answers, dismiss });
        assert!(matches!(answered, Err(Error::NotFound(_))), "{answered:?}");
    }
    let session = bench.session(&id);
    assert_eq!(session.status, ChatStatus::Needs);
    assert_eq!((session.pending.len(), session.questions.len()), (1, 1));
}

#[tokio::test]
async fn a_provider_that_cannot_resume_ends_its_chats_for_good() {
    let bench = Bench::new(plain(ANSWERS));
    let id = bench.start(Some("go")).await;
    let transcript = bench.until_done(&id).await;
    assert_eq!(said(&transcript), vec!["Heard"]);
    bench.chat.flush();

    // Its agent is never shut down for being idle ...
    let later = now_ms() + 24 * 60 * 60 * 1000;
    assert_eq!(bench.chat.put_idle_to_sleep(later), 0);
    // ... and after a restart it has ended, which is said when it matters ...
    let again = bench.restarted(Some(plain(ANSWERS)));
    let session = again.session(&id);
    assert!(!session.running && !session.asleep && !session.resumable);
    assert_eq!(session.status, ChatStatus::Done);
    // ... to a message.
    let message = refusal(again.chat.send(&id, "hello?").await);
    assert!(
        message.contains("cannot pick up an earlier conversation"),
        "{message}"
    );
    assert_eq!(again.transcript(&id).items, transcript.items);
}

#[tokio::test]
async fn an_ended_chat_of_a_provider_without_modes_takes_no_mode() {
    let bench = Bench::new(resuming(ANSWERS));
    let id = bench.start(Some("go")).await;
    bench.until_done(&id).await;
    bench.chat.stop(&id).await.unwrap();
    assert!(bench.session(&id).resumable);

    let message = refusal(bench.chat.set_mode(&id, ChatMode::Plan));
    assert_eq!(message, "Claude Code has no modes to choose from");
    assert_eq!(bench.session(&id).mode, None);
    // It is as ready for the next message as before.
    bench.chat.send(&id, "again").await.unwrap();
    let transcript = bench.until_done(&id).await;
    assert_eq!(said(&transcript), vec!["Heard", "Heard"]);
}

// ---- Coming back after a restart ----

#[tokio::test]
async fn a_chat_whose_provider_can_no_longer_chat_is_there_to_be_read() {
    let bench = Bench::new(resuming(ANSWERS));
    let idle = bench.start(Some("go")).await;
    let working = bench.start(Some("go")).await;
    for id in [&idle, &working] {
        bench.until_done(id).await;
    }
    bench.tell(&working, [Update::TurnStart]);
    bench.chat.flush();
    assert_eq!(bench.saved(&working)["session"]["status"], "working");

    let again = bench.restarted(None);
    // Asked before it was found out: refused.
    let message = refusal(again.chat.interrupt(&working));
    assert!(message.contains("cannot be interrupted"), "{message}");
    let message = refusal(again.chat.send(&idle, "still there?").await);
    assert!(message.contains("cannot run as a chat"), "{message}");
    for id in [&idle, &working] {
        let transcript = again.until_gone(id).await;
        assert_eq!(said(&transcript), vec!["Heard"], "the transcript is kept");
        assert!(!transcript.session.resumable && !transcript.session.asleep);
    }
    // Only the one that was cut short in a turn has something to explain.
    assert_eq!(again.session(&idle).status, ChatStatus::Done);
    assert_eq!(again.session(&working).status, ChatStatus::Failed);
    assert_eq!(
        last_error(&again.transcript(&working)),
        "This chat could not be continued after the app restarted: \
         Claude Code cannot run as a chat any more."
    );
}

#[test]
fn a_chat_restored_with_nothing_to_run_it_ends_and_says_so() {
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let (tmp, id) = runtime.block_on(async {
        let bench = Bench::new(resuming(ANSWERS));
        let id = bench.start(Some("go")).await;
        bench.until_done(&id).await;
        bench.tell(&id, [Update::TurnStart]);
        bench.chat.shutdown();
        (bench.tmp.clone(), id)
    });
    drop(runtime);

    let again = Bench::at(tmp, Some(resuming(ANSWERS)));
    let transcript = again.transcript(&id);
    assert!(!transcript.session.running);
    assert!(last_error(&transcript).ends_with("nothing is there to run it."));
}

#[tokio::test]
async fn a_chat_saved_without_a_mode_comes_back_in_the_usual_one() {
    let bench = Bench::new(like_claude(SILENT));
    let id = bench.start(None).await;
    bench.chat.flush();
    assert_eq!(bench.saved(&id)["session"]["mode"], "auto");
    bench.edit_saved(&id, |saved| {
        saved["session"].as_object_mut().unwrap().remove("mode");
    });

    let again = bench.restarted(Some(like_claude(SILENT)));
    let session = again.session(&id);
    assert_eq!(session.mode, Some(ChatMode::Auto));
    assert!(session.asleep);
}

#[tokio::test]
async fn a_chat_whose_home_went_while_the_daemon_was_down_is_back_where_it_started() {
    let bench = Bench::new(resuming(SILENT));
    let id = bench.start(None).await;
    bench.chat.stop(&id).await.unwrap();
    bench.chat.flush();
    let gone = bench.tmp.path().join("gone");
    bench.edit_saved(&id, |saved| {
        saved["session"]["home"] = gone.to_str().unwrap().into();
    });

    let again = bench.restarted(Some(resuming(SILENT)));
    let session = again.session(&id);
    assert_eq!(session.home, session.worktree);
    // What was put right is written down.
    again.chat.flush();
    assert_eq!(again.saved(&id)["session"]["home"], session.worktree);
}

// ---- Updates that make no sense, and chats that grow long ----

#[tokio::test]
async fn what_was_already_said_is_not_shown_twice() {
    let mut bench = Bench::new(plain(SILENT));
    let id = bench.start(None).await;
    let once = || [tool("t1"), subagent("a1"), permission("r1"), question("q1")];
    bench.tell(&id, once());
    let first = bench.transcript(&id);
    assert_eq!(first.items.len(), 4);
    bench.told();

    bench.tell(&id, once());
    assert_eq!(bench.transcript(&id), first);
    assert!(bench.told().is_empty());
}

/// The calls each request is about, by the request's id.
fn calls_of(items: &[ChatItem]) -> Vec<(String, Vec<String>)> {
    let of = |item: &ChatItem| match &item.body {
        ChatItemBody::Permission {
            request_id, calls, ..
        } => Some((request_id.clone(), calls.clone())),
        _ => None,
    };
    items.iter().filter_map(of).collect()
}

#[tokio::test]
async fn a_request_has_the_calls_it_came_with_and_no_others() {
    let mut bench = Bench::new(plain(SILENT));
    let id = bench.start(None).await;
    bench.tell(&id, [tool("t1"), tool("t2"), tool("t3")]);
    let row = bench.transcript(&id).items;
    let row = |at: usize| row[at].id.clone();
    bench.told();

    // Side by side, not in the order of the calls, one of them without a row.
    let asks = [
        permission_about("r2", &["t3", "gone", "t2"]),
        permission("r0"),
        permission_about("r1", &["t1"]),
        permission_about("r3", &["gone"]),
        permission("r4"),
    ];
    bench.tell(&id, asks);
    let expected = [
        ("r2".to_string(), vec![row(2), row(1)]),
        ("r0".to_string(), vec![]),
        ("r1".to_string(), vec![row(0)]),
        ("r3".to_string(), vec![]),
        ("r4".to_string(), vec![]),
    ];
    assert_eq!(calls_of(&bench.transcript(&id).items), expected);
    // A client never sees a request before its calls.
    let mut told = Vec::new();
    while let Ok(event) = bench.events.try_recv() {
        if let Ok(item) = serde_json::from_value::<ChatItem>(event.payload["item"].clone()) {
            told.push(item);
        }
    }
    assert_eq!(calls_of(&told), expected);

    // Said again with other calls: the request keeps the ones it has, and
    // they are not left for the next one.
    bench.tell(&id, [permission_about("r1", &["t2"]), permission("r5")]);
    let now = calls_of(&bench.transcript(&id).items);
    assert_eq!(now[..5], expected);
    assert_eq!(now[5], ("r5".to_string(), vec![]));
}

#[tokio::test]
async fn an_update_about_the_wrong_or_no_item_changes_nothing() {
    let mut bench = Bench::new(plain(SILENT));
    let id = bench.start(None).await;
    let text = Update::TextEnd {
        key: "text".into(),
        text: Some("Said".into()),
    };
    bench.tell(&id, [tool("tool"), text]);
    let before = bench.transcript(&id);
    bench.told();

    let says = |parent: &str| Update::SubagentText {
        parent: parent.into(),
        text: "lost".into(),
    };
    let delta = Update::TextDelta {
        key: "tool".into(),
        text: "lost".into(),
    };
    let end = Update::TextEnd {
        key: "tool".into(),
        text: Some("lost".into()),
    };
    let left_running = |key: &str| Update::ToolBackground { key: key.into() };
    let withdrawn = Update::PermissionCancelled {
        request_id: "nope".into(),
    };
    bench.tell(
        &id,
        [
            delta,
            end,
            says("tool"),
            says("nope"),
            progress("tool", "lost"),
            progress("nope", "lost"),
            left_running("text"),
            left_running("nope"),
            tool_end("text", None),
            tool_end("nope", None),
            withdrawn,
        ],
    );
    assert_eq!(bench.transcript(&id), before);
    assert!(bench.told().is_empty());
}

#[tokio::test]
async fn a_request_outlives_the_turn_only_with_a_sub_agent_that_may_have_made_it() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(None).await;
    let waiting = |id: &str| {
        let session = bench.session(id);
        (
            session.pending.len(),
            session.questions.len(),
            session.status,
        )
    };
    let asks = || [subagent("a1"), permission("r1"), question("q1")];

    bench.tell(&id, asks());
    bench.tell(&id, [turn_end(true)]);
    assert_eq!(waiting(&id), (1, 1, ChatStatus::Needs));
    // The CLI withdraws what it no longer wants answered.
    let withdrawn = |request_id: &str| Update::PermissionCancelled {
        request_id: request_id.into(),
    };
    bench.tell(&id, [withdrawn("r1"), withdrawn("q1")]);
    assert_eq!(waiting(&id), (0, 0, ChatStatus::Done));

    // Nobody is left who could want an answer.
    bench.tell(&id, [permission("r2"), question("q2")]);
    bench.tell(&id, [tool_end("a1", None), turn_end(true)]);
    assert_eq!(waiting(&id), (0, 0, ChatStatus::Done));

    // This one ran in the foreground, so it ends with the turn that failed.
    let id = bench.start(None).await;
    bench.tell(&id, asks());
    bench.tell(&id, [turn_end(false)]);
    assert_eq!(waiting(&id), (0, 0, ChatStatus::Failed));
}

#[tokio::test]
async fn stop_ends_a_sub_agent_that_waits_for_the_person_after_the_turn() {
    // Also after a turn that failed, where the sub-agent was in the background.
    for ok in [true, false] {
        let bench = Bench::new(like_claude(SILENT));
        let id = bench.start(None).await;
        let in_background = Update::SubagentProgress {
            key: "a1".into(),
            progress: SubagentProgress {
                background: Some(true),
                ..SubagentProgress::default()
            },
        };
        bench.tell(&id, [subagent("a1"), in_background]);
        bench.tell(&id, [permission("r1"), question("q1"), turn_end(ok)]);
        assert_eq!(bench.session(&id).status, ChatStatus::Needs);

        bench.chat.interrupt(&id).unwrap();
        let session = bench.session(&id);
        assert!(session.pending.is_empty() && session.questions.is_empty());
        assert_eq!(session.status, ChatStatus::Idle);
        assert_eq!(session.subagents[0].status, ToolStatus::Stopped);

        // No turn was interrupted, so the next one is not either.
        bench.chat.send(&id, "Go on").await.unwrap();
        bench.tell(&id, [turn_end(true)]);
        assert_eq!(bench.session(&id).status, ChatStatus::Done);
        let last = bench.transcript(&id).items.pop().unwrap();
        let ChatItemBody::Result { interrupted, .. } = last.body else {
            panic!("{last:?}");
        };
        assert!(!interrupted);
    }
}

#[tokio::test]
async fn a_long_chat_drops_its_oldest_items_and_goes_on_without_them() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(None).await;
    bench.tell(
        &id,
        [
            subagent("a1"),
            permission("r1"),
            question("q1"),
            tool("t1"),
            tool_end("t1", Some("0123456789")),
        ],
    );
    assert_eq!(bench.with_state(&id, |state| state.detail_bytes), 10);
    bench.tell(&id, (0..MAX_ITEMS).map(|n| notice(&n.to_string())));

    let transcript = bench.transcript(&id);
    assert_eq!(transcript.items.len(), MAX_ITEMS);
    // Items keep their ids: the first left is the one after the four gone.
    assert_eq!(transcript.items[0].id, "i5");
    assert_eq!(bench.with_state(&id, |state| state.detail_bytes), 0);
    // What still waits for the person does so without its item.
    assert_eq!(transcript.session.status, ChatStatus::Needs);

    // News of what is no longer kept lands nowhere, but the session's own
    // record of it is brought up to date.
    let lost = Update::SubagentText {
        parent: "a1".into(),
        text: "lost".into(),
    };
    let withdrawn = |request_id: &str| Update::PermissionCancelled {
        request_id: request_id.into(),
    };
    bench.tell(
        &id,
        [
            lost,
            progress("a1", "lost"),
            tool_end("a1", None),
            withdrawn("r1"),
            withdrawn("q1"),
        ],
    );
    let after = bench.transcript(&id);
    assert_eq!(after.items, transcript.items);
    assert_eq!(after.session.status, ChatStatus::Idle);
    assert_eq!(after.session.subagents[0].status, ToolStatus::Done);

    // It comes back from disk with the same numbers.
    bench.chat.stop(&id).await.unwrap();
    bench.chat.flush();
    let again = bench.restarted(Some(plain(SILENT)));
    again.tell(&id, [notice("one more")]);
    let last = again.transcript(&id).items.pop().unwrap();
    // One notice said that the agent left, then came this one.
    assert_eq!(last.id, format!("i{}", MAX_ITEMS + 5));
}

#[test]
fn every_kind_of_detail_counts_and_can_be_dropped() {
    let hunk = DiffHunk {
        old_start: 0,
        new_start: 0,
        lines: vec!["+12".into(), "-345".into()],
    };
    let (path, text, truncated) = (|| "a.txt".to_string(), || "1234567".to_string(), false);
    let details = [
        PermissionDetail::Diff {
            path: path(),
            hunks: vec![hunk],
            truncated,
            notes: vec![],
        },
        PermissionDetail::Content {
            path: path(),
            text: text(),
            truncated,
            notes: vec![],
        },
        PermissionDetail::Plan {
            text: text(),
            truncated,
            notes: vec![],
        },
        PermissionDetail::Command {
            text: text(),
            truncated,
            notes: vec![],
        },
        PermissionDetail::Json {
            text: text(),
            truncated,
            notes: vec![],
        },
    ];
    let asked = |detail| ChatItemBody::Permission {
        request_id: "r1".into(),
        tool: "Bash".into(),
        kind: ToolKind::Command,
        target: Some("make".into()),
        calls: Vec::new(),
        status: PermissionStatus::Allowed,
        description: None,
        detail,
        suggestions: Vec::new(),
    };
    let reported = |result| ChatItemBody::Subagent {
        name: "Explore".into(),
        description: None,
        prompt: None,
        status: ToolStatus::Done,
        background: false,
        activity: None,
        tool_uses: None,
        tokens: None,
        duration_ms: None,
        result,
        subagent: None,
        started_at_ms: None,
    };
    let mut full: Vec<ChatItemBody> = details.into_iter().map(|it| asked(Some(it))).collect();
    full.push(reported(Some(text())));
    let mut items: Vec<ChatItem> = full
        .into_iter()
        .map(|body| ChatItem {
            id: "i1".into(),
            at_ms: 0,
            body,
        })
        .collect();
    for item in &items {
        assert_eq!(detail_size(&item.body), 7, "{item:?}");
    }

    let mut total = 42;
    make_room(&mut items, &mut total, 0);
    assert_eq!(total, 0);
    let bare: Vec<ChatItemBody> = items.into_iter().map(|item| item.body).collect();
    let mut expected = vec![asked(None); 5];
    expected.push(reported(None));
    assert_eq!(bare, expected, "only the detail goes");

    // A request that still waits keeps its own, however much there is.
    let mut waits = asked(Some(PermissionDetail::Command {
        text: text(),
        truncated: false,
        notes: vec![],
    }));
    if let ChatItemBody::Permission { status, .. } = &mut waits {
        *status = PermissionStatus::Pending;
    }
    let mut items = vec![ChatItem {
        id: "i1".into(),
        at_ms: 0,
        body: waits.clone(),
    }];
    let mut total = 7;
    make_room(&mut items, &mut total, 0);
    assert_eq!((total, &items[0].body), (7, &waits));
}

#[tokio::test]
async fn a_failed_turn_takes_its_sub_agents_with_it() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(Some("go")).await;
    let nested = Update::Tool {
        key: "t1".into(),
        call: call("Bash"),
        parent: Some("a1".into()),
    };
    bench.tell(&id, [subagent("a1"), nested, turn_end(false)]);
    let transcript = bench.transcript(&id);
    assert_eq!(transcript.session.status, ChatStatus::Failed);
    assert_eq!(transcript.session.subagents[0].status, ToolStatus::Failed);
    let ended: Vec<ToolStatus> = transcript
        .items
        .iter()
        .filter_map(|item| match item.body {
            ChatItemBody::Subagent { status, .. } | ChatItemBody::Tool { status, .. } => {
                Some(status)
            }
            _ => None,
        })
        .collect();
    assert_eq!(ended, vec![ToolStatus::Failed; 2]);
}

#[tokio::test]
async fn usage_limits_replace_the_one_of_the_same_window_and_do_not_pile_up() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(None).await;
    let limit = |window: String, used: f64| RateLimit {
        window,
        utilization: Some(used),
        resets_at_ms: None,
        status: "allowed".into(),
    };
    let many = (0..MAX_LIMITS + 3).map(|n| limit(format!("w{n}"), 0.1));
    bench.tell(&id, [Update::Limits(many.collect())]);
    assert_eq!(bench.session(&id).limits.len(), MAX_LIMITS);

    // Full: a new window has no room, a known one is brought up to date.
    let news = vec![limit("new".into(), 0.5), limit("w1".into(), 0.9)];
    bench.tell(&id, [Update::Limits(news)]);
    let limits = bench.session(&id).limits;
    assert_eq!(limits.len(), MAX_LIMITS);
    assert_eq!(limits[1], limit("w1".into(), 0.9));
    assert!(limits.iter().all(|limit| limit.window != "new"));
}

// ---- Worktrees ----

fn makes_worktree(key: &str, names: Option<&str>) -> Update {
    Update::MakesWorktree {
        key: key.into(),
        names: names.map(str::to_string),
        for_subagent: false,
    }
}

/// A call whose end was never told ends with its turn: it does not count as
/// under way, and so as evidence, for ever after.
#[tokio::test]
async fn a_worktree_call_without_an_end_ends_with_the_turn() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(Some("go")).await;
    bench.tell(&id, [makes_worktree("t1", Some("git worktree add ../new"))]);
    let long_ago = || bench.with_state(&id, |mut state| state.worktree_calls[0].at_ms = 0);
    let evidence = || bench.chat.chats().running("/repos/new", None)[0].evidence;

    long_ago();
    assert_eq!(evidence(), Some(WorktreeEvidence::Named), "under way");
    bench.tell(&id, [turn_end(true)]);
    assert_eq!(evidence(), Some(WorktreeEvidence::Named), "just ended");
    long_ago();
    assert_eq!(evidence(), None);
}

#[tokio::test]
async fn only_the_latest_worktree_calls_are_remembered() {
    let bench = Bench::new(plain(SILENT));
    let id = bench.start(Some("go")).await;
    let calls = (0..=MAX_WORKTREE_CALLS).map(|n| {
        makes_worktree(
            &format!("t{n}"),
            Some(&format!("git worktree add ../wt{n}")),
        )
    });
    bench.tell(&id, calls);
    let evidence = |name: &str| bench.chat.chats().running(name, None)[0].evidence;
    assert_eq!(evidence("/repos/wt1"), Some(WorktreeEvidence::Named));
    assert_eq!(
        evidence(&format!("/repos/wt{MAX_WORKTREE_CALLS}")),
        Some(WorktreeEvidence::Named)
    );
    // The oldest made way: another call may have made it, none names it.
    assert_eq!(evidence("/repos/wt0"), Some(WorktreeEvidence::Made));
}

#[tokio::test]
async fn chats_keep_only_the_worktrees_git_still_lists() {
    let bench = Bench::new(plain(SILENT));
    let path = |name: &str| bench.dir(name).to_str().unwrap().to_string();
    let (wt, main, kept, gone) = (path("wt"), path("main"), path("kept"), path("gone"));
    let id = bench.try_start(None, true).await.unwrap().id;
    let chats = bench.chat.chats();
    // The first worktree a chat like this gets is its home.
    // As the service settles it for a chat waiting for its first worktree:
    // that one is its home; a later one leaves it there.
    let settle = |path: &str| {
        let path = path.to_string();
        move |chat: Gaining| {
            if chat.awaited {
                path
            } else {
                chat.home.to_string()
            }
        }
    };
    chats.add_spawned(&id, &gone, None, settle(&gone));
    chats.add_spawned(&id, &kept, None, settle(&kept));
    assert_eq!(bench.session(&id).home, gone);
    assert_eq!(chats.homes(), vec![wt.clone(), gone.clone()]);

    // Another repository's list says nothing about this chat.
    let before = bench.session(&id);
    assert!(chats.keep_listed(&[bench.dir("else")], &main).is_empty());
    assert_eq!(bench.session(&id), before);

    // Its home is not listed any more: back where it started.
    let listed = [bench.dir("main"), bench.dir("wt"), bench.dir("kept")];
    assert_eq!(chats.keep_listed(&listed, &main), vec![gone]);
    let session = bench.session(&id);
    assert_eq!(session.spawned, vec![kept.clone()]);
    assert_eq!(session.home, wt);

    // Where it started is not either: it is at home in the main worktree.
    let listed = [bench.dir("main"), bench.dir("kept")];
    assert!(chats.keep_listed(&listed, &main).is_empty());
    assert_eq!(bench.session(&id).home, main);

    // Without a list, what is not on disk goes.
    std::fs::remove_dir(&kept).unwrap();
    chats.drop_missing();
    assert!(bench.session(&id).spawned.is_empty());
}

// ---- The chats on disk ----

/// A store with one chat's worth of content to write under any id.
fn store() -> (tempfile::TempDir, Store, impl Fn(&str) -> Saved) {
    let tmp = tempfile::tempdir().unwrap();
    let store = Store::new(tmp.path().join("chats"));
    let saved = |id: &str| {
        let session = serde_json::from_value(serde_json::json!({
            "id": id, "provider": "claude", "worktree": "/wt", "title": "A chat",
            "status": "idle", "running": false, "pending": [], "subagents": [],
            "spawned": [], "started_at_ms": 1, "updated_at_ms": 1, "seq": 1,
        }))
        .unwrap();
        let name = "Claude Code".to_string();
        Saved::new(name, None, session, ChatStatus::Idle, 1, 1, Vec::new())
    };
    (tmp, store, saved)
}

fn listed(store: &Store) -> Vec<String> {
    let chats = store.load_all().0.into_iter();
    chats.map(|saved| saved.session.id).collect()
}

#[test]
fn an_id_that_is_a_path_neither_writes_nor_deletes() {
    let (tmp, store, saved) = store();
    store.write(&saved("good")).unwrap();
    let outside = tmp.path().join("outside.json");
    std::fs::write(&outside, "someone else's").unwrap();
    for id in ["../outside", "", "a/b", ".."] {
        assert!(store.write(&saved(id)).is_err(), "{id:?}");
        store.delete(id);
    }
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "someone else's");
    assert_eq!(listed(&store), vec!["good"]);
}

#[test]
fn a_write_that_fails_leaves_the_chat_as_it_was_saved_before() {
    let (tmp, store, saved) = store();
    store.write(&saved("one")).unwrap();
    // Something is in the way of the temporary file.
    let blocked = tmp.path().join("chats/one.json.tmp");
    std::fs::create_dir(&blocked).unwrap();
    let mut changed = saved("one");
    changed.session.title = "Changed".into();
    assert!(store.write(&changed).is_err());
    assert_eq!(store.load_all(), (vec![saved("one")], true));

    // Nor does it stand in the way of deleting the chat.
    store.delete("one");
    assert!(listed(&store).is_empty());
    assert!(!tmp.path().join("chats/one.json").exists());

    std::fs::remove_dir(&blocked).unwrap();
    store.write(&changed).unwrap();
    assert_eq!(store.load_all(), (vec![changed], true));
}

#[test]
fn many_chats_come_back_whole_oldest_first_without_the_one_that_is_damaged() {
    let (tmp, store, saved) = store();
    // More than there are threads to read them, written newest first.
    let expected: Vec<Saved> = (0..40u64)
        .map(|n| {
            let mut chat = saved(&format!("chat-{n:02}"));
            chat.session.started_at_ms = n;
            chat
        })
        .collect();
    for chat in expected.iter().rev() {
        store.write(chat).unwrap();
    }
    assert_eq!(store.load_all(), (expected.clone(), true));

    std::fs::write(tmp.path().join("chats/chat-17.json"), "{ half a cha").unwrap();
    let (chats, complete) = store.load_all();
    assert!(!complete);
    let mut left = expected;
    left.remove(17);
    assert_eq!(chats, left);
}

#[test]
fn a_write_cut_short_by_a_crash_is_not_taken_for_a_chat() {
    let (tmp, store, saved) = store();
    store.write(&saved("one")).unwrap();
    let whole = std::fs::read(tmp.path().join("chats/one.json")).unwrap();
    std::fs::write(tmp.path().join("chats/two.json.tmp"), whole).unwrap();
    assert_eq!(listed(&store), vec!["one"]);
}

#[test]
fn a_chats_directory_that_is_not_one_reads_as_no_chats() {
    let (tmp, store, saved) = store();
    assert!(listed(&store).is_empty(), "nothing was ever saved");
    std::fs::write(tmp.path().join("chats"), "in the way").unwrap();
    assert!(listed(&store).is_empty());
    assert!(store.write(&saved("one")).is_err());
}

#[tokio::test]
async fn a_chat_that_cannot_be_saved_goes_on_and_is_saved_once_it_can() {
    let bench = Bench::new(plain(ANSWERS));
    std::fs::create_dir_all(bench.tmp.path().join("data/agents")).unwrap();
    std::fs::write(bench.chats_dir(), "in the way").unwrap();
    let id = bench.start(Some("one")).await;
    bench.until_done(&id).await;
    bench.chat.flush();
    assert!(bench.chats_dir().is_file());

    std::fs::remove_file(bench.chats_dir()).unwrap();
    bench.chat.send(&id, "two").await.unwrap();
    let transcript = bench.until(&id, |it| said(it).len() == 2).await;
    let transcript = match transcript.session.status {
        ChatStatus::Done => transcript,
        _ => bench.until_done(&id).await,
    };
    bench.chat.flush();
    // All of it, not only what was new.
    let saved = bench.saved(&id);
    assert_eq!(
        saved["items"],
        serde_json::to_value(&transcript.items).unwrap()
    );
}

/// The task that writes changed chats waits a moment before it does. The
/// service going away ends that wait, and nothing is written after it.
#[tokio::test]
async fn the_writing_task_ends_with_the_service() {
    let (tmp, store, _) = store();
    let store = Arc::new(store);
    let task = tokio::spawn(save_when_dirty(store.clone(), Arc::default()));
    store.mark("one");
    // Lets the task get to its wait.
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    store.close();
    tokio::time::timeout(Duration::from_secs(30), task)
        .await
        .expect("the task goes on")
        .unwrap();
    assert!(!tmp.path().join("chats").exists());
    assert!(store.take_dirty().contains("one"), "it was not written");
}

// ---- Saving again after a failure ----

const SECOND: Duration = Duration::from_secs(1);

/// Two chats, and a store of their own that only this test writes to: the
/// service's saves go elsewhere.
struct Saving {
    bench: Bench,
    store: Arc<Store>,
    /// The chat that will not be written while [`Saving::block`] is in force.
    bad: String,
    good: String,
}

impl Saving {
    async fn new(first_retry: Option<Duration>) -> Self {
        let bench = Bench::new(plain(SILENT));
        let (bad, good) = (bench.start(None).await, bench.start(None).await);
        let mut store = Store::new(bench.dir("saved"));
        store.first_retry = first_retry.unwrap_or(store.first_retry);
        let store = Arc::new(store);
        Self {
            bench,
            store,
            bad,
            good,
        }
    }

    fn obstacle(&self) -> PathBuf {
        self.bench
            .dir("saved")
            .join(format!("{}.json.tmp", self.bad))
    }

    /// Puts a directory where the bad chat's temporary file goes.
    fn block(&self) {
        std::fs::create_dir(self.obstacle()).unwrap();
    }

    fn unblock(&self) {
        std::fs::remove_dir(self.obstacle()).unwrap();
    }

    fn save(&self, which: Save, now: Instant) {
        save_dirty(&self.store, &self.bench.chat.sessions, which, now);
    }

    fn is_saved(&self, id: &str) -> bool {
        self.bench.dir("saved").join(format!("{id}.json")).exists()
    }
}

/// Polls until `done`. The limit only stops a test that will never get there.
async fn eventually(done: impl Fn() -> bool) {
    for _ in 0..12_000 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("it never happened");
}

#[tokio::test]
async fn a_chat_that_could_not_be_saved_is_saved_later_without_another_change() {
    let s = Saving::new(Some(Duration::from_millis(1))).await;
    s.block();
    let task = tokio::spawn(save_when_dirty(
        s.store.clone(),
        s.bench.chat.sessions.clone(),
    ));
    s.store.mark_now(&s.bad);
    let failing = || !s.store.retries(None).is_empty();
    eventually(failing).await;
    assert!(!s.is_saved(&s.bad));

    // The disk is fine again. Nothing else happens to the chat.
    s.unblock();
    eventually(|| s.is_saved(&s.bad) && !failing()).await;
    s.store.close();
    task.await.unwrap();
}

/// [`Service::flush`] can be what fails, while the writing task sleeps.
#[tokio::test]
async fn a_failure_outside_the_writing_task_is_tried_again_by_it() {
    let s = Saving::new(Some(Duration::from_millis(1))).await;
    let task = tokio::spawn(save_when_dirty(
        s.store.clone(),
        s.bench.chat.sessions.clone(),
    ));
    // Lets the task find that there is nothing to do.
    for _ in 0..5 {
        tokio::task::yield_now().await;
    }
    s.store.write_failed(&s.bad, Instant::now());
    eventually(|| s.is_saved(&s.bad)).await;
    s.store.close();
    task.await.unwrap();
}

#[tokio::test]
async fn the_wait_doubles_up_to_a_minute_and_starts_over_after_a_success() {
    let s = Saving::new(None).await;
    s.block();
    let mut now = Instant::now();
    s.store.mark(&s.bad);
    s.save(Save::Due, now);
    for wait in [1, 2, 4, 8, 16, 32, 60, 60] {
        let due = now + wait * SECOND;
        let early = due - Duration::from_millis(1);
        assert!(s.store.retries(Some(early)).is_empty(), "{wait}");
        assert_eq!(
            s.store.retries(Some(due)),
            std::slice::from_ref(&s.bad),
            "{wait}"
        );
        now = due;
        s.save(Save::Due, now);
    }

    // Not tried before its time, even now that it would work.
    s.unblock();
    s.save(Save::Due, now + 59 * SECOND);
    assert!(!s.is_saved(&s.bad));
    s.save(Save::Due, now + 60 * SECOND);
    assert!(s.is_saved(&s.bad));
    assert!(s.store.retries(None).is_empty());

    s.block();
    s.store.mark(&s.bad);
    s.save(Save::Due, now);
    assert_eq!(
        s.store.retries(Some(now + SECOND)),
        std::slice::from_ref(&s.bad)
    );
}

#[tokio::test]
async fn a_new_change_does_not_wait_for_the_next_try() {
    let s = Saving::new(None).await;
    s.block();
    let now = Instant::now();
    s.store.mark(&s.bad);
    s.save(Save::Due, now);
    s.unblock();
    s.store.mark(&s.bad);
    s.save(Save::Due, now);
    assert!(s.is_saved(&s.bad));
    assert!(s.store.retries(None).is_empty());
}

#[tokio::test]
async fn a_chat_that_cannot_be_saved_does_not_hold_up_another() {
    let s = Saving::new(None).await;
    s.block();
    let now = Instant::now();
    s.store.mark(&s.bad);
    s.save(Save::Due, now);
    // While the one waits, and in the same pass as it fails again.
    for later in [Duration::ZERO, SECOND] {
        s.store.mark(&s.good);
        s.save(Save::Due, now + later);
        assert!(s.is_saved(&s.good));
        assert_eq!(s.store.retries(None), std::slice::from_ref(&s.bad));
        let file = s.bench.dir("saved").join(format!("{}.json", s.good));
        std::fs::remove_file(file).unwrap();
    }
}

#[tokio::test]
async fn a_chat_removed_while_it_waits_is_not_written_back() {
    let bench = Bench::new(plain(SILENT));
    std::fs::create_dir_all(bench.tmp.path().join("data/agents")).unwrap();
    std::fs::write(bench.chats_dir(), "in the way").unwrap();
    let id = bench.start(None).await;
    bench.chat.flush();
    assert_eq!(bench.chat.store.retries(None), std::slice::from_ref(&id));

    bench.chat.remove(&id).await.unwrap();
    assert!(bench.chat.store.retries(None).is_empty());
    std::fs::remove_file(bench.chats_dir()).unwrap();
    bench.chat.flush();
    assert!(!bench.chats_dir().exists());

    // Nor if it left the list but a try was still to come.
    let s = Saving::new(None).await;
    s.store.write_failed("gone", Instant::now());
    s.save(Save::All, Instant::now());
    assert!(!s.is_saved("gone"));
    assert!(s.store.retries(None).is_empty());
}

#[tokio::test]
async fn shutting_down_tries_a_failed_chat_at_once_and_then_no_more() {
    for works in [true, false] {
        let s = Saving::new(None).await;
        s.block();
        let now = Instant::now();
        s.store.mark(&s.bad);
        s.save(Save::Due, now);
        if works {
            s.unblock();
        }
        s.store.freeze();
        let last = s
            .bench
            .with_state(&s.bad, |state| last_copy(state, &s.store));
        write_last(&s.store, &s.bench.chat.sessions, last);
        assert_eq!(s.is_saved(&s.bad), works);
        assert!(!s.store.unsaved(&s.bad));
        s.store.mark(&s.good);
        s.save(Save::All, now);
        assert!(!s.is_saved(&s.good), "nothing but last copies any more");
    }
}

#[test]
fn a_failure_is_news_once_and_so_is_its_end() {
    let (_tmp, store, _) = store();
    let now = Instant::now();
    assert!(!store.forget_failure("one"), "it never failed");
    assert!(store.write_failed("one", now));
    assert!(!store.write_failed("one", now));
    assert!(store.write_failed("two", now), "each chat has its own");
    assert!(store.forget_failure("one"));
    assert!(!store.forget_failure("one"));
}

#[path = "workflow_tests.rs"]
mod workflows;
