//! Chat sessions: an agent CLI run as a structured conversation.
//!
//! The CLI runs as a plain child process (no terminal) speaking JSON lines on
//! its standard input and output. A [`ChatAdapter`] knows one provider's
//! dialect: how to start it, and how to translate its lines into [`Update`]s
//! and our requests into lines. Everything else is provider-neutral and lives
//! here: the transcript, the session status, permission requests and events.
//!
//! Credentials: the child inherits the daemon's environment and signs in by
//! itself, exactly as it would in a terminal. Nothing here reads, stores or
//! logs a credential, and a line from the CLI is never logged or kept whole.
//!
//! Chats outlive the daemon: each is written to `data_dir/agents/chats/` (see
//! [`store`]) and listed again under the same id when the service is built.
//! One that was in a turn is carried on: the CLI is started again with the
//! adapter's [`ChatAdapter::resume_args`], in the mode and with the model it
//! had, and the turn that was cut short is picked up with
//! [`CONTINUE_MESSAGE`]. The others are asleep (see [`housekeeping`], which
//! also shuts idle agents down). A chat that is asleep or has ended is
//! started again the same way by the next message sent to it, for as long as
//! it is [`ChatSession::resumable`].

pub mod acp;
mod awake;
pub mod claude;
pub mod codex;
mod commands;
mod fork;
mod housekeeping;
mod images;
#[cfg(unix)]
mod leftovers;
mod limit;
mod line_diff;
mod mcp;
mod monitor;
mod plan;
mod pull_step;
mod shell;
mod store;
mod usage;
mod workflow;
mod workflow_transcript;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{Duration, Instant};

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStderr, ChildStdin, ChildStdout};
use tokio::sync::{mpsc, oneshot, watch, Notify};
use workspace_protocol::agents::{
    AnswerPermission, AnswerQuestion, ChatActivity, ChatCommand, ChatDeltaEvent, ChatImageRef,
    ChatItem, ChatItemBody, ChatItemEvent, ChatMode, ChatQuestion, ChatSession, ChatStatus,
    ChatTranscript, ContextUsage, DiffHunk, McpServer, NoticeLevel, PendingPermission,
    PendingQuestion, PermissionDecision, PermissionDetail, PermissionStatus, PermissionSuggestion,
    PullStepKind, QuestionAnswer, QuestionStatus, RateLimit, StartChat, SubagentSummary, ToolKind,
    ToolStatus, TranscriptMissing, WorkflowAgentStatus, WorkflowTranscript,
};

use super::models::{check_effort, validate_effort, validate_model};
use super::{
    find_definition, locate_installed, now_ms, real_if_there, same_place, takes_model,
    validate_title, validate_worktree, CommandRunner, ProviderDef,
};
use crate::{Context, Error, EventBus, Result};
use commands::CommandLists;
use fork::{Lineage, Point};
use housekeeping::{keep_house, stay_awake, Housekeeper};
pub use images::ImageData;
use store::{Saved, Store};
use workflow::WorkflowProgress;

/// Topic of every event published here.
pub const TOPIC: &str = "agent_chat";

/// Longest message accepted, in bytes. It travels on the CLI's standard input,
/// so the command-line limit of terminal sessions does not apply.
const MAX_MESSAGE_BYTES: usize = 256 * 1024;
const MAX_DENY_MESSAGE_CHARS: usize = 2000;
/// Items kept per session. Older ones are dropped from the daemon's copy.
const MAX_ITEMS: usize = 5000;
/// Longest line read from an agent. A real one can be long: it can hold the
/// pictures or the document a tool returned, tens of megabytes in base64.
const MAX_LINE_BYTES: usize = 64 * 1024 * 1024;
/// Room kept for the next line after a longer one, and how much is kept of one
/// that is too long.
const KEPT_LINE_BYTES: usize = 64 * 1024;
/// How long a stopped agent gets to leave by itself before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(2);
/// How long the daemon waits at its end for the agents to leave: their grace,
/// and time to end what one that had to be killed was running.
const LEAVE_LIMIT: Duration = Duration::from_secs(3);
const _: () = assert!(LEAVE_LIMIT.as_millis() > STOP_GRACE.as_millis());
/// How long output is still read after the process has gone (a child of the
/// agent can hold the pipe open).
const DRAIN_LIMIT: Duration = Duration::from_secs(2);
/// How much of the agent's error output is kept to explain a crash.
const STDERR_TAIL_BYTES: usize = 2000;
/// How long a changed transcript waits before it is written, so that a stream
/// of text is a few writes and not one per piece. A change to the session
/// itself does not wait.
const SAVE_DELAY: Duration = Duration::from_millis(750);
/// Added to a restored session's event counter. What was saved can be a
/// moment behind what a client last saw; the gap keeps every new event newer
/// than anything from before the restart.
const RESTORE_SEQ_GAP: u64 = 100_000;
/// How much detail (tool output, diffs, what a permission request asked for)
/// one chat keeps, in bytes. Past it the oldest items lose theirs: the rows
/// stay, what was behind them goes.
const MAX_DETAIL_BYTES: usize = 4 * 1024 * 1024;
/// Longest provider session id kept.
const MAX_PROVIDER_SESSION_CHARS: usize = 128;

/// Sent to an agent that was in the middle of a turn when the daemon stopped,
/// once it is running again. It is shown in the transcript as the message it
/// is, which also tells the reader what happened.
pub const CONTINUE_MESSAGE: &str =
    "The app was closed during this turn. Continue from where you left off.";

/// A tool call in provider-neutral terms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    /// The provider's own name for the tool.
    pub tool: String,
    pub kind: ToolKind,
    pub target: Option<String>,
    /// What the call is for, in the agent's own words. None if it did not say.
    pub description: Option<String>,
    /// One line more than the target says. See `ChatItemBody::Tool::summary`.
    pub summary: Option<String>,
}

/// What one line from an agent means. `key` is the provider's id for a text
/// block or a tool call; it ties the start of something to its end.
#[derive(Debug, Clone, PartialEq)]
pub enum Update {
    Model(String),
    /// The agent answered a change of model we asked for (`None`: back to its
    /// default): it took it, or refused it.
    ModelChange {
        model: Option<String>,
        accepted: bool,
    },
    /// The same for a change of effort.
    EffortChange {
        effort: Option<String>,
        accepted: bool,
    },
    /// The effort level the agent says it works at. `None`: its model has none.
    EffortInUse(Option<String>),
    /// The agent's MCP servers and how they are.
    Mcp(Vec<McpServer>),
    /// The mode the agent says it is in now.
    Mode(ChatMode),
    /// The provider's own id for this conversation: what
    /// [`ChatAdapter::resume_args`] takes to carry it on in a new process.
    ProviderSession(String),
    /// More text of the answer being streamed.
    TextDelta {
        key: String,
        text: String,
    },
    /// The text block is complete. `text` replaces what was streamed, if given.
    TextEnd {
        key: String,
        text: Option<String>,
    },
    Tool {
        key: String,
        call: ToolCall,
        /// Key of the sub-agent that made the call.
        parent: Option<String>,
    },
    Subagent {
        key: String,
        name: String,
        description: Option<String>,
        /// The task as the agent wrote it for the sub-agent.
        prompt: Option<String>,
        /// Key of the sub-agent that started this one.
        parent: Option<String>,
        /// It was started to run in the background.
        background: bool,
    },
    /// The agent called for a workflow. [`Update::ToolEnd`] ends it.
    Workflow {
        key: String,
        name: String,
    },
    /// News of a workflow.
    WorkflowProgress {
        key: String,
        progress: WorkflowProgress,
    },
    /// The folder in which the provider says it writes what a workflow's
    /// agents say and do. It stays with the daemon.
    WorkflowFolder {
        key: String,
        dir: String,
    },
    /// Something a sub-agent said. `parent` is the key of its
    /// [`Update::Subagent`].
    SubagentText {
        parent: String,
        text: String,
    },
    /// The agent started something that creates a git worktree: a shell
    /// command with `git worktree add`, or the harness's own worktree tool.
    /// Comes before the `Tool` or `Subagent` of the same call.
    MakesWorktree {
        /// Key of the call, as in `Tool`, `Subagent` and `ToolEnd`.
        key: String,
        /// The text in which the new worktree's name is to be found, if the
        /// call says it: the command, or the name given to the tool.
        names: Option<String>,
        /// The worktree is for a sub-agent to work in, not for the agent
        /// itself: a sub-agent given a worktree of its own, or a call a
        /// sub-agent made.
        for_subagent: bool,
    },
    /// A tool call or a sub-agent ended.
    ToolEnd {
        key: String,
        status: ToolStatus,
        added: Option<u32>,
        removed: Option<u32>,
        /// What it printed or answered, already cut to fit.
        output: Option<String>,
        /// What it changed in a file, already cut to fit.
        diff: Option<Vec<DiffHunk>>,
        diff_truncated: bool,
    },
    Permission {
        request_id: String,
        call: ToolCall,
        /// What it is for, in the provider's words.
        description: Option<String>,
        /// What exactly is asked, already cut to fit.
        detail: Option<PermissionDetail>,
        /// Ways to not be asked again in this chat. The codec keeps what
        /// each stands for and takes its id in [`ChatCodec::answer`].
        suggestions: Vec<PermissionSuggestion>,
    },
    /// A [`Update::Permission`] whose provider names the calls it is about, by
    /// their keys. One update, so that the two cannot come apart.
    PermissionAbout {
        about: Vec<String>,
        permission: Box<Update>,
    },
    /// The agent withdrew a permission request.
    PermissionCancelled {
        request_id: String,
    },
    TurnEnd {
        ok: bool,
        error: Option<String>,
        duration_ms: Option<u64>,
        cost_usd: Option<f64>,
        /// What started the turn, when it was not a user message: the
        /// provider's word for it (`task-notification`: a background task
        /// ended and woke the agent). `None`: a user message did.
        origin: Option<String>,
        /// What this turn alone cost, tokens written and steps taken.
        turn_cost_usd: Option<f64>,
        output_tokens: Option<u64>,
        num_turns: Option<u32>,
    },
    /// Something the harness or a hook says to the person. `once`: not said
    /// again if the transcript already has it (a start hook runs again each
    /// time the conversation is carried on in a new process).
    Notice {
        text: String,
        level: NoticeLevel,
        once: bool,
    },
    /// The slash commands the agent takes, all of them: the list replaces
    /// the one before.
    Commands(Vec<ChatCommand>),
    /// The agent says that it holds a message sent while it works (see
    /// [`ChatCodec::hold`]).
    Holds,
    /// The agent took a message it held. `into_turn`: it reads it in the
    /// turn that runs, which then answers it too; else the message starts a
    /// turn of its own.
    Taken {
        id: String,
        into_turn: bool,
    },
    /// The answer to [`ChatCodec::withdraw`]. `done`: the agent no longer
    /// has the message and will not read it. Else it had taken it already.
    Withdrawn {
        id: String,
        done: bool,
    },
    /// A line to write back to the agent.
    Send(String),
    /// The line could not be understood. It is counted and skipped.
    Malformed,
    /// The agent is working on a turn. Said for every turn, also for one the
    /// agent starts by itself (a background task ended and woke it), and more
    /// than once in a turn.
    TurnStart,
    /// The agent asks the person to choose. The codec keeps what it needs
    /// to word the answer, and takes it in [`ChatCodec::answer_question`].
    Question {
        request_id: String,
        questions: Vec<ChatQuestion>,
    },
    /// News of a running sub-agent. Only what is `Some` changes.
    SubagentProgress {
        key: String,
        progress: SubagentProgress,
    },
    /// A command was left running in the background: its call is not over,
    /// whatever the turn does. A later [`Update::ToolEnd`] ends it.
    ToolBackground {
        key: String,
    },
    /// What the agent is doing right now, beyond working. `None`: nothing
    /// in particular (any more).
    Activity(Option<ChatActivity>),
    /// Tokens the agent has written in this turn so far (see
    /// `ChatSession::turn_tokens`).
    TurnTokens(u64),
    /// How full the context window is now.
    Context(ContextUsage),
    /// The account's usage limits. Each replaces what was known of its
    /// window.
    Limits(Vec<RateLimit>),
    /// A usage limit refused the turn that has just ended ([`Update::TurnEnd`]
    /// comes first). It resets then, if the provider said when.
    LimitReached {
        resets_at_ms: Option<u64>,
    },
    /// The agent says it is in a mode the app does not offer, named in the
    /// provider's word. [`Update::Mode`] says it is in a known one again.
    OtherMode(String),
    /// Whether the person's own settings have the agent act without asking,
    /// in every mode.
    NeverAsks(bool),
    /// The conversation now ends with the message the provider calls this:
    /// what [`ChatAdapter::fork_args`] takes to copy it up to here. Comes
    /// after the updates of the line it was read from.
    At(String),
}

/// What is new about a running sub-agent, in [`Update::SubagentProgress`].
#[derive(Debug, Clone, PartialEq, Default)]
pub struct SubagentProgress {
    /// The provider says it has begun.
    pub started: bool,
    pub background: Option<bool>,
    /// What it is doing now, one line.
    pub activity: Option<String>,
    pub tool_uses: Option<u32>,
    pub tokens: Option<u64>,
    pub duration_ms: Option<u64>,
    /// Its final report, already cut to fit.
    pub result: Option<String>,
}

/// One provider's chat dialect.
pub trait ChatAdapter: Send + Sync {
    /// Arguments that start the CLI as a chat.
    fn args(&self) -> Vec<String>;
    /// Arguments added after [`ChatAdapter::args`] to carry on the
    /// conversation the provider calls `session_id` (see
    /// [`Update::ProviderSession`]) in a new process. `None`: this provider
    /// cannot do that, and its chats end with the daemon.
    fn resume_args(&self, _session_id: &str) -> Option<Vec<String>> {
        None
    }
    /// Arguments added after [`ChatAdapter::args`] to start on a copy of the
    /// conversation the provider calls `session_id`, under an id of its own,
    /// which leaves that conversation as it is. The copy ends with the
    /// message the provider calls `at` (see [`Update::At`]); `None`: with the
    /// last one. `None` back: this provider cannot do that, and its chats
    /// cannot be forked or rewound. A provider that is told in the
    /// conversation has no arguments for it: see [`Beginning::copy`].
    fn fork_args(&self, _session_id: &str, _at: Option<&str>) -> Option<Vec<String>> {
        None
    }
    /// Whether the person's own settings for the CLI have it act without
    /// asking, in every mode, as they are now.
    fn never_asks(&self) -> bool {
        false
    }
    /// Arguments of a command that prints the account's usage limits, for a
    /// provider whose chats do not tell them. It must cost nothing of them.
    fn limits_args(&self) -> Option<Vec<String>> {
        None
    }
    /// Whether to run it after a turn that ended with `error`, which is empty
    /// for one that went well. Not when nobody is signed in.
    fn limits_after(&self, _error: &str) -> bool {
        true
    }
    /// What that command said of the limits that `model` counts against.
    fn limits(&self, _output: &[u8], _model: Option<&str>) -> Vec<RateLimit> {
        Vec::new()
    }
    /// The mode a chat starts in. `None`: this provider has no modes.
    fn default_mode(&self) -> Option<ChatMode> {
        None
    }
    /// The modes a chat can be in, if it has any.
    fn modes(&self) -> &'static [ChatMode] {
        &[
            ChatMode::Auto,
            ChatMode::Ask,
            ChatMode::AcceptEdits,
            ChatMode::Plan,
        ]
    }
    /// Arguments added after [`ChatAdapter::args`] to start in `mode`.
    fn mode_args(&self, _mode: ChatMode) -> Vec<String> {
        Vec::new()
    }
    /// True if a message can carry pictures: the codec then has
    /// [`ChatCodec::message_with_images`].
    fn takes_images(&self) -> bool {
        false
    }
    /// The effort levels the CLI has, for a model whose own are not known.
    /// Empty: this provider has no such thing.
    fn effort_levels(&self) -> &'static [&'static str] {
        &[]
    }
    /// Arguments added after [`ChatAdapter::args`] to start at a level.
    fn effort_args(&self, _effort: &str) -> Vec<String> {
        Vec::new()
    }
    /// The CLI is told the model and the effort in the conversation (see
    /// [`ChatCodec::begin`]), not on its command line.
    fn told_in_conversation(&self) -> bool {
        false
    }
    /// A translator for one session in `worktree`.
    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec>;
    /// [`ChatAdapter::resume_args`] find the conversation by its id from any
    /// worktree of the repository, not only from the directory it was
    /// started in. Then a chat whose home is another worktree is carried on
    /// there. False: always where it was started.
    fn resumes_anywhere(&self) -> bool {
        false
    }
}

/// Where a copy of a conversation ends.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CopyUpTo {
    /// Right after what the provider calls this ([`Update::At`]).
    At(String),
    End,
}

/// How the conversation of a process that was just started begins.
#[derive(Debug, Clone, Default)]
pub struct Beginning {
    /// The conversation to carry on, by the provider's id. `None`: a new one.
    pub session: Option<String>,
    /// Begin on a copy of `session` instead, under an id of its own, as
    /// [`ChatAdapter::fork_args`] says it.
    pub copy: Option<CopyUpTo>,
    /// What was asked for. `None`: the provider's default.
    pub model: Option<String>,
    pub effort: Option<String>,
    /// `None`: the provider has no modes.
    pub mode: Option<ChatMode>,
}

/// The mode a chat starts in. One that the provider does not have is its
/// usual one.
fn starting_mode(adapter: &dyn ChatAdapter, asked: Option<ChatMode>) -> Option<ChatMode> {
    let usual = adapter.default_mode()?;
    let has = |mode: &ChatMode| adapter.modes().contains(mode);
    Some(asked.filter(has).unwrap_or(usual))
}

/// Translates between one running agent's lines and ours. Must not panic on
/// any input.
pub trait ChatCodec: Send {
    /// Called once, before [`ChatCodec::hello`]. For a provider that is told
    /// these things in the conversation: the others have them on the command
    /// line.
    fn begin(&mut self, _how: Beginning) {}
    /// Lines written to the agent as soon as it has started, before any
    /// message: what the provider needs to be asked once per process.
    fn hello(&mut self) -> Vec<String> {
        Vec::new()
    }
    /// What can be told of a line that was too long to be read, from how it
    /// starts: at least that it ended the turn, or the chat works for ever.
    fn decode_cut(&mut self, _start: &str) -> Vec<Update> {
        Vec::new()
    }
    /// What one line of the agent's output means.
    fn decode(&mut self, line: &str) -> Vec<Update>;
    /// The line that sends a user message. Empty: the agent cannot take it
    /// yet, and the codec sends it later with [`Update::Send`]. Then every
    /// message still gets its own [`Update::TurnEnd`].
    fn user_message(&mut self, text: &str) -> String;
    /// The line that sends a user message with pictures. `text` is empty
    /// when it is pictures alone. Only asked of a provider that
    /// [`ChatAdapter::takes_images`].
    fn message_with_images(&mut self, text: &str, _images: &[ImageData]) -> String {
        self.user_message(text)
    }
    /// `line`, a user message made by this codec, as the agent is sent it
    /// while it works on a turn, to hold as `id` (a UUID) until its next
    /// step. [`Update::Taken`] says when it reads it. `None`: this agent
    /// takes no message during a turn, or has not said yet that it does
    /// ([`Update::Holds`]).
    fn hold(&mut self, _line: &str, _id: &str) -> Option<String> {
        None
    }
    /// The line that takes back a message the agent holds, answered with
    /// [`Update::Withdrawn`]. `None`: it does not hold one called `id`.
    fn withdraw(&mut self, _id: &str) -> Option<String> {
        None
    }
    /// The line that interrupts the current turn, if the provider has one.
    /// Empty: the codec sends it when it can, with [`Update::Send`].
    fn interrupt(&mut self) -> Option<String>;
    /// Whether a copy of a conversation can only end with a turn that has
    /// ended. [`Update::At`] then comes at the end of each, and only there.
    fn copies_ended_turns_only(&self) -> bool {
        false
    }
    /// The line that changes the mode of the running agent, if the provider
    /// has modes.
    fn set_mode(&mut self, _mode: ChatMode) -> Option<String> {
        None
    }
    /// The line that changes the model of the running agent (`None`: back to
    /// its default), if the provider can change it while it runs.
    fn set_model(&mut self, _model: Option<&str>) -> Option<String> {
        None
    }
    /// The line that changes the effort level of the running agent (`None`:
    /// back to its default), if the provider can change it while it runs.
    fn set_effort(&mut self, _effort: Option<&str>) -> Option<String> {
        None
    }
    /// The line that asks how the agent's MCP servers are, or that has it
    /// connect to one of them again and then say so.
    fn mcp(&mut self, _reconnect: Option<&str>) -> Option<String> {
        None
    }
    /// The line that answers a permission request. `None` if the request is
    /// not known (any more). `suggestion`: with `Allow`, the id of one of
    /// the request's suggestions, to also not be asked the same again.
    fn answer(
        &mut self,
        request_id: &str,
        decision: PermissionDecision,
        message: Option<&str>,
        suggestion: Option<&str>,
    ) -> Option<String>;
    /// What a pending permission request to use `tool` asks for, without the
    /// limits that keep it small in the transcript: `truncated` when it is
    /// too much to show at all. `None` if it is not known (any more).
    fn whole_request(&self, _request_id: &str, _tool: &str) -> Option<PermissionDetail> {
        None
    }
    /// The line that answers a question to the person. `answers`: for each
    /// question, in the order of [`Update::Question`], what was chosen or
    /// said; `None`: the person dismissed it. `None` back if the request is
    /// not known (any more).
    fn answer_question(
        &mut self,
        _request_id: &str,
        _answers: Option<&[Vec<String>]>,
    ) -> Option<String> {
        None
    }
    /// `line`, a user message made by [`ChatCodec::user_message`], with
    /// something for the agent to read before the user's words, kept apart
    /// from them (a slash command stays one). `None`: this provider cannot.
    fn add_context(&mut self, _line: &str, _context: &str) -> Option<String> {
        None
    }
    /// The agent has something under way, or planned, that ends with its
    /// process and that the transcript does not show: it is not shut down
    /// for being idle.
    fn has_work(&self) -> bool {
        false
    }
    /// Asked while no turn of the chat runs: a sub-agent goes on, and
    /// [`ChatCodec::interrupt_rest`] can end that.
    fn still_works(&self) -> bool {
        false
    }
    /// The lines that end what sub-agents do while no turn of the chat runs.
    fn interrupt_rest(&mut self) -> Vec<String> {
        Vec::new()
    }
}

/// The providers that can chat, by provider id. Only built-in providers are
/// looked up here.
pub fn builtin_adapters() -> HashMap<String, Arc<dyn ChatAdapter>> {
    let mut adapters: HashMap<String, Arc<dyn ChatAdapter>> = HashMap::new();
    adapters.insert("claude".to_string(), Arc::new(claude::ClaudeAdapter));
    adapters.insert("codex".to_string(), Arc::new(codex::CodexAdapter));
    adapters.insert("agy".to_string(), Arc::new(acp::AntigravityAdapter));
    adapters
}

pub struct Service {
    ctx: Context,
    launcher: Arc<Launcher>,
    /// In start order.
    sessions: Arc<StdMutex<Vec<Arc<Entry>>>>,
    store: Arc<Store>,
    commands: Arc<CommandLists>,
    /// Where the pictures of messages are kept.
    images: images::Folder,
    keeper: Arc<Housekeeper>,
}

/// What it takes to start a provider's CLI. Shared with the tasks that carry
/// restored chats on.
struct Launcher {
    /// The daemon is going away: no agent is started any more.
    closing: AtomicBool,
    agents_dir: PathBuf,
    runner: Arc<dyn CommandRunner>,
    adapters: HashMap<String, Arc<dyn ChatAdapter>>,
}

/// A started CLI and its pipes.
struct Agent {
    child: Child,
    stdin: ChildStdin,
    stdout: ChildStdout,
    stderr: ChildStderr,
}

impl Launcher {
    /// An error once the daemon is going away.
    fn open(&self) -> Result<()> {
        match self.closing.load(Ordering::Acquire) {
            true => Err(Error::other("the app is closing")),
            false => Ok(()),
        }
    }

    /// The adapter for a provider, if it can chat. User-defined providers
    /// cannot: nothing says which dialect they speak.
    fn adapter(&self, provider_id: &str, builtin: bool) -> Option<Arc<dyn ChatAdapter>> {
        builtin.then(|| self.adapters.get(provider_id).cloned())?
    }

    /// The program of a provider that is built in, if it is installed.
    fn limits_program(&self, provider_id: &str) -> Option<PathBuf> {
        let provider = find_definition(&self.agents_dir, provider_id).ok()?;
        self.adapter(&provider.id, provider.builtin)?;
        self.runner.locate(&provider.program)
    }

    fn spawn(
        &self,
        provider_name: &str,
        program: &str,
        args: impl Iterator<Item = String>,
        worktree: &str,
    ) -> Result<Agent> {
        self.open()?;
        let mut command = tokio::process::Command::new(program);
        command
            .args(args)
            .current_dir(worktree)
            .envs(self.runner.env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = crate::process::spawn(&mut command)
            .map_err(|error| Error::other(format!("could not start {provider_name}: {error}")))?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(Error::other("the agent's pipes could not be opened"));
        };
        Ok(Agent {
            child,
            stdin,
            stdout,
            stderr,
        })
    }
}

/// What it takes to run a chat's agent again on the conversation it had.
struct Prepared {
    provider: ProviderDef,
    adapter: Arc<dyn ChatAdapter>,
    program: String,
    resume_args: Vec<String>,
    /// Where the agent is started: the chat's home when the provider finds
    /// the conversation from there and the home is a directory, else the
    /// worktree the chat was started in.
    place: String,
    /// Why `place`, for the log.
    why: &'static str,
}

impl Launcher {
    /// Checks that a chat's agent can be started again on the conversation
    /// the provider calls `provider_session`, and gathers what that takes. It
    /// is started in `home` (the chat's home, when another worktree than
    /// `worktree`) if the provider finds the conversation from there
    /// ([`ChatAdapter::resumes_anywhere`]) and `home` is a directory, else in
    /// `worktree`, where it was started. The error is the reason, as the end
    /// of a sentence. `asked`: something was said in the chat, so there is a
    /// conversation to pick up. `start`: the chat is a copy that has no
    /// conversation of its own yet, and this is where it begins.
    fn prepare(
        &self,
        provider_id: &str,
        worktree: &str,
        home: &str,
        provider_session: Option<&str>,
        asked: bool,
        start: Option<&Point>,
    ) -> std::result::Result<Prepared, String> {
        let provider = find_definition(&self.agents_dir, provider_id)
            .map_err(|_| "its agent provider is no longer set up".to_string())?;
        let adapter = self
            .adapter(&provider.id, provider.builtin)
            .ok_or_else(|| format!("{} cannot run as a chat any more", provider.name))?;
        let program =
            locate_installed(self.runner.as_ref(), &provider).map_err(|error| reason(&error))?;
        let is_directory = |path: &str| {
            Path::new(path).is_absolute()
                && std::fs::metadata(path).is_ok_and(|metadata| metadata.is_dir())
        };
        let (place, why) = resume_choice(adapter.as_ref(), worktree, home, provider_session);
        if !is_directory(place) {
            return Err(format!(
                "worktree \"{place}\" is not a directory on this machine"
            ));
        }
        let copied = start.and_then(|start| Some((start.session.as_deref()?, start)));
        let resume_args = match provider_session {
            _ if copied.is_some() => copied
                .and_then(|(session, start)| adapter.fork_args(session, start.at.as_deref()))
                .ok_or_else(|| format!("{} cannot copy a conversation", provider.name))?,
            // A copy from before anything was said: a new conversation.
            _ if start.is_some() => Vec::new(),
            Some(session) => adapter.resume_args(session).ok_or_else(|| {
                format!("{} cannot pick up an earlier conversation", provider.name)
            })?,
            // Nothing was ever said, so there is nothing to pick up: a new
            // conversation is the same thing.
            None if !asked => Vec::new(),
            None => {
                return Err(format!(
                    "{} had not yet started a conversation that can be picked up",
                    provider.name
                ))
            }
        };
        Ok(Prepared {
            provider,
            adapter,
            program,
            resume_args,
            place: place.to_string(),
            why,
        })
    }

    /// Starts the CLI on an earlier conversation, in the mode the chat was in
    /// and with the model that was asked for. Also returns the mode it was
    /// started in: a chat saved before there were modes takes the usual one.
    fn launch(
        &self,
        prepared: &Prepared,
        saved_mode: Option<ChatMode>,
        saved_model: Option<&str>,
        saved_effort: Option<&str>,
    ) -> std::result::Result<(Agent, Option<ChatMode>), String> {
        let Prepared {
            provider,
            adapter,
            program,
            resume_args,
            place,
            why: _,
        } = prepared;
        let mode = starting_mode(adapter.as_ref(), saved_mode);
        let on_command_line = !adapter.told_in_conversation();
        let args = provider
            .args
            .iter()
            .cloned()
            .chain(adapter.args())
            .chain(resume_args.iter().cloned())
            .chain(mode.map(|mode| adapter.mode_args(mode)).unwrap_or_default())
            // The model that was asked for, as when it was first started.
            .chain(provider.model_args(saved_model.filter(|_| on_command_line)))
            .chain(
                saved_effort
                    .map(|effort| adapter.effort_args(effort))
                    .unwrap_or_default(),
            );
        self.spawn(&provider.name, program, args, place)
            .map(|agent| (agent, mode))
            .map_err(|error| reason(&error))
    }

    /// What it takes to start an ended chat again, or why that cannot be
    /// done. `None` as the reason: there is no conversation to go back to.
    fn revivable(&self, state: &State) -> std::result::Result<Prepared, Option<String>> {
        let sleeps = state.session.asleep || state.falling_asleep;
        // Shell commands of the person's are something to go on with: the
        // agent is told of them.
        let fresh = !state.used && state.lineage.start.is_none() && !state.has_commands();
        if (state.session.running || fresh) && !sleeps {
            return Err(None);
        }
        self.startable_again(state)
    }

    /// [`Launcher::revivable`], whether the agent is alive or not. A chat in
    /// which nothing was said has nothing to go back to: a new conversation
    /// is the same thing.
    fn startable_again(&self, state: &State) -> std::result::Result<Prepared, Option<String>> {
        let session = state.provider_session.as_deref().filter(|_| state.used);
        let start = state.lineage.start.as_ref();
        if state.resume_refused || (session.is_none() && start.is_none() && state.used) {
            return Err(None);
        }
        self.prepare(
            &state.session.provider,
            &state.session.worktree,
            &state.session.home,
            session,
            state.used,
            start,
        )
        .map_err(Some)
    }

    /// See [`ChatSession::resumable`].
    fn can_resume(&self, state: &State) -> bool {
        self.revivable(state).is_ok()
    }
}

/// A restored chat that was in a turn, until its agent is running again.
struct Resume {
    entry: Arc<Entry>,
    pending_lines: mpsc::UnboundedReceiver<String>,
    /// The note `restore` left to tell the agent it works in its home, if it
    /// did: taken back if it is started elsewhere after all.
    told: Option<String>,
}

/// The chat sessions, as the agents service sees them when it works out which
/// agent created a worktree.
#[derive(Clone)]
pub(super) struct Chats(Arc<StdMutex<Vec<Arc<Entry>>>>);

/// A chat whose agent is alive.
pub(super) struct RunningChat {
    pub id: String,
    pub provider: String,
    pub worktree: String,
    /// Where it belongs now (for the log).
    pub home: String,
    /// It is in the middle of a turn.
    pub working: bool,
    /// What says it made the worktree asked about, if anything does.
    pub evidence: Option<WorktreeEvidence>,
}

/// A chat at the moment a worktree is put down to it: what decides whether
/// the worktree becomes its home.
pub(super) struct Gaining<'a> {
    /// Its home so far.
    pub home: &'a str,
    /// It was started with `make_worktree` and this is its first worktree.
    pub awaited: bool,
    /// The call that made the worktree made it for a sub-agent.
    pub for_subagent: bool,
}

/// What says a chat made a new worktree, strongest first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum WorktreeEvidence {
    /// A call of its that creates worktrees names this one, and no worktree
    /// has been put down to that call yet.
    Named,
    /// The same, but the call already has a worktree to its name.
    NamedEarlier,
    /// It started something that creates worktrees, without naming this one,
    /// and no worktree has been put down to that call yet.
    Made,
}

/// A call the agent made that creates a git worktree: the evidence that a
/// worktree which appears is the chat's. Kept in memory only.
struct WorktreeCall {
    /// Key of the tool call or sub-agent.
    key: String,
    /// Where the worktree's name is to be found, if the call says it.
    names: Option<String>,
    /// Its worktree is for a sub-agent to work in: the chat does not move
    /// there.
    for_subagent: bool,
    /// Still under way: waiting for permission, or running. Then it counts
    /// however long ago it began.
    running: bool,
    /// When it began, or ended once it has.
    at_ms: u64,
    /// A worktree has been put down to this call: it stands for no other,
    /// unless it names that one too.
    used: bool,
}

/// A message the agent holds (see [`ChatCodec::hold`]).
struct Held {
    /// The client's `queue_id` for it.
    id: String,
    text: String,
    images: Vec<workspace_protocol::agents::ChatImage>,
}

/// What became of a message that was sent.
#[derive(Debug, Clone, PartialEq)]
pub enum Sent {
    /// It is in the transcript: the agent has it.
    Said(Box<ChatItem>),
    /// The agent works and holds it. Its item comes when the agent takes it.
    Held,
}

struct Entry {
    id: String,
    state: StdMutex<State>,
    /// How many times this chat's agent has ended (its process gone and the
    /// session settled). A chat can be started again, so this counts; it is
    /// only changed with `state` locked.
    ended: watch::Sender<u64>,
}

struct State {
    events: EventBus,
    provider_name: String,
    session: ChatSession,
    /// What the last `session` event said, to publish only real changes.
    published: Option<ChatSession>,
    items: Vec<ChatItem>,
    /// Number of the first item still in `items` (ids are `i<number>`).
    first_item: u64,
    next_item: u64,
    /// Provider key -> item number.
    keys: HashMap<String, u64>,
    codec: Box<dyn ChatCodec>,
    store: Arc<Store>,
    commands: Arc<CommandLists>,
    /// The provider's own id for the conversation, once it has said it.
    provider_session: Option<String>,
    /// The model last asked for that the agent did not refuse: what
    /// `requested_model` goes back to when it refuses another.
    settled_model: Option<String>,
    /// The same for `effort`.
    settled_effort: Option<String>,
    /// A model that was asked for and lacks the effort level the chat is at:
    /// once the agent takes it, the effort goes back to the default.
    effort_ends_with: Option<Option<String>>,
    /// The agent's latest calls that create worktrees, oldest first.
    worktree_calls: Vec<WorktreeCall>,
    /// Something the app has to tell the agent: it goes with the next user
    /// message, after the user's own words, and is not in the transcript.
    note: Option<String>,
    /// True while a saved chat is put back together, and once the daemon is
    /// going away: nothing is announced.
    quiet: bool,
    /// Lines for the agent's standard input. `None` once it is closed.
    stdin: Option<mpsc::UnboundedSender<String>>,
    turn_active: bool,
    /// User messages the agent has not yet ended a turn for. A turn the
    /// agent started by itself can end while one is still owed an answer.
    owed: u32,
    /// The agent is in a turn, as far as it has said: from a message that
    /// starts one, or its word that it works, to the turn's end.
    /// `turn_active` is also true while a held message waits for its turn.
    agent_in_turn: bool,
    /// Messages the agent holds until its next step, oldest first. They are
    /// not in the transcript until it takes them.
    held: Vec<Held>,
    /// Who waits to hear whether a held message was taken back, by its id.
    withdrawing: HashMap<String, Vec<oneshot::Sender<bool>>>,
    interrupting: bool,
    stopping: bool,
    /// Status when no turn is running: idle, done or failed.
    resting: ChatStatus,
    malformed: u64,
    stderr_tail: Vec<u8>,
    /// Bytes of detail in `items` (see [`MAX_DETAIL_BYTES`]).
    detail_bytes: usize,
    /// Tells the supervisor of the process that runs now to end it. A new one
    /// for each process, so that a late stop of one never ends the next.
    stop: Arc<Notify>,
    /// The agent was started on an earlier conversation and has not yet
    /// finished a turn: if it exits now, it could not pick the conversation up.
    unproven: bool,
    /// The provider's CLI would not pick this conversation up again. The chat
    /// is not started again after that.
    resume_refused: bool,
    /// When a `session` event last told what the agent is doing.
    activity_told: Option<Instant>,
    /// The commands the person runs from the chat (see [`shell`]).
    shell: shell::Shell,
    /// What it takes to copy this chat, and to be a copy.
    lineage: Lineage,
    /// Where the transcripts of each workflow's agents are, by the id of its
    /// item: never told to a client.
    workflow_dirs: BTreeMap<String, String>,
    /// The first item of the turn that runs, and where the conversation was
    /// when it began. `None` when no turn runs, or if that is not known.
    turn_from: Option<(u64, Option<Point>)>,
    /// When something last happened in the chat, or a person last did
    /// something with it: what "idle for a while" is counted from.
    active_ms: u64,
    /// The agent was asked to leave because it is idle and has not gone yet:
    /// the chat is then asleep, not ended.
    falling_asleep: bool,
    /// A person has said something in this chat.
    used: bool,
    /// The chat was removed: nothing starts its agent any more.
    removed: bool,
    /// When a person last had it open, as it was last written down.
    opened_ms: u64,
    /// How often the chat has gone on by itself after a usage limit since a
    /// person last wrote.
    limit_tries: u32,
    /// A person stopped the agent since a limit did: it does not wait for
    /// that one. Not saved: after a restart no more is said about it.
    limit_declined: bool,
    /// The error of the last turn that has ended since the usage limits were
    /// asked for, empty if there was none. For a provider that has to be
    /// asked ([`usage`]).
    turn_ended: Option<String>,
    /// What the chat was asked to monitor, until that is over.
    monitor: Option<monitor::Monitor>,
}

impl Service {
    /// Builds the service and lists every saved chat again. The agents of
    /// those that were in a turn are started in the background, so this
    /// returns at once; one that cannot be carried on says why in its
    /// transcript. The others that were alive are asleep.
    pub fn new(
        ctx: Context,
        runner: Arc<dyn CommandRunner>,
        adapters: HashMap<String, Arc<dyn ChatAdapter>>,
    ) -> Self {
        let agents_dir = ctx.data_dir.join("agents");
        let store = Arc::new(Store::new(agents_dir.join("chats")));
        let launcher = Arc::new(Launcher {
            closing: AtomicBool::new(false),
            agents_dir,
            runner,
            adapters,
        });
        let commands = Arc::new(CommandLists::load(
            launcher.agents_dir.join("commands.json"),
        ));
        let mut entries = Vec::new();
        let mut resumes = Vec::new();
        let (saved_chats, complete) = store.load_all();
        let pictures = images::Folder::new(&ctx.data_dir);
        if complete {
            // Before any message can bring a new one.
            let shown = saved_chats
                .iter()
                .flat_map(|chat| images::paths(&chat.items));
            pictures.sweep(shown, std::time::SystemTime::now());
        }
        for saved in saved_chats {
            let (entry, resume) = restore(saved, &ctx.events, &store, &commands, &launcher);
            entries.push(entry);
            resumes.extend(resume);
        }
        let sessions = Arc::new(StdMutex::new(entries));
        let keeper = Arc::new(Housekeeper::new(
            sessions.clone(),
            launcher.clone(),
            store.clone(),
            ctx.events.clone(),
            pictures.clone(),
            launcher.agents_dir.join("chat-settings.json"),
        ));
        match tokio::runtime::Handle::try_current() {
            Ok(runtime) => {
                runtime.spawn(save_when_dirty(store.clone(), sessions.clone()));
                runtime.spawn(keep_house(Arc::downgrade(&keeper)));
                runtime.spawn(stay_awake(Arc::downgrade(&keeper), ctx.events.subscribe()));
                runtime.spawn(usage::keep_limits(
                    Arc::downgrade(&keeper),
                    ctx.events.subscribe(),
                ));
                for resume in resumes {
                    runtime.spawn(carry_on(launcher.clone(), resume));
                }
            }
            // Only when built outside a runtime, which the daemon never does.
            Err(_) => {
                for resume in resumes {
                    resume
                        .entry
                        .could_not_continue("nothing is there to run it");
                }
            }
        }
        Self {
            images: pictures,
            ctx,
            launcher,
            sessions,
            store,
            commands,
            keeper,
        }
    }

    /// The slash commands a chat of this provider takes in this worktree, as
    /// its CLI last listed them, also before the daemon started: for this
    /// worktree if a chat has run there, else for the worktree it listed them
    /// for last. Empty until a chat of the provider has run, and for a provider
    /// that lists none. Nothing is started to find out.
    pub fn commands(&self, provider: &str, worktree: &str) -> Vec<ChatCommand> {
        self.commands.get(provider.trim(), worktree)
    }

    /// Has the checks of the pull requests that chats monitor read with
    /// `pulls`, for as long as this service lives.
    pub(super) fn count_checks(&self, pulls: Arc<dyn super::Worktrees>) {
        tokio::spawn(monitor::keep_counts(
            Arc::downgrade(&self.keeper),
            pulls,
            self.ctx.events.subscribe(),
        ));
    }

    pub(super) fn chats(&self) -> Chats {
        Chats(self.sessions.clone())
    }

    fn adapter(&self, provider_id: &str, builtin: bool) -> Option<Arc<dyn ChatAdapter>> {
        self.launcher.adapter(provider_id, builtin)
    }

    /// Writes every changed chat now instead of a moment later.
    pub fn flush(&self) {
        self.commands.save();
        save_dirty(&self.store, &self.sessions, Save::All, Instant::now());
    }

    /// The daemon is going away. Writes every changed chat, then stops
    /// writing for good and asks the agents to leave. What they do from here
    /// on is neither recorded nor announced, so a chat that was alive is
    /// carried on by the next daemon, and no client takes the end of a turn
    /// for the time to send its next message. No agent is started any more.
    /// Does not wait for the agents: see [`Service::gone`].
    ///
    /// A chat whose lock is held (by a start that hangs, say) holds up neither
    /// the others nor their files, only the end of this.
    pub fn shutdown(&self) {
        self.launcher.closing.store(true, Ordering::Release);
        self.store.freeze();
        self.keeper.awake.release_for_good();
        let entries = self.sessions.lock().unwrap().clone();
        let (mut copies, mut stuck) = (Vec::new(), Vec::new());
        for entry in entries {
            let free = entry.state.try_lock().ok();
            let Some(copy) = free.map(|state| last_copy(state, &self.store)) else {
                let (store, sessions) = (self.store.clone(), self.sessions.clone());
                stuck.push(std::thread::spawn(move || {
                    let copy = last_copy(entry.state.lock().unwrap(), &store);
                    entry.kill_shell();
                    entry.ask_to_leave();
                    write_last(&store, &sessions, copy);
                }));
                continue;
            };
            entry.kill_shell();
            entry.ask_to_leave();
            copies.extend(copy);
        }
        write_last(&self.store, &self.sessions, copies);
        self.commands.save();
        for chat in stuck {
            let _ = chat.join();
        }
    }

    /// After [`Service::shutdown`]: waits until the agents have left and the
    /// commands started from chats are over, [`LEAVE_LIMIT`] at most. An agent
    /// ends its own commands as it leaves. Taken down with the daemon it
    /// cannot, and they would run on beside the ones the next daemon's agent
    /// starts when it is told to continue.
    pub async fn gone(&self) {
        let entries = self.sessions.lock().unwrap().clone();
        // One after the other: all of them were asked already.
        let all = async {
            for entry in entries {
                entry.stop().await;
                entry.command_gone().await;
            }
        };
        if tokio::time::timeout(LEAVE_LIMIT, all).await.is_err() {
            tracing::warn!("some agents did not leave in time");
        }
    }

    pub fn supports(&self, provider_id: &str, builtin: bool) -> bool {
        self.adapter(provider_id, builtin).is_some()
    }

    /// True if a chat with this provider takes pictures.
    pub fn takes_images(&self, provider_id: &str, builtin: bool) -> bool {
        self.adapter(provider_id, builtin)
            .is_some_and(|adapter| adapter.takes_images())
    }

    /// Whether the person's settings for this provider have it never ask.
    pub fn never_asks(&self, provider_id: &str, builtin: bool) -> bool {
        self.adapter(provider_id, builtin)
            .is_some_and(|adapter| adapter.never_asks())
    }

    /// Whether chats with this provider have a mode.
    pub fn has_modes(&self, provider_id: &str, builtin: bool) -> bool {
        self.adapter(provider_id, builtin)
            .is_some_and(|adapter| adapter.default_mode().is_some())
    }

    /// The modes that chats with this provider can be in.
    pub fn modes(&self, provider_id: &str, builtin: bool) -> Vec<ChatMode> {
        self.adapter(provider_id, builtin)
            .filter(|adapter| adapter.default_mode().is_some())
            .map_or(Vec::new(), |adapter| adapter.modes().to_vec())
    }

    fn entry(&self, id: &str) -> Result<Arc<Entry>> {
        self.sessions
            .lock()
            .unwrap()
            .iter()
            .find(|entry| entry.id == id)
            .cloned()
            .ok_or_else(|| Error::NotFound(format!("chat session \"{id}\"")))
    }

    /// Every chat session, oldest first.
    pub fn sessions(&self) -> Vec<ChatSession> {
        let entries = self.sessions.lock().unwrap().clone();
        entries
            .iter()
            .map(|entry| entry.state.lock().unwrap().session.clone())
            .collect()
    }

    /// A session and its transcript so far.
    pub fn transcript(&self, id: &str) -> Result<ChatTranscript> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        state.opened(now_ms());
        if !state.session.running {
            // The worktree or the CLI can have gone, or come back, since.
            let was = (state.session.resumable, state.session.asleep);
            state.settle_down(was.1, &self.launcher);
            if (state.session.resumable, state.session.asleep) != was {
                state.publish_session();
            }
        }
        Ok(ChatTranscript {
            session: state.session.clone(),
            items: state.items.clone(),
        })
    }

    /// What one agent of a workflow said and did, from the provider's own
    /// files. See [`workflow_transcript`] for what it does without them.
    pub async fn workflow_transcript(
        &self,
        id: &str,
        item_id: &str,
        index: u32,
    ) -> Result<WorkflowTranscript> {
        let projects = crate::statusline::Sources::detect()
            .user_dir
            .map(|dir| dir.join("projects"));
        self.workflow_transcript_in(projects, id, item_id, index)
            .await
    }

    /// `projects`: the folder under which the provider keeps such files.
    async fn workflow_transcript_in(
        &self,
        projects: Option<PathBuf>,
        id: &str,
        item_id: &str,
        index: u32,
    ) -> Result<WorkflowTranscript> {
        let entry = self.entry(id)?;
        let (worktree, dir, agent) = {
            let state = entry.state.lock().unwrap();
            let found = state.items.iter().find(|item| item.id == item_id);
            let Some(ChatItemBody::Workflow { agents, .. }) = found.map(|item| &item.body) else {
                return Err(Error::NotFound(format!("workflow \"{item_id}\"")));
            };
            let agent = agents.iter().find(|agent| agent.index == index);
            let agent = agent.ok_or_else(|| Error::NotFound(format!("workflow agent {index}")))?;
            (
                PathBuf::from(&state.session.home),
                state.workflow_dirs.get(item_id).cloned(),
                agent.clone(),
            )
        };
        let (Some(projects), Some(dir), Some(agent_id)) = (projects, dir, agent.id) else {
            return Ok(workflow_transcript::nothing(TranscriptMissing::NotRecorded));
        };
        let running = agent.status == WorkflowAgentStatus::Running;
        tokio::task::spawn_blocking(move || {
            workflow_transcript::read(&projects, Path::new(&dir), &agent_id, &worktree, running)
        })
        .await
        .map_err(Error::other)
    }

    /// Starts a provider as a chat in a worktree, with a first message if
    /// `prompt` is given. An `effort` is only checked to be one the CLI has:
    /// [`crate::agents::Service::start_chat`] knows the model's own.
    pub async fn start(&self, request: StartChat) -> Result<ChatSession> {
        let provider = find_definition(&self.launcher.agents_dir, request.provider.trim())?;
        let worktree = validate_worktree(&request.worktree).await?;
        let prompt = match request.prompt {
            Some(prompt) if !prompt.trim().is_empty() => Some(validate_message(&prompt)?),
            _ => None,
        };
        let title = request.title;
        let model = validate_model(request.model)?;
        let Some(adapter) = self.adapter(&provider.id, provider.builtin) else {
            return Err(Error::Invalid(format!(
                "{} cannot run as a chat; start it in a terminal instead",
                provider.name
            )));
        };
        takes_model(&provider, model.as_deref())?;
        let effort = validate_effort(request.effort)?;
        if let Some(effort) = &effort {
            takes_effort(&provider.name, adapter.as_ref(), effort, None)?;
        }
        let on_command_line = model.as_deref().filter(|_| !adapter.told_in_conversation());
        let effort_args = effort
            .as_deref()
            .map(|effort| adapter.effort_args(effort))
            .unwrap_or_default();
        if !request.images.is_empty() && !adapter.takes_images() {
            return Err(no_images(&provider.name));
        }
        // Removed again if the chat does not start after all.
        let kept = self.images.keep(&request.images, &worktree).await?;
        let title = validate_title(
            title,
            prompt.as_deref().or(kept.first_name()),
            &provider.name,
        )?;
        let program = locate_installed(self.launcher.runner.as_ref(), &provider)?;
        let mode = starting_mode(adapter.as_ref(), request.mode);
        let mode_args = mode.map(|mode| adapter.mode_args(mode)).unwrap_or_default();
        let Agent {
            child,
            stdin,
            stdout,
            stderr,
        } = self.launcher.spawn(
            &provider.name,
            &program,
            provider
                .args
                .iter()
                .cloned()
                .chain(adapter.args())
                .chain(mode_args)
                .chain(provider.model_args(on_command_line))
                .chain(effort_args),
            &worktree,
        )?;

        let (lines, pending_lines) = mpsc::unbounded_channel::<String>();
        let now = now_ms();
        let id = uuid::Uuid::new_v4().to_string();
        let entry = Arc::new(Entry {
            id: id.clone(),
            ended: watch::Sender::new(0),
            state: StdMutex::new(State {
                events: self.ctx.events.clone(),
                provider_name: provider.name.clone(),
                session: ChatSession {
                    id,
                    provider: provider.id,
                    worktree: worktree.clone(),
                    home: worktree.clone(),
                    awaiting_worktree: request.make_worktree,
                    title,
                    status: ChatStatus::Idle,
                    running: true,
                    model: None,
                    requested_model: model.clone(),
                    cost_usd: None,
                    mode,
                    pending: Vec::new(),
                    subagents: Vec::new(),
                    spawned: Vec::new(),
                    started_at_ms: now,
                    updated_at_ms: now,
                    seq: 0,
                    resumable: false,
                    questions: Vec::new(),
                    activity: None,
                    turn_tokens: None,
                    context: None,
                    limits: Vec::new(),
                    limit_stop: None,
                    limit_stops: 0,
                    holds: false,
                    continue_at_reset: false,
                    other_mode: None,
                    never_asks: false,
                    effort: effort.clone(),
                    effort_in_use: None,
                    can_fork: can_fork(adapter.as_ref()),
                    rewindable_from: None,
                    forked_from: None,
                    mcp_servers: Vec::new(),
                    asleep: false,
                    still_working: false,
                    pull_step: None,
                    unseen: false,
                },
                published: None,
                items: Vec::new(),
                first_item: 1,
                next_item: 1,
                keys: HashMap::new(),
                codec: adapter.codec(Path::new(&worktree)),
                store: self.store.clone(),
                commands: self.commands.clone(),
                provider_session: None,
                settled_model: model,
                settled_effort: effort,
                effort_ends_with: None,
                worktree_calls: Vec::new(),
                note: request.make_worktree.then(make_worktree_note),
                quiet: false,
                stdin: Some(lines),
                turn_active: false,
                owed: 0,
                agent_in_turn: false,
                held: Vec::new(),
                withdrawing: HashMap::new(),
                interrupting: false,
                stopping: false,
                resting: ChatStatus::Idle,
                malformed: 0,
                stderr_tail: Vec::new(),
                detail_bytes: 0,
                stop: Arc::new(Notify::new()),
                unproven: false,
                resume_refused: false,
                activity_told: None,
                shell: shell::Shell::default(),
                lineage: Lineage::empty(),
                workflow_dirs: BTreeMap::new(),
                turn_from: None,
                active_ms: now,
                falling_asleep: false,
                used: false,
                removed: false,
                opened_ms: now,
                limit_tries: 0,
                limit_declined: false,
                turn_ended: None,
                monitor: None,
            }),
        });

        // Listed, announced and given its first message before any output is
        // read, so the session's own events always come in order.
        let session = {
            let mut sessions = self.sessions.lock().unwrap();
            let mut state = entry.state.lock().unwrap();
            state.publish_session();
            state.greet();
            if prompt.is_some() || kept.first_name().is_some() {
                state.say_with(prompt.as_deref().unwrap_or_default(), kept);
            }
            sessions.push(entry.clone());
            state.session.clone()
        };

        let agent = Agent {
            child,
            stdin,
            stdout,
            stderr,
        };
        run(agent, entry, pending_lines, self.launcher.clone());
        Ok(session)
    }

    /// Sends a user message, which starts a turn. In a chat that has ended
    /// and is [`ChatSession::resumable`], the agent is first started again on
    /// the same conversation: the chat keeps its id and its transcript.
    pub async fn send(&self, id: &str, text: &str) -> Result<ChatItem> {
        self.send_with(id, text, &[]).await
    }

    /// Like [`Service::send`], with pictures. `text` may then be empty.
    pub async fn send_with(
        &self,
        id: &str,
        text: &str,
        images: &[ChatImageRef],
    ) -> Result<ChatItem> {
        match self.send_queued(id, text, images, None).await? {
            Sent::Said(item) => Ok(*item),
            Sent::Held => unreachable!("only a message with a queue id is held"),
        }
    }

    /// Like [`Service::send_with`], for a message that waits in a client's
    /// queue as `queue_id` (see [`SendChatMessage::queue_id`]). The same id
    /// makes one message however often it is sent. While the agent works and
    /// can hold a message, it is given this one to read at its next step.
    pub async fn send_queued(
        &self,
        id: &str,
        text: &str,
        images: &[ChatImageRef],
        queue_id: Option<&str>,
    ) -> Result<Sent> {
        if let Some(queue_id) = queue_id {
            // It is kept with the message's item, and in paths.
            if uuid::Uuid::try_parse(queue_id).is_err() {
                return Err(Error::Invalid("the queue id must be a UUID".into()));
            }
        }
        let text = match text.trim() {
            "" if !images.is_empty() => String::new(),
            _ => validate_message(text)?,
        };
        let entry = self.entry(id)?;
        let kept = if images.is_empty() {
            images::Kept::default()
        } else {
            let (provider, name, worktree) = {
                let state = entry.state.lock().unwrap();
                (
                    state.session.provider.clone(),
                    state.provider_name.clone(),
                    state.session.worktree.clone(),
                )
            };
            // Only built-in providers chat.
            if !self.takes_images(&provider, true) {
                return Err(no_images(&name));
            }
            self.images.keep(images, &worktree).await?
        };
        let queue_id = queue_id.map(str::to_string);
        loop {
            let ended = {
                let mut state = entry.state.lock().unwrap();
                if state.removed {
                    return Err(Error::NotFound(format!("chat session \"{id}\"")));
                }
                if let Some(sent) = queue_id.as_deref().and_then(|id| state.sent_as(id)) {
                    return Ok(sent);
                }
                if !state.session.running {
                    revive(&self.launcher, &entry, &mut state, true)?;
                    state.person_writes();
                    return Ok(Sent::Said(Box::new(state.say_as(&text, kept, queue_id))));
                }
                if state.stdin.is_some() {
                    if !state.turn_active {
                        state.person_writes();
                        return Ok(Sent::Said(Box::new(state.say_as(&text, kept, queue_id))));
                    }
                    // Not into a turn that is being stopped: the agent would
                    // start on the message as soon as it has let go.
                    let held = match queue_id {
                        Some(queue_id) if !state.interrupting => state.hold(&text, kept, queue_id),
                        _ => false,
                    };
                    if !held {
                        return Err(Error::Invalid(
                            "the agent is still working; wait for it or interrupt it first".into(),
                        ));
                    }
                    state.person_writes();
                    state.publish_session();
                    return Ok(Sent::Held);
                }
                // It is being stopped, or falls asleep: once it has gone, it
                // is started again.
                *entry.ended.borrow()
            };
            let mut gone = entry.ended.subscribe();
            // An error means the chat itself is gone; the next round says so.
            if gone.wait_for(|count| *count > ended).await.is_err() {
                return Err(ended_for_good(None));
            }
        }
    }

    /// Takes back a message the agent holds for its next step (see
    /// [`Service::send_queued`]). An error if it is not held: the agent has
    /// read it, or it was never sent.
    pub async fn withdraw(&self, id: &str, queue_id: &str) -> Result<()> {
        let entry = self.entry(id)?;
        let answer = {
            let mut state = entry.state.lock().unwrap();
            if state.sent_as(queue_id) != Some(Sent::Held) {
                return Err(state.not_held(queue_id));
            }
            let (tell, answer) = oneshot::channel();
            let waiting = state.withdrawing.entry(queue_id.to_string()).or_default();
            waiting.push(tell);
            // One request for each message, however many ask.
            if waiting.len() == 1 {
                match state.codec.withdraw(queue_id) {
                    Some(line) => state.write(line),
                    None => state.withdrawn(queue_id, true),
                }
            }
            answer
        };
        // No answer: the agent has gone, and what it held with it.
        match tokio::time::timeout(WITHDRAW_TIMEOUT, answer).await {
            Ok(Ok(false)) => Err(entry.state.lock().unwrap().not_held(queue_id)),
            Ok(_) => Ok(()),
            Err(_) => Err(Error::other(
                "the agent did not say whether it still holds the message",
            )),
        }
    }

    /// Gives a chat another title. Allowed whether its agent is alive or not.
    pub fn rename(&self, id: &str, title: &str) -> Result<ChatSession> {
        let entry = self.entry(id)?;
        if title.trim().is_empty() {
            return Err(Error::Invalid("title is required".into()));
        }
        let mut state = entry.state.lock().unwrap();
        let title = validate_title(Some(title.to_string()), None, &state.provider_name)?;
        state.session.title = title;
        state.publish_session();
        Ok(state.session.clone())
    }

    /// For a change asked of a chat that has ended: what starting it again
    /// takes, or the refusal if it cannot be started again.
    fn ended_but_resumable(&self, state: &mut State) -> Result<Prepared> {
        self.launcher.revivable(state).map_err(|why| {
            state.not_resumable();
            ended_for_good(why)
        })
    }

    /// The worktree at `path` (as the file system names it) was created for
    /// this chat's work by someone else. The chat lists it among its
    /// worktrees from now on, it is the chat's home, and an agent that is
    /// alive is told, with its next message, to work there. Also says whether anything changed: the
    /// worktree the chat started in, or one it already has, changes nothing.
    /// [`crate::agents::Service::adopt_worktree`] is the way in: it sees the
    /// other agents too.
    pub(super) fn adopt(&self, id: &str, path: &str) -> Result<(ChatSession, bool)> {
        let entry = self.entry(id)?;
        let real = Path::new(path);
        let mut state = entry.state.lock().unwrap();
        let has = same_place(&state.session.worktree, real)
            || state
                .session
                .spawned
                .iter()
                .any(|made| same_place(made, real));
        if !has {
            tracing::info!(
                kind = "Chat",
                agent = %id,
                from = %state.session.home,
                home = %path,
                "worktree handed to the chat; it is its home from now on"
            );
            // The agent is told to work there: that is where it belongs.
            state.gain(path, path.to_string());
            // A chat that has ended is told if it is continued.
            state.note = Some(adopted_note(path, &state.session.worktree));
            state.publish_session();
            // The note is on disk with it.
            state.store.mark_now(&state.session.id);
        }
        Ok((state.session.clone(), !has))
    }

    /// Asks the agent to stop the current turn. The process stays alive.
    /// Between turns it stops what runs in the background, if that waits for
    /// the person, and else only a wait for a usage limit ends.
    pub fn interrupt(&self, id: &str) -> Result<()> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        state.stop_waiting();
        // Between turns only a background sub-agent can be waiting for the person.
        let asked = !state.session.pending.is_empty() || !state.session.questions.is_empty();
        if !state.session.running {
            return Ok(());
        }
        if !state.turn_active {
            // Whatever still runs, nobody wants it monitored any more.
            state.monitor = None;
            state.publish_session();
            let rest = state.codec.interrupt_rest();
            if !rest.is_empty() || !asked {
                for line in rest {
                    state.write(line);
                }
                return Ok(());
            }
        }
        let Some(line) = state.codec.interrupt() else {
            return Err(Error::Invalid(format!(
                "{} cannot be interrupted; stop it instead",
                state.provider_name
            )));
        };
        // What the agent holds is taken back first: it would start on it as
        // soon as the turn has stopped, and the person asked it to stop.
        state.withdraw_held();
        state.write(line);
        if state.turn_active {
            state.interrupting = true;
        } else {
            // The CLI stops what runs in the background, but there is no turn
            // whose end would say so. `interrupting` would stay set, and the
            // next turn would count as interrupted.
            state.settle(ToolStatus::Stopped, Outlives::Nothing);
            state.resting = ChatStatus::Idle;
            state.publish_session();
        }
        Ok(())
    }

    /// Changes how much the agent does without asking, from its next action
    /// on. Allowed in the middle of a turn. In a chat that has ended and is
    /// resumable the mode is only kept: the agent is started in it by the
    /// next message.
    pub fn set_mode(&self, id: &str, mode: ChatMode) -> Result<ChatSession> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        state.active_ms = now_ms();
        let adapter = self.adapter(&state.session.provider, true);
        if adapter.is_some_and(|adapter| !adapter.modes().contains(&mode)) {
            return Err(Error::Invalid(format!(
                "{} does not have this mode",
                state.provider_name
            )));
        }
        if !state.session.running || state.falling_asleep {
            // Nothing is started: the mode is kept for when a message is.
            let prepared = self.ended_but_resumable(&mut state)?;
            if prepared.adapter.default_mode().is_none() {
                return Err(Error::Invalid(format!(
                    "{} has no modes to choose from",
                    state.provider_name
                )));
            }
            state.session.mode = Some(mode);
            state.publish_session();
            return Ok(state.session.clone());
        }
        if state.stdin.is_none() {
            return Err(ended_for_good(None));
        }
        let Some(line) = state.codec.set_mode(mode) else {
            return Err(Error::Invalid(format!(
                "{} has no modes to choose from",
                state.provider_name
            )));
        };
        state.write(line);
        // Shown at once; the agent's own word on it follows and wins.
        state.session.mode = Some(mode);
        state.publish_session();
        Ok(state.session.clone())
    }

    /// Changes the model of a live chat, also in the middle of a turn: the
    /// agent takes it with its next request or its next turn, as its CLI
    /// does, and the turn goes on. `None` goes back to the CLI's own default. The model is not checked here: if the
    /// agent refuses it, `requested_model` goes back to what it was. In a
    /// chat that has ended and is resumable the model is only kept: the agent
    /// is started with it by the next message.
    pub fn set_model(&self, id: &str, model: Option<String>) -> Result<ChatSession> {
        self.set_model_with(id, model, None)
    }

    /// [`Service::set_model`] with `levels`, the new model's effort levels, if they are known. When the
    /// level the chat is at is not one of them, the effort goes back to the
    /// default together with the change, and the transcript says so.
    pub(super) fn set_model_with(
        &self,
        id: &str,
        model: Option<String>,
        levels: Option<&[String]>,
    ) -> Result<ChatSession> {
        let entry = self.entry(id)?;
        let model = validate_model(model)?;
        let mut state = entry.state.lock().unwrap();
        let effort_ends = match (&state.session.effort, levels) {
            (Some(effort), Some(levels)) => !levels.contains(effort),
            _ => false,
        };
        state.active_ms = now_ms();
        if !state.session.running || state.falling_asleep {
            // Nothing is started: the model is kept for when a message is.
            let prepared = self.ended_but_resumable(&mut state)?;
            takes_model(&prepared.provider, model.as_deref())?;
            state.settled_model = model.clone();
            state.session.requested_model = model;
            state.session.effort_in_use = None;
            if effort_ends {
                state.end_effort();
            }
            state.publish_session();
            return Ok(state.session.clone());
        }
        if state.stdin.is_none() {
            return Err(ended_for_good(None));
        }
        let Some(line) = state.codec.set_model(model.as_deref()) else {
            return Err(Error::Invalid(format!(
                "{} cannot change its model while it runs; start a new chat",
                state.provider_name
            )));
        };
        state.write(line);
        state.effort_ends_with = effort_ends.then(|| model.clone());
        state.session.requested_model = model;
        state.publish_session();
        Ok(state.session.clone())
    }

    /// Asks a running agent how its MCP servers are, after connecting to
    /// `reconnect` again if one is named. The answer comes as a `session`
    /// event.
    pub fn mcp(&self, id: &str, reconnect: Option<&str>) -> Result<ChatSession> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        if !state.session.running || state.stdin.is_none() {
            return Err(Error::Invalid(
                "the agent is not running: it has no MCP servers now".into(),
            ));
        }
        state.active_ms = now_ms();
        if let Some(name) = reconnect {
            let servers = &mut state.session.mcp_servers;
            let Some(server) = servers.iter_mut().find(|server| server.name == name) else {
                return Err(Error::Invalid(format!(
                    "this chat has no MCP server \"{name}\""
                )));
            };
            server.status = "connecting".into();
            server.error = None;
            server.tools = None;
        }
        let Some(line) = state.codec.mcp(reconnect) else {
            return Err(Error::Invalid(format!(
                "{} does not tell about its MCP servers",
                state.provider_name
            )));
        };
        state.write(line);
        state.publish_session();
        Ok(state.session.clone())
    }

    /// Changes how hard the agent of a chat thinks, from its next request to
    /// the model on. `None` goes back to the CLI's own default. Otherwise the
    /// level must be one of `levels`, those of the chat's model, or, when
    /// they are not known, one the CLI has. In a chat that has ended and is
    /// resumable it is only kept, like the model.
    pub fn set_effort(
        &self,
        id: &str,
        effort: Option<String>,
        levels: Option<&[String]>,
    ) -> Result<ChatSession> {
        let entry = self.entry(id)?;
        let effort = validate_effort(effort)?;
        let mut state = entry.state.lock().unwrap();
        // Also checked for a chat that runs: its agent takes any word.
        if let Some(effort) = &effort {
            if let Some(adapter) = self.adapter(&state.session.provider, true) {
                takes_effort(&state.provider_name, adapter.as_ref(), effort, levels)?;
            }
        }
        state.active_ms = now_ms();
        if !state.session.running || state.falling_asleep {
            let prepared = self.ended_but_resumable(&mut state)?;
            if prepared.adapter.effort_levels().is_empty() {
                return Err(no_effort(&state.provider_name));
            }
            state.settled_effort = effort.clone();
            state.session.effort = effort;
            state.session.effort_in_use = None;
            state.publish_session();
            return Ok(state.session.clone());
        }
        if state.stdin.is_none() {
            return Err(ended_for_good(None));
        }
        let Some(line) = state.codec.set_effort(effort.as_deref()) else {
            return Err(no_effort(&state.provider_name));
        };
        state.write(line);
        state.effort_ends_with = None;
        state.session.effort = effort;
        state.publish_session();
        Ok(state.session.clone())
    }

    /// All that a pending permission request asks for, for one whose `detail`
    /// is `truncated`.
    pub fn whole_request(&self, id: &str, request_id: &str) -> Result<PermissionDetail> {
        let entry = self.entry(id)?;
        let state = entry.state.lock().unwrap();
        let detail = state
            .session
            .pending
            .iter()
            .find(|pending| pending.request_id == request_id)
            .and_then(|pending| state.codec.whole_request(request_id, &pending.tool))
            .ok_or_else(|| {
                Error::NotFound(format!(
                    "all of permission request \"{request_id}\" (it may already be answered)"
                ))
            })?;
        if detail.truncated() {
            return Err(Error::Invalid("this request is too long to show".into()));
        }
        Ok(detail)
    }

    /// Answers a pending permission request.
    pub fn answer(&self, id: &str, request_id: &str, answer: AnswerPermission) -> Result<()> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        let unknown = || {
            Error::NotFound(format!(
                "permission request \"{request_id}\" (it may already be answered)"
            ))
        };
        let Some(pending) = state
            .session
            .pending
            .iter()
            .find(|pending| pending.request_id == request_id)
        else {
            return Err(unknown());
        };
        let suggestion = answer.suggestion.as_deref().map(str::trim);
        if let Some(suggestion) = suggestion {
            if answer.decision != PermissionDecision::Allow {
                return Err(Error::Invalid(
                    "a suggestion can only go with \"allow\"".into(),
                ));
            }
            if !pending.suggestions.iter().any(|one| one.id == suggestion) {
                return Err(Error::Invalid(format!(
                    "this request has no suggestion \"{suggestion}\""
                )));
            }
        }
        let message: Option<String> = answer
            .message
            .as_deref()
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(|message| message.chars().take(MAX_DENY_MESSAGE_CHARS).collect());
        let line = state
            .codec
            .answer(request_id, answer.decision, message.as_deref(), suggestion)
            .ok_or_else(unknown)?;
        state.write(line);
        state.resolve_permission(
            request_id,
            match answer.decision {
                PermissionDecision::Allow => PermissionStatus::Allowed,
                PermissionDecision::Deny => PermissionStatus::Denied,
            },
        );
        state.publish_session();
        Ok(())
    }

    /// Answers, or dismisses, a pending question of the agent to the person.
    pub fn answer_question(
        &self,
        id: &str,
        request_id: &str,
        answer: AnswerQuestion,
    ) -> Result<()> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        let unknown = || {
            Error::NotFound(format!(
                "question \"{request_id}\" (it may already be answered)"
            ))
        };
        let Some(pending) = state
            .session
            .questions
            .iter()
            .find(|pending| pending.request_id == request_id)
        else {
            return Err(unknown());
        };
        if answer.dismiss {
            let line = state
                .codec
                .answer_question(request_id, None)
                .ok_or_else(unknown)?;
            state.write(line);
            state.resolve_question(request_id, None);
            state.publish_session();
            return Ok(());
        }
        if let Some(stray) = answer.answers.keys().find(|key| {
            !pending
                .questions
                .iter()
                .any(|asked| asked.question == **key)
        }) {
            let stray: String = stray.chars().take(80).collect();
            return Err(Error::Invalid(format!(
                "\"{stray}\" is not a question of this request"
            )));
        }
        // In the order they were asked, every one answered.
        let mut given: Vec<Vec<String>> = Vec::new();
        for asked in &pending.questions {
            let said: Vec<String> = match answer.answers.get(&asked.question) {
                Some(QuestionAnswer::One(one)) => vec![one.clone()],
                Some(QuestionAnswer::Many(many)) => many.clone(),
                None => Vec::new(),
            }
            .iter()
            .map(|one| {
                one.trim()
                    .chars()
                    .take(MAX_ANSWER_CHARS)
                    .collect::<String>()
            })
            .filter(|one| !one.is_empty())
            .collect();
            let name: String = asked.question.chars().take(80).collect();
            if said.is_empty() {
                return Err(Error::Invalid(format!("\"{name}\" has no answer")));
            }
            if said.len() > MAX_ANSWERS || (said.len() > 1 && !asked.multi_select) {
                return Err(Error::Invalid(format!("\"{name}\" has too many answers")));
            }
            given.push(said);
        }
        let record: BTreeMap<String, Vec<String>> = pending
            .questions
            .iter()
            .map(|asked| asked.question.clone())
            .zip(given.iter().cloned())
            .collect();
        let line = state
            .codec
            .answer_question(request_id, Some(&given))
            .ok_or_else(unknown)?;
        state.write(line);
        state.resolve_question(request_id, Some(record));
        state.publish_session();
        Ok(())
    }

    /// Ends the agent's process and waits for it to go. The session stays
    /// listed with its transcript. A chat that is asleep has then ended.
    /// Does nothing if it has already ended. Whoever stops it is done with it:
    /// it is not left as one to look at.
    pub async fn stop(&self, id: &str) -> Result<()> {
        let entry = self.entry(id)?;
        let alive = {
            let mut state = entry.state.lock().unwrap();
            state.stop_waiting();
            state.session.running || state.session.asleep
        };
        entry.stop().await;
        let mut state = entry.state.lock().unwrap();
        if alive {
            state.seen();
        }
        if state.session.asleep {
            state.settle_down(false, &self.launcher);
            state.publish_session();
        }
        Ok(())
    }

    /// A person has looked at the chat: it is not [`ChatSession::unseen`]
    /// until it finishes again.
    pub fn seen(&self, id: &str) -> Result<()> {
        self.entry(id)?.state.lock().unwrap().seen();
        Ok(())
    }

    /// Stops the session if it is running, then forgets it.
    pub async fn remove(&self, id: &str) -> Result<()> {
        let entry = self.entry(id)?;
        // A message that comes meanwhile does not start the agent again.
        entry.state.lock().unwrap().removed = true;
        entry.close_shell().await;
        entry.stop().await;
        self.keeper.forget(&entry);
        Ok(())
    }
}

impl Chats {
    fn entries(&self) -> Vec<Arc<Entry>> {
        self.0.lock().unwrap().clone()
    }

    /// Every chat whose agent is alive, with what says it made the worktree
    /// at `path` on `branch`: a call of its that creates worktrees.
    pub(super) fn running(&self, path: &str, branch: Option<&str>) -> Vec<RunningChat> {
        let now = now_ms();
        self.entries()
            .iter()
            .filter_map(|entry| {
                let state = entry.state.lock().unwrap();
                state.session.running.then(|| RunningChat {
                    id: state.session.id.clone(),
                    provider: state.session.provider.clone(),
                    worktree: state.session.worktree.clone(),
                    home: state.session.home.clone(),
                    working: state.turn_active,
                    evidence: worktree_evidence(&state.worktree_calls, now, path, branch)
                        .map(|(evidence, _)| evidence),
                })
            })
            .collect()
    }

    /// True if a chat already has `path` among the worktrees it created.
    pub(super) fn has_spawned(&self, path: &str) -> bool {
        self.entries().iter().any(|entry| {
            let state = entry.state.lock().unwrap();
            state.session.spawned.iter().any(|spawned| spawned == path)
        })
    }

    /// True if a chat other than `id` has the directory `real` among its
    /// worktrees.
    pub(super) fn another_has_spawned(&self, id: &str, real: &Path) -> bool {
        self.entries().iter().any(|entry| {
            let state = entry.state.lock().unwrap();
            entry.id != id
                && state
                    .session
                    .spawned
                    .iter()
                    .any(|made| same_place(made, real))
        })
    }

    /// Records that chat `id` created the worktree at `path` on `branch` and
    /// announces the changed session. The call that made it is used up: it
    /// says nothing about the next worktree, unless it names that one too.
    ///
    /// `settle` is told how the chat stands and answers with its home from
    /// now on. Returns the home before and after, or `None` for a chat that
    /// is no longer there.
    pub(super) fn add_spawned(
        &self,
        id: &str,
        path: &str,
        branch: Option<&str>,
        settle: impl FnOnce(Gaining) -> String,
    ) -> Option<(String, String)> {
        let entries = self.entries();
        let entry = entries.iter().find(|entry| entry.id == id)?;
        {
            let mut state = entry.state.lock().unwrap();
            let now = now_ms();
            let mut for_subagent = false;
            if let Some((_, call)) = worktree_evidence(&state.worktree_calls, now, path, branch) {
                state.worktree_calls[call].used = true;
                for_subagent = state.worktree_calls[call].for_subagent;
            }
            state.worktree_calls.retain(|call| {
                let spent = call.used && call.names.is_none();
                !spent && (call.running || now.saturating_sub(call.at_ms) <= SPAWN_WINDOW_MS)
            });
            let from = state.session.home.clone();
            let home = settle(Gaining {
                home: &from,
                awaited: state.session.awaiting_worktree,
                for_subagent,
            });
            state.gain(path, home.clone());
            state.publish_session();
            Some((from, home))
        }
    }

    /// `listed` is every worktree of the repository whose main worktree is
    /// `repo`. The chats of that repository (the worktree they started in,
    /// their home or one they created is listed) drop the worktrees that
    /// are not listed, and one whose home is not is at home where it
    /// started, or in `repo`. Returns the paths that were dropped.
    pub(super) fn keep_listed(&self, listed: &[PathBuf], repo: &str) -> Vec<String> {
        let is_listed = |path: &str| listed.iter().any(|worktree| same_place(path, worktree));
        let mut dropped = Vec::new();
        for entry in self.entries() {
            let mut state = entry.state.lock().unwrap();
            let session = &mut state.session;
            let of_this_repository = is_listed(&session.worktree)
                || is_listed(&session.home)
                || session.spawned.iter().any(|made| is_listed(made));
            if !of_this_repository {
                continue;
            }
            let (kept, gone): (Vec<String>, Vec<String>) = std::mem::take(&mut session.spawned)
                .into_iter()
                .partition(|made| is_listed(made));
            session.spawned = kept;
            dropped.extend(gone);
            if !is_listed(&session.home) {
                let gone = std::mem::take(&mut session.home);
                session.home = match is_listed(&session.worktree) {
                    true => session.worktree.clone(),
                    false => repo.to_string(),
                };
                tracing::info!(
                    kind = "Chat",
                    agent = %session.id,
                    gone = %gone,
                    home = %session.home,
                    "agent's home is no longer a worktree of {repo}; it is at home in {} again",
                    session.home
                );
            }
            state.publish_session();
        }
        dropped
    }

    /// No chat lists a worktree that is no longer on disk.
    pub(super) fn drop_missing(&self) {
        for entry in self.entries() {
            let mut state = entry.state.lock().unwrap();
            state
                .session
                .spawned
                .retain(|made| Path::new(made).is_dir());
            state.publish_session();
        }
    }

    /// Where every chat is: the worktree it started in and its home.
    pub(super) fn homes(&self) -> Vec<String> {
        self.entries()
            .iter()
            .flat_map(|entry| {
                let state = entry.state.lock().unwrap();
                [state.session.worktree.clone(), state.session.home.clone()]
            })
            .collect()
    }

    /// The worktree `real` is gone: no chat lists it any more. A chat whose
    /// home it was belongs where it started again; if that is what went, in
    /// `repo`, the repository's main worktree.
    pub(super) fn remove_spawned(&self, real: &Path, repo: Option<&str>) {
        for entry in self.entries() {
            let mut state = entry.state.lock().unwrap();
            let session = &mut state.session;
            session.spawned.retain(|made| !same_place(made, real));
            if same_place(&session.home, real) {
                let started_in = (!same_place(&session.worktree, real)
                    && Path::new(&session.worktree).is_dir())
                .then(|| session.worktree.clone());
                if let Some(home) = started_in.or_else(|| repo.map(str::to_string)) {
                    tracing::info!(
                        kind = "Chat",
                        agent = %session.id,
                        removed = %real.display(),
                        home = %home,
                        "agent's home was removed; it is at home in {home} again"
                    );
                    session.home = home;
                }
            }
            state.publish_session();
        }
    }
}

/// What every note from the app to the agent starts with.
const NOTE_PREFIX: &str = "[Note from the Workspace app, not from the user]";

/// Told to the agent with the first message of a chat that was started in a
/// workspace with no worktree yet ([`StartChat::make_worktree`]).
fn make_worktree_note() -> String {
    format!(
        "{NOTE_PREFIX} This conversation was started in a new workspace that has no worktree yet: \
         you are in the repository's main checkout. If this task changes files, first create a \
         git worktree for it on a new branch with a short descriptive name (for example \
         `git worktree add ../<repository>-<branch> -b <branch>`), then do all of the work \
         inside that worktree and leave the main checkout as it is. The app names the workspace \
         after your branch. If the task changes nothing (a question, a review), do not create one."
    )
}

/// Told to the agent with its next message once the work was given a
/// worktree it did not make itself ([`Service::adopt`]).
fn adopted_note(path: &str, from: &str) -> String {
    format!(
        "{NOTE_PREFIX} This work now has its own worktree: {path}. It is already created. Do the \
         rest of the work there, not in {from}, and do not create another worktree for it."
    )
}

/// Where a chat's agent is started again on its conversation: its `home`,
/// when that is another worktree than `worktree` (where the conversation
/// began), still a directory, and the provider finds the conversation by its
/// id from there ([`ChatAdapter::resumes_anywhere`]); else `worktree`.
fn resume_place<'a>(
    adapter: &dyn ChatAdapter,
    worktree: &'a str,
    home: &'a str,
    provider_session: Option<&str>,
) -> &'a str {
    resume_choice(adapter, worktree, home, provider_session).0
}

/// [`resume_place`], and why, for the log.
fn resume_choice<'a>(
    adapter: &dyn ChatAdapter,
    worktree: &'a str,
    home: &'a str,
    provider_session: Option<&str>,
) -> (&'a str, &'static str) {
    let moved = !home.is_empty() && !same_place(home, Path::new(worktree));
    let there = Path::new(home).is_absolute()
        && std::fs::metadata(home).is_ok_and(|metadata| metadata.is_dir());
    match () {
        _ if !moved => (worktree, "it never moved"),
        _ if !there => (worktree, "its home is not a directory"),
        _ if provider_session.is_none() => (worktree, "no provider conversation id yet"),
        _ if !adapter.resumes_anywhere() => (
            worktree,
            "the provider cannot resume it from another directory",
        ),
        _ => (home, "its work moved there"),
    }
}

/// Logs where the agent of chat `id` was started again, when its work had
/// moved out of the worktree it began in.
fn log_resume_place(id: &str, worktree: &str, home: &str, place: &str, why: &str) {
    if !home.is_empty() && !same_place(home, Path::new(worktree)) {
        tracing::info!(
            kind = "Chat",
            agent = %id,
            worktree = %worktree,
            home = %home,
            place = %place,
            why,
            "moved chat resumed in {place}"
        );
    }
}

/// Told to the agent with its next message when it was started again in
/// `home`, the worktree its work moved into, not in `from`, where the
/// conversation began: it does not wander back.
fn resumed_in_home_note(home: &str, from: &str) -> String {
    format!(
        "{NOTE_PREFIX} This conversation goes on in {home}: the worktree this work moved into, \
         where you now run. Keep working there, not in {from}, and do not create another \
         worktree for it."
    )
}

/// How long after it ended a call that creates worktrees still counts as
/// what created a new worktree it names.
const SPAWN_WINDOW_MS: u64 = 5 * 60 * 1000;
/// The same for a call that does not name the worktree. Short: the worktree
/// appears as the call runs.
const WORKTREE_CALL_WINDOW_MS: u64 = 60 * 1000;
/// How many such calls are remembered at most.
const MAX_WORKTREE_CALLS: usize = 64;

/// What `calls` say about the chat having made the worktree at `path` on
/// `branch`, and the index of the call that says it: the strongest evidence,
/// from the oldest call that gives it. A call counts while it is under way
/// (it may wait a long time for permission) and for a while after it ended.
fn worktree_evidence(
    calls: &[WorktreeCall],
    now_ms: u64,
    path: &str,
    branch: Option<&str>,
) -> Option<(WorktreeEvidence, usize)> {
    let mut best: Option<(WorktreeEvidence, usize)> = None;
    for (index, call) in calls.iter().enumerate() {
        let within = |window: u64| call.running || now_ms.saturating_sub(call.at_ms) <= window;
        let named = within(SPAWN_WINDOW_MS)
            && call
                .names
                .as_deref()
                .is_some_and(|text| names_worktree(text, path, branch));
        let evidence = match (named, call.used) {
            (true, false) => WorktreeEvidence::Named,
            (true, true) => WorktreeEvidence::NamedEarlier,
            (false, false) if within(WORKTREE_CALL_WINDOW_MS) => WorktreeEvidence::Made,
            _ => continue,
        };
        if best.is_none_or(|(strongest, _)| evidence < strongest) {
            best = Some((evidence, index));
        }
    }
    best
}

/// True if `text` names the worktree at `path`, by its path, its directory
/// name or `branch`.
fn names_worktree(text: &str, path: &str, branch: Option<&str>) -> bool {
    let path = path.trim_end_matches('/');
    let directory = path.rsplit('/').next().unwrap_or(path);
    [Some(path), Some(directory), branch]
        .iter()
        .flatten()
        .any(|name| mentions(text, name))
}

/// True if `text` holds `name` as a whole word: `fix` is in `add ../fix -b x`
/// but not in `prefix` or `fix-2`.
fn mentions(text: &str, name: &str) -> bool {
    if name.is_empty() {
        return false;
    }
    let in_a_name = |ch: char| ch.is_alphanumeric() || ch == '_' || ch == '-';
    text.match_indices(name).any(|(start, _)| {
        let before = text[..start].chars().next_back();
        let mut after = text[start + name.len()..].chars();
        let next = after.next();
        // A dot only continues a name when more of the name follows it
        // (`fix.bak`), not when it ends a sentence.
        let dot_continues = next == Some('.') && after.next().is_some_and(in_a_name);
        !before.is_some_and(|ch| in_a_name(ch) || ch == '.')
            && !next.is_some_and(in_a_name)
            && !dot_continues
    })
}

impl Entry {
    /// Asks the agent to end, without waiting for it. Returns how many
    /// times it had ended before (see [`Entry::ended`]), or `None` if it has
    /// already gone.
    fn ask_to_leave(&self) -> Option<u64> {
        let mut state = self.state.lock().unwrap();
        if !state.session.running {
            return None;
        }
        // Stopped by the user after all: the chat ends.
        state.falling_asleep = false;
        if !state.stopping {
            state.stopping = true;
            if state.turn_active {
                if let Some(line) = state.codec.interrupt() {
                    // If the turn still ends in time, it was interrupted.
                    state.interrupting = true;
                    state.write(line);
                }
            }
            // Closes the agent's standard input once the lines above are
            // written: the polite way to ask it to leave.
            state.stdin = None;
            state.stop.notify_one();
        }
        Some(*self.ended.borrow())
    }

    async fn stop(&self) {
        let Some(ended) = self.ask_to_leave() else {
            return;
        };
        let mut gone = self.ended.subscribe();
        // An error means the chat is gone, which is also an end.
        let _ = gone.wait_for(|count| *count > ended).await;
    }

    /// The process has gone.
    fn finish(&self, exit_code: Option<i32>, launcher: &Launcher) {
        let mut state = self.state.lock().unwrap();
        state.finish(exit_code, launcher);
        self.ended.send_modify(|count| *count += 1);
    }

    /// See [`State::could_not_continue`].
    fn could_not_continue(&self, reason: &str) {
        let mut state = self.state.lock().unwrap();
        state.could_not_continue(reason);
        self.ended.send_modify(|count| *count += 1);
    }

    /// The agent printed a line too long to be read, which starts like this.
    /// What it said is lost, and it may be waiting for an answer to it, so the
    /// person is told, once for each place in the transcript.
    fn on_long_line(&self, start: &str) {
        let mut state = self.state.lock().unwrap();
        let text = format!(
            "{} printed a message of more than {} MB, which was skipped. If it does not go on, \
             interrupt it.",
            state.provider_name,
            MAX_LINE_BYTES / 1024 / 1024
        );
        // One long answer is several lines in a row: said once.
        let last = state.items.last().map(|item| &item.body);
        if !matches!(last, Some(ChatItemBody::Notice { text: said, .. }) if *said == text) {
            state.apply(Update::Notice {
                text,
                level: NoticeLevel::Warning,
                once: false,
            });
        }
        for update in state.codec.decode_cut(start) {
            state.apply(update);
        }
        state.publish_session();
    }

    fn on_line(&self, line: &str) {
        let mut state = self.state.lock().unwrap();
        for update in state.codec.decode(line) {
            state.apply(update);
        }
        state.publish_session();
    }
}

impl State {
    /// The agent was started again by `prepared`: in its home, when that is
    /// another worktree than the one it began in, and then it is told so with
    /// the next thing said to it (a note it already has to tell says the
    /// same: it stays), and its lines are read as from there.
    fn started_in(&mut self, prepared: &Prepared) {
        if same_place(&prepared.place, Path::new(&self.session.worktree)) {
            return;
        }
        self.codec = prepared.adapter.codec(Path::new(&prepared.place));
        if self.note.is_none() {
            self.note = Some(resumed_in_home_note(
                &prepared.place,
                &self.session.worktree,
            ));
        }
    }

    fn status(&self) -> ChatStatus {
        if !self.session.pending.is_empty() || !self.session.questions.is_empty() {
            ChatStatus::Needs
        } else if self.turn_active {
            ChatStatus::Working
        } else {
            self.resting
        }
    }

    /// A chat that has just finished or failed is one nobody has looked at;
    /// one that works, waits or was interrupted is not.
    fn note_unseen(&mut self) {
        let Some(before) = &self.published else {
            self.session.unseen = false;
            return;
        };
        if before.status != self.session.status || is_over(before) != is_over(&self.session) {
            self.session.unseen = is_over(&self.session);
        }
    }

    /// A person has looked at how it finished. Nothing happened in the chat,
    /// so the time of its last change stays.
    fn seen(&mut self) {
        if !self.session.unseen {
            return;
        }
        self.session.unseen = false;
        self.session.seq += 1;
        self.published = Some(self.session.clone());
        self.store.mark_now(&self.session.id);
        self.events.publish(TOPIC, "session", &self.session);
    }

    /// Publishes the session if anything a client can see has changed.
    fn publish_session(&mut self) {
        self.session.status = self.status();
        self.session.still_working =
            self.session.running && !self.turn_active && self.codec.still_works();
        self.session.pull_step = self.pull_step_now();
        self.note_unseen();
        let unchanged = self.published.as_ref().is_some_and(|published| {
            // The event counter moves with every delta; that is not news.
            let mut current = self.session.clone();
            current.seq = published.seq;
            current.updated_at_ms = published.updated_at_ms;
            current == *published
        });
        if unchanged {
            return;
        }
        // What the agent is doing right now changes often and means nothing
        // after a restart: a change of only that is not written at once, and
        // a change of only its count is told about once a second.
        let (only_activity, only_count) = match &self.published {
            Some(published) => {
                let mut current = self.session.clone();
                current.seq = published.seq;
                current.updated_at_ms = published.updated_at_ms;
                current.activity = published.activity.clone();
                current.turn_tokens = published.turn_tokens;
                let only_activity = current == *published;
                let kind = |activity: &Option<ChatActivity>| activity.as_ref().map(|it| it.kind);
                (
                    only_activity,
                    only_activity && kind(&self.session.activity) == kind(&published.activity),
                )
            }
            None => (false, false),
        };
        if only_count
            && self
                .activity_told
                .is_some_and(|told| told.elapsed() < ACTIVITY_INTERVAL)
        {
            return;
        }
        if only_activity {
            self.activity_told = Some(Instant::now());
        }
        let now = now_ms();
        self.active_ms = now;
        // Falling asleep is nothing that happened in the chat.
        if !self.session.asleep {
            self.session.updated_at_ms = now;
        }
        self.session.seq += 1;
        self.published = Some(self.session.clone());
        // What the session says decides what a restart does with the chat, so
        // it does not wait. Except that the agent has gone: when the daemon is
        // going too (a Ctrl+C reaches both), that is not the chat ending, and
        // the daemon should be gone before it is written down as such.
        if self.session.running && !only_activity {
            self.store.mark_now(&self.session.id);
        } else {
            self.store.mark(&self.session.id);
        }
        if !self.quiet {
            self.events.publish(TOPIC, "session", &self.session);
        }
    }

    /// The chat as it is kept on disk.
    fn snapshot(&self) -> Saved {
        let mut saved = Saved::new(
            self.provider_name.clone(),
            self.provider_session.clone(),
            self.session.clone(),
            self.resting,
            self.first_item,
            self.next_item,
            self.items.clone(),
        );
        saved.resume_refused = self.resume_refused;
        saved.note = self.note.clone();
        saved.untold = self.shell.untold.clone();
        saved.workflow_dirs = self.workflow_dirs.clone();
        saved.lineage = self.lineage.clone();
        saved.opened_at_ms = self.opened_ms;
        saved.limit_tries = self.limit_tries;
        saved
    }

    /// The chat has the worktree at `path` from now on: it made it, or was
    /// handed it. `home` is where it belongs from now on. A chat that was
    /// started in a workspace without a worktree has one now.
    fn gain(&mut self, path: &str, home: String) {
        self.session.spawned.push(path.to_string());
        self.session.awaiting_worktree = false;
        self.session.home = home;
    }

    /// The calls that create worktrees have ended, except sub-agents that
    /// may go on (unless `subagents_too`).
    fn end_worktree_calls(&mut self, subagents_too: bool) {
        let now = now_ms();
        for index in 0..self.worktree_calls.len() {
            let call = &self.worktree_calls[index];
            let subagent = self
                .index_of_key(&call.key)
                .is_some_and(|item| matches!(self.items[item].body, ChatItemBody::Subagent { .. }));
            if call.running && (subagents_too || !subagent) {
                let call = &mut self.worktree_calls[index];
                call.running = false;
                call.at_ms = now;
            }
        }
    }

    /// Writes a line to the agent. An empty one is a codec's way to say that
    /// there is nothing to write yet.
    fn write(&mut self, line: String) {
        if line.is_empty() {
            return;
        }
        if let Some(stdin) = &self.stdin {
            // Fails only when the process has gone; its exit is handled there.
            let _ = stdin.send(line);
        }
    }

    fn index_of(&self, number: u64) -> Option<usize> {
        let index = usize::try_from(number.checked_sub(self.first_item)?).ok()?;
        (index < self.items.len()).then_some(index)
    }

    fn index_of_key(&self, key: &str) -> Option<usize> {
        self.index_of(*self.keys.get(key)?)
    }

    /// The number of the next event. Every event is a change worth saving.
    fn next_seq(&mut self) -> u64 {
        self.active_ms = now_ms();
        self.store.mark(&self.session.id);
        self.session.seq += 1;
        self.session.seq
    }

    fn publish_item(&mut self, index: usize) {
        let event = ChatItemEvent {
            session_id: self.session.id.clone(),
            seq: self.next_seq(),
            item: self.items[index].clone(),
        };
        if !self.quiet {
            self.events.publish(TOPIC, "item", event);
        }
    }

    /// Adds an item, announces it and returns its number.
    fn push(&mut self, body: ChatItemBody) -> u64 {
        let number = self.next_item;
        self.next_item += 1;
        self.items.push(ChatItem {
            id: format!("i{number}"),
            at_ms: now_ms(),
            body,
        });
        self.publish_item(self.items.len() - 1);
        if self.items.len() > MAX_ITEMS {
            let excess = self.items.len() - MAX_ITEMS;
            let dropped: usize = self
                .items
                .drain(..excess)
                .map(|item| detail_size(&item.body))
                .sum();
            self.detail_bytes = self.detail_bytes.saturating_sub(dropped);
            self.first_item += excess as u64;
        }
        number
    }

    /// Counts the detail just put into the item at `index`, and makes room
    /// for it if the chat now holds too much: the oldest items lose theirs.
    /// Nothing is announced: a client that has an item keeps what it has.
    fn detail_added(&mut self, index: usize) {
        self.detail_bytes += detail_size(&self.items[index].body);
        make_room(&mut self.items, &mut self.detail_bytes, MAX_DETAIL_BYTES);
    }

    /// Records a user message and hands it to the agent, which starts a turn.
    fn say(&mut self, text: &str) -> ChatItem {
        self.say_with(text, images::Kept::default())
    }

    /// Like [`State::say`], with the message's pictures.
    fn say_with(&mut self, text: &str, kept: images::Kept) -> ChatItem {
        self.say_as(text, kept, None)
    }

    /// Like [`State::say_with`], for a message a client queued as `queue_id`.
    fn say_as(&mut self, text: &str, kept: images::Kept, queue_id: Option<String>) -> ChatItem {
        let (images, data) = kept.sent();
        self.turn_begins();
        let number = self.push(ChatItemBody::User {
            text: text.to_string(),
            images,
            queue_id,
        });
        self.lineage.said(number, self.first_item);
        self.note_rewindable();
        self.monitor_from(text);
        let line = self.line_for(text, &data);
        self.write(line);
        self.turn_active = true;
        self.agent_in_turn = true;
        self.used = true;
        self.owed += 1;
        self.interrupting = false;
        self.publish_session();
        let index = self.index_of(number).expect("the item was just added");
        self.items[index].clone()
    }

    /// The line that tells the agent the user message `text`, with what the
    /// app has to tell it besides.
    fn line_for(&mut self, text: &str, data: &[ImageData]) -> String {
        let text = self.sent_for(text);
        // The transcript keeps the user's words; the agent also reads the note.
        let text = match self.note.take() {
            Some(note) if text.is_empty() => note,
            Some(note) => format!("{text}\n\n{note}"),
            None => text.into_owned(),
        };
        let line = if data.is_empty() {
            self.codec.user_message(&text)
        } else {
            self.codec.message_with_images(&text, data)
        };
        // And what the user ran in a shell since their last message.
        let told = self.shell.untold.context();
        match told.and_then(|told| self.codec.add_context(&line, &told)) {
            Some(line) => {
                self.shell.untold.clear();
                line
            }
            None => line,
        }
    }

    /// What became of the message a client queued as `queue_id`, if it was
    /// sent before.
    fn sent_as(&self, queue_id: &str) -> Option<Sent> {
        if self.held.iter().any(|held| held.id == queue_id) {
            return Some(Sent::Held);
        }
        // A client sends a message again only while it is still in its
        // queue, so soon after: the newest items are enough.
        let recent = self.items.iter().rev().take(SENT_AS_ITEMS);
        recent
            .filter(|item| matches!(&item.body, ChatItemBody::User { queue_id: Some(id), .. } if id == queue_id))
            .map(|item| Sent::Said(Box::new(item.clone())))
            .next()
    }

    /// Why the message queued as `queue_id` cannot be taken back.
    fn not_held(&self, queue_id: &str) -> Error {
        match self.sent_as(queue_id) {
            Some(Sent::Said(_)) => Error::Invalid("the agent has read this message already".into()),
            _ => Error::NotFound(format!("queued message \"{queue_id}\" with the agent")),
        }
    }

    /// Gives the working agent a message to hold until its next step. False,
    /// and nothing done: this agent takes none during a turn.
    fn hold(&mut self, text: &str, kept: images::Kept, queue_id: String) -> bool {
        if !self.session.holds {
            return false;
        }
        let (images, data) = kept.sent();
        // The note and what was run in a shell go with a message the agent
        // is sure to get. This one may be taken back.
        let sent = self.sent_for(text);
        let line = if data.is_empty() {
            self.codec.user_message(&sent)
        } else {
            self.codec.message_with_images(&sent, &data)
        };
        let Some(line) = self.codec.hold(&line, &queue_id) else {
            return false;
        };
        self.write(line);
        self.held.push(Held {
            id: queue_id,
            text: text.to_string(),
            images,
        });
        // The chat works until this message too is answered.
        self.owed += 1;
        true
    }

    /// The agent took the message it held as `queue_id`: it is in the
    /// transcript from here, where the agent read it.
    fn taken(&mut self, queue_id: &str, into_turn: bool) {
        let Some(at) = self.held.iter().position(|held| held.id == queue_id) else {
            return;
        };
        let held = self.held.remove(at);
        self.answer_withdrawal(queue_id, false);
        let number = self.push(ChatItemBody::User {
            text: held.text.clone(),
            images: held.images,
            queue_id: Some(held.id),
        });
        if into_turn {
            // The turn that runs answers it: no turn of its own is owed. A
            // conversation cannot be copied up to the middle of a turn, so
            // the chat is not rewound to this message.
            self.owed = self.owed.saturating_sub(1);
        } else {
            self.agent_in_turn = true;
            self.lineage.said(number, self.first_item);
            self.note_rewindable();
        }
        self.monitor_from(&held.text);
        self.used = true;
    }

    /// The agent no longer holds the message `queue_id` (`done`), or said
    /// that it had taken it already.
    fn withdrawn(&mut self, queue_id: &str, done: bool) {
        if done {
            let before = self.held.len();
            self.held.retain(|held| held.id != queue_id);
            if self.held.len() < before {
                self.owed = self.owed.saturating_sub(1);
                // The turn ended before the agent said so, and the chat went
                // on working for this message alone: no turn's end is left
                // to say that it rests.
                if self.owed == 0 && self.turn_active && !self.agent_in_turn {
                    self.turn_active = false;
                    self.turn_from = None;
                }
            }
        }
        self.answer_withdrawal(queue_id, done);
    }

    fn answer_withdrawal(&mut self, queue_id: &str, done: bool) {
        for waiting in self.withdrawing.remove(queue_id).unwrap_or_default() {
            // Nobody waits any more: nothing to tell.
            let _ = waiting.send(done);
        }
    }

    /// Asks the agent for every message it holds back.
    fn withdraw_held(&mut self) {
        let ids: Vec<String> = self.held.iter().map(|held| held.id.clone()).collect();
        for id in ids {
            if let Some(line) = self.codec.withdraw(&id) {
                self.write(line);
            }
        }
    }

    /// The agent has gone, and with it what it held: those messages are
    /// still in the queue of the client that sent them.
    fn drop_held(&mut self) {
        self.agent_in_turn = false;
        self.held.clear();
        self.withdrawing.clear();
    }

    /// Writes what the provider is asked once per process. Called when the
    /// agent has started, before anything is said to it.
    fn greet(&mut self) {
        let source = self.lineage.start.as_ref();
        let source = source.and_then(|start| Some((start.session.clone()?, start.at.clone())));
        let (session, copy) = match source {
            Some((session, at)) => (Some(session), Some(at.map_or(CopyUpTo::End, CopyUpTo::At))),
            None => (self.provider_session.clone().filter(|_| self.used), None),
        };
        self.codec.begin(Beginning {
            session,
            copy,
            model: self.session.requested_model.clone(),
            effort: self.session.effort.clone(),
            mode: self.session.mode,
        });
        for line in self.codec.hello() {
            self.write(line);
        }
    }

    /// The chat's model does not have the effort level it was at.
    fn end_effort(&mut self) {
        self.effort_ends_with = None;
        self.settled_effort = None;
        if let Some(effort) = self.session.effort.take() {
            self.push(ChatItemBody::Notice {
                text: format!(
                    "This model has no effort level \"{effort}\": it works at its default."
                ),
                level: NoticeLevel::Info,
            });
        }
    }

    /// The agent asks to be allowed `asked`, an [`Update::Permission`]. `about`:
    /// the keys of the calls it names, of which some may have no row.
    fn permission_asked(&mut self, asked: Update, about: &[String]) {
        let Update::Permission {
            request_id,
            call,
            description,
            detail,
            suggestions,
        } = asked
        else {
            return;
        };
        let known = |pending: &PendingPermission| pending.request_id == request_id;
        if self.session.pending.iter().any(known) {
            return;
        }
        let calls = about
            .iter()
            .filter_map(|key| self.index_of_key(key))
            .map(|index| self.items[index].id.clone())
            .collect();
        let number = self.push(ChatItemBody::Permission {
            calls,
            request_id: request_id.clone(),
            tool: call.tool.clone(),
            kind: call.kind,
            target: call.target.clone(),
            status: PermissionStatus::Pending,
            description: description.clone(),
            detail: detail.clone(),
            suggestions: suggestions.clone(),
        });
        if let Some(index) = self.index_of(number) {
            self.detail_added(index);
        }
        self.session.pending.push(PendingPermission {
            request_id,
            item_id: format!("i{number}"),
            tool: call.tool,
            kind: call.kind,
            target: call.target,
            at_ms: now_ms(),
            description,
            detail,
            suggestions,
        });
    }

    fn apply(&mut self, update: Update) {
        match update {
            Update::Model(model) => self.session.model = Some(model),
            Update::ModelChange {
                model,
                accepted: true,
            } => {
                if self.effort_ends_with.as_ref() == Some(&model) {
                    if let Some(line) = self.codec.set_effort(None) {
                        self.write(line);
                    }
                    self.end_effort();
                }
                self.settled_model = model;
            }
            Update::ModelChange {
                model,
                accepted: false,
            } => {
                // Unless another one has been asked for since.
                if self.session.requested_model == model {
                    self.session.requested_model = self.settled_model.clone();
                    self.effort_ends_with = None;
                }
            }
            Update::EffortChange {
                effort,
                accepted: true,
            } => self.settled_effort = effort,
            Update::EffortChange {
                effort,
                accepted: false,
            } => {
                if self.session.effort == effort {
                    self.session.effort = self.settled_effort.clone();
                }
            }
            Update::Mcp(servers) => self.session.mcp_servers = servers,
            Update::EffortInUse(effort) => self.session.effort_in_use = effort,
            Update::Commands(commands) => {
                self.commands
                    .set(&self.session.provider, &self.session.worktree, commands);
            }
            Update::Mode(mode) => {
                self.session.mode = Some(mode);
                self.session.other_mode = None;
            }
            Update::OtherMode(name) => self.session.other_mode = Some(name),
            Update::NeverAsks(never) => self.session.never_asks = never,
            Update::Activity(activity) => self.session.activity = activity,
            // Not after the turn: its result has the final count.
            Update::TurnTokens(tokens) => {
                if self.turn_active {
                    self.session.turn_tokens = Some(tokens);
                }
            }
            Update::Context(usage) => self.session.context = Some(usage),
            Update::Limits(limits) => {
                for limit in limits {
                    let known = &mut self.session.limits;
                    match known.iter().position(|one| one.window == limit.window) {
                        Some(position) => known[position] = limit,
                        None if known.len() < MAX_LIMITS => known.push(limit),
                        None => {}
                    }
                }
            }
            Update::LimitReached { resets_at_ms } => self.limit_reached(resets_at_ms, now_ms()),
            Update::Question {
                request_id,
                questions,
            } => {
                if self
                    .session
                    .questions
                    .iter()
                    .any(|pending| pending.request_id == request_id)
                {
                    return;
                }
                let number = self.push(ChatItemBody::Question {
                    request_id: request_id.clone(),
                    questions: questions.clone(),
                    answers: BTreeMap::new(),
                    status: QuestionStatus::Pending,
                });
                self.session.questions.push(PendingQuestion {
                    request_id,
                    item_id: format!("i{number}"),
                    questions,
                    at_ms: now_ms(),
                });
            }
            Update::ToolBackground { key } => {
                if let Some(index) = self.index_of_key(&key) {
                    if let ChatItemBody::Tool {
                        background,
                        status: ToolStatus::Running,
                        ..
                    } = &mut self.items[index].body
                    {
                        *background = true;
                        self.publish_item(index);
                    }
                }
            }
            Update::SubagentProgress { key, progress } => {
                let Some(index) = self.index_of_key(&key) else {
                    return;
                };
                let had = detail_size(&self.items[index].body);
                let ChatItemBody::Subagent {
                    background,
                    activity,
                    tool_uses,
                    tokens,
                    duration_ms,
                    result,
                    started_at_ms,
                    ..
                } = &mut self.items[index].body
                else {
                    return;
                };
                let before = (
                    *background,
                    activity.clone(),
                    *tool_uses,
                    *tokens,
                    *duration_ms,
                    result.clone(),
                    *started_at_ms,
                );
                if progress.started && started_at_ms.is_none() {
                    *started_at_ms = Some(now_ms());
                }
                if let Some(now) = progress.background {
                    *background = now;
                }
                if progress.activity.is_some() {
                    *activity = progress.activity;
                }
                *tool_uses = progress.tool_uses.or(*tool_uses);
                *tokens = progress.tokens.or(*tokens);
                *duration_ms = progress.duration_ms.or(*duration_ms);
                if progress.result.is_some() {
                    *result = progress.result;
                }
                let after = (
                    *background,
                    activity.clone(),
                    *tool_uses,
                    *tokens,
                    *duration_ms,
                    result.clone(),
                    *started_at_ms,
                );
                if before != after {
                    self.detail_bytes = self.detail_bytes.saturating_sub(had);
                    self.detail_added(index);
                    self.publish_item(index);
                }
            }
            Update::Workflow { key, name } => {
                if self.keys.contains_key(&key) {
                    return;
                }
                let number = self.push(ChatItemBody::Workflow {
                    name: name.clone(),
                    description: None,
                    status: ToolStatus::Running,
                    started_at_ms: None,
                    phases: Vec::new(),
                    agents: Vec::new(),
                    agents_omitted: 0,
                    tool_uses: None,
                    tokens: None,
                    duration_ms: None,
                    error: None,
                });
                self.keys.insert(key, number);
                self.session.subagents.push(SubagentSummary {
                    item_id: format!("i{number}"),
                    name,
                    description: None,
                    status: ToolStatus::Running,
                });
            }
            Update::WorkflowFolder { key, dir } => {
                if let Some(number) = self.keys.get(&key) {
                    self.workflow_dirs.insert(format!("i{number}"), dir);
                    self.store.mark(&self.session.id);
                }
            }
            Update::WorkflowProgress { key, progress } => {
                let Some(index) = self.index_of_key(&key) else {
                    return;
                };
                let before = self.items[index].body.clone();
                workflow::apply(&mut self.items[index].body, progress, now_ms());
                if self.items[index].body == before {
                    return;
                }
                let item = &self.items[index];
                if let ChatItemBody::Workflow {
                    name, description, ..
                } = &item.body
                {
                    let mut summaries = self.session.subagents.iter_mut();
                    if let Some(summary) = summaries.find(|one| one.item_id == item.id) {
                        summary.name.clone_from(name);
                        summary.description.clone_from(description);
                    }
                }
                self.detail_bytes = self.detail_bytes.saturating_sub(detail_size(&before));
                self.detail_added(index);
                self.publish_item(index);
            }
            Update::ProviderSession(id) => {
                // It ends up on a command line.
                if plain_id(&id)
                    && self.provider_session.as_deref() != Some(id.as_str())
                    && self
                        .lineage
                        .in_session(&id, self.provider_session.is_some())
                {
                    self.provider_session = Some(id);
                    self.store.mark_now(&self.session.id);
                }
            }
            Update::TextDelta { key, text } => match self.index_of_key(&key) {
                Some(index) => {
                    if let ChatItemBody::Assistant { text: whole, .. } = &mut self.items[index].body
                    {
                        whole.push_str(&text);
                        let event = ChatDeltaEvent {
                            session_id: self.session.id.clone(),
                            seq: self.next_seq(),
                            item_id: self.items[index].id.clone(),
                            text,
                        };
                        self.events.publish(TOPIC, "delta", event);
                    }
                }
                None => {
                    let number = self.push(ChatItemBody::Assistant {
                        text,
                        streaming: true,
                        subagent: None,
                    });
                    self.keys.insert(key, number);
                }
            },
            Update::TextEnd { key, text } => match self.index_of_key(&key) {
                Some(index) => {
                    let ChatItemBody::Assistant {
                        text: whole,
                        streaming,
                        ..
                    } = &mut self.items[index].body
                    else {
                        return;
                    };
                    let changed = *streaming || text.as_ref().is_some_and(|text| text != whole);
                    *streaming = false;
                    if let Some(text) = text {
                        *whole = text;
                    }
                    if changed {
                        self.publish_item(index);
                    }
                }
                None => {
                    if let Some(text) = text.filter(|text| !text.is_empty()) {
                        let number = self.push(ChatItemBody::Assistant {
                            text,
                            streaming: false,
                            subagent: None,
                        });
                        self.keys.insert(key, number);
                    }
                }
            },
            Update::Tool { key, call, parent } => {
                if self.keys.contains_key(&key) {
                    return;
                }
                let subagent = parent
                    .and_then(|parent| self.index_of_key(&parent))
                    .map(|index| self.items[index].id.clone());
                let number = self.push(ChatItemBody::Tool {
                    tool: call.tool,
                    kind: call.kind,
                    target: call.target,
                    description: call.description,
                    status: ToolStatus::Running,
                    added: None,
                    removed: None,
                    subagent,
                    summary: call.summary,
                    output: None,
                    diff: None,
                    diff_truncated: false,
                    background: false,
                });
                self.keys.insert(key, number);
            }
            Update::Subagent {
                key,
                name,
                description,
                prompt,
                parent,
                background,
            } => {
                if self.keys.contains_key(&key) {
                    return;
                }
                let subagent = parent
                    .and_then(|parent| self.index_of_key(&parent))
                    .map(|index| self.items[index].id.clone());
                let number = self.push(ChatItemBody::Subagent {
                    name: name.clone(),
                    description: description.clone(),
                    prompt,
                    status: ToolStatus::Running,
                    background,
                    activity: None,
                    tool_uses: None,
                    tokens: None,
                    duration_ms: None,
                    result: None,
                    subagent,
                    started_at_ms: None,
                });
                self.keys.insert(key, number);
                self.session.subagents.push(SubagentSummary {
                    item_id: format!("i{number}"),
                    name,
                    description,
                    status: ToolStatus::Running,
                });
            }
            Update::SubagentText { parent, text } => {
                // Its item is no longer kept: nothing to show the text with.
                let Some(index) = self.index_of_key(&parent) else {
                    return;
                };
                if !matches!(self.items[index].body, ChatItemBody::Subagent { .. }) {
                    return;
                }
                let subagent = Some(self.items[index].id.clone());
                self.push(ChatItemBody::Assistant {
                    text,
                    streaming: false,
                    subagent,
                });
            }
            Update::MakesWorktree {
                key,
                names,
                for_subagent,
            } => {
                if self.worktree_calls.iter().all(|call| call.key != key) {
                    if self.worktree_calls.len() >= MAX_WORKTREE_CALLS {
                        self.worktree_calls.remove(0);
                    }
                    self.worktree_calls.push(WorktreeCall {
                        key,
                        names,
                        for_subagent,
                        running: true,
                        at_ms: now_ms(),
                        used: false,
                    });
                }
            }
            Update::ToolEnd {
                key,
                status,
                added,
                removed,
                output,
                diff,
                diff_truncated,
            } => {
                // What ends in an error once the user has asked the turn or
                // the chat to stop was stopped: it did not fail by itself.
                let status = match status {
                    ToolStatus::Failed if self.interrupting || self.stopping => ToolStatus::Stopped,
                    other => other,
                };
                if let Some(call) = self
                    .worktree_calls
                    .iter_mut()
                    .find(|call| call.key == key && call.running)
                {
                    call.running = false;
                    call.at_ms = now_ms();
                }
                if let Some(index) = self.index_of_key(&key) {
                    if let ChatItemBody::Tool {
                        output: printed,
                        diff: changed,
                        diff_truncated: cut,
                        ..
                    } = &mut self.items[index].body
                    {
                        (*printed, *changed, *cut) = (output, diff, diff_truncated);
                        self.detail_added(index);
                    }
                    if let ChatItemBody::Subagent { activity, .. } = &mut self.items[index].body {
                        // What it was doing last is not what it does now.
                        *activity = None;
                    }
                    self.end_tool(index, status, added, removed);
                } else if let Some(number) = self.keys.get(&key) {
                    // Its item is no longer kept; the summary still is.
                    let item_id = format!("i{number}");
                    self.end_subagent_summary(&item_id, status);
                }
            }
            asked @ Update::Permission { .. } => self.permission_asked(asked, &[]),
            Update::PermissionAbout { about, permission } => {
                self.permission_asked(*permission, &about)
            }
            Update::PermissionCancelled { request_id } => {
                self.resolve_question(&request_id, None);
                self.resolve_permission(&request_id, PermissionStatus::Cancelled);
            }
            Update::TurnEnd {
                ok,
                error,
                duration_ms,
                cost_usd,
                origin,
                turn_cost_usd,
                output_tokens,
                num_turns,
            } => {
                self.turn_ended = Some(error.clone().unwrap_or_default());
                // If a limit stopped this one too, that is said next.
                self.session.limit_stop = None;
                let interrupted = self.interrupting;
                let ok = ok && !interrupted;
                // A sub-agent can outlive a turn that went well (it may run in
                // the background), and so can what it is doing. What was left
                // in the background outlives one that failed too: the CLI is
                // still there and says how it ends. An interrupt ends all. A
                // call cut short by the user did not fail.
                self.settle(
                    if interrupted {
                        ToolStatus::Stopped
                    } else if ok {
                        ToolStatus::Done
                    } else {
                        ToolStatus::Failed
                    },
                    if interrupted {
                        Outlives::Nothing
                    } else if ok {
                        Outlives::Subagents
                    } else {
                        Outlives::Background
                    },
                );
                if let Some(total) = cost_usd {
                    self.session.cost_usd = Some(self.lineage.own_cost(total, turn_cost_usd));
                }
                self.unproven = false;
                // A turn the agent started by itself answers no message: the
                // chat goes on working while a user message waits for its own.
                if origin.is_none() {
                    self.owed = self.owed.saturating_sub(1);
                }
                self.agent_in_turn = false;
                self.turn_active = self.owed > 0;
                if !self.turn_active {
                    self.turn_from = None;
                }
                self.interrupting = false;
                self.monitored_turn_ended(ok);
                self.resting = if interrupted {
                    ChatStatus::Idle
                } else if ok {
                    ChatStatus::Done
                } else {
                    ChatStatus::Failed
                };
                self.push(ChatItemBody::Result {
                    ok,
                    interrupted,
                    error: if interrupted { None } else { error },
                    duration_ms,
                    cost_usd: turn_cost_usd,
                    output_tokens,
                    num_turns,
                });
            }
            Update::Notice { text, level, once } => {
                let said = once
                    && self.items.iter().any(|item| {
                        matches!(&item.body, ChatItemBody::Notice { text: earlier, .. } if *earlier == text)
                    });
                if !said {
                    self.push(ChatItemBody::Notice { text, level });
                }
            }
            Update::Send(line) => self.write(line),
            Update::Holds => self.session.holds = true,
            Update::Taken { id, into_turn } => self.taken(&id, into_turn),
            Update::Withdrawn { id, done } => self.withdrawn(&id, done),
            Update::TurnStart => {
                // Not for an agent that is leaving: its end settles the chat.
                if self.session.running && !self.stopping {
                    self.turn_begins();
                    self.turn_active = true;
                    self.agent_in_turn = true;
                }
            }
            Update::At(message) => {
                self.lineage
                    .moved_to(self.provider_session.as_deref(), message);
            }
            Update::Malformed => {
                self.malformed += 1;
                // The line itself is not logged: it is the agent's output and
                // could hold anything.
                tracing::debug!(
                    session = %self.session.id,
                    count = self.malformed,
                    "skipped a line from the agent that is not a message"
                );
            }
        }
    }

    fn end_subagent_summary(&mut self, item_id: &str, status: ToolStatus) {
        if let Some(summary) = self
            .session
            .subagents
            .iter_mut()
            .find(|summary| summary.item_id == item_id)
        {
            summary.status = status;
        }
    }

    fn end_tool(
        &mut self,
        index: usize,
        outcome: ToolStatus,
        lines_added: Option<u32>,
        lines_removed: Option<u32>,
    ) {
        let item_id = self.items[index].id.clone();
        match &mut self.items[index].body {
            ChatItemBody::Tool {
                status,
                added,
                removed,
                ..
            } => {
                *status = outcome;
                *added = lines_added;
                *removed = lines_removed;
            }
            ChatItemBody::Subagent { status, .. } => {
                *status = outcome;
                self.end_subagent_summary(&item_id, outcome);
            }
            ChatItemBody::Workflow { status, agents, .. } => {
                *status = outcome;
                workflow::close(agents, outcome);
                self.end_subagent_summary(&item_id, outcome);
            }
            _ => return,
        }
        self.publish_item(index);
    }

    fn resolve_permission(&mut self, request_id: &str, outcome: PermissionStatus) {
        let Some(position) = self
            .session
            .pending
            .iter()
            .position(|pending| pending.request_id == request_id)
        else {
            return;
        };
        let pending = self.session.pending.remove(position);
        let index = pending
            .item_id
            .strip_prefix('i')
            .and_then(|number| number.parse().ok())
            .and_then(|number| self.index_of(number));
        if let Some(index) = index {
            if let ChatItemBody::Permission { status, .. } = &mut self.items[index].body {
                *status = outcome;
                self.publish_item(index);
            }
        }
    }

    /// A question is no longer waiting: it was answered with `answers`, or
    /// (`None`) nobody answered it.
    fn resolve_question(
        &mut self,
        request_id: &str,
        answers: Option<BTreeMap<String, Vec<String>>>,
    ) {
        let Some(position) = self
            .session
            .questions
            .iter()
            .position(|pending| pending.request_id == request_id)
        else {
            return;
        };
        let pending = self.session.questions.remove(position);
        let index = pending
            .item_id
            .strip_prefix('i')
            .and_then(|number| number.parse().ok())
            .and_then(|number| self.index_of(number));
        if let Some(index) = index {
            if let ChatItemBody::Question {
                status,
                answers: given,
                ..
            } = &mut self.items[index].body
            {
                match answers {
                    Some(answers) => (*status, *given) = (QuestionStatus::Answered, answers),
                    None => *status = QuestionStatus::Cancelled,
                }
                self.publish_item(index);
            }
        }
    }

    /// Closes whatever is still open: streamed text ends, unanswered requests
    /// are cancelled, and what runs gets `outcome`, but for what `outlives`
    /// it. A sub-agent that goes on keeps its own calls and text, and while
    /// one does, the requests stay.
    fn settle(&mut self, outcome: ToolStatus, outlives: Outlives) {
        self.end_worktree_calls(outlives != Outlives::Subagents);
        // Thinking and compacting last no longer than the turn, nor does its count.
        self.session.activity = None;
        self.session.turn_tokens = None;
        let mut still_running: Vec<String> = Vec::new();
        for item in &self.items {
            let goes_on = match &item.body {
                ChatItemBody::Subagent {
                    status: ToolStatus::Running,
                    background,
                    subagent,
                    ..
                } => match outlives {
                    Outlives::Nothing => false,
                    // One that a sub-agent started goes on with that one.
                    Outlives::Background => {
                        *background
                            || subagent
                                .as_ref()
                                .is_some_and(|id| still_running.contains(id))
                    }
                    Outlives::Subagents => true,
                },
                ChatItemBody::Workflow {
                    status: ToolStatus::Running,
                    ..
                } => outlives != Outlives::Nothing,
                _ => false,
            };
            if goes_on {
                still_running.push(item.id.clone());
            }
        }
        // A request of a sub-agent that goes on still waits for its answer.
        // Whose each request is, is not kept here, so all stay while one goes
        // on; those the CLI no longer wants answered it withdraws itself.
        if still_running.is_empty() {
            for request_id in self
                .session
                .pending
                .iter()
                .map(|pending| pending.request_id.clone())
                .collect::<Vec<_>>()
            {
                self.resolve_permission(&request_id, PermissionStatus::Cancelled);
            }
            for request_id in self
                .session
                .questions
                .iter()
                .map(|pending| pending.request_id.clone())
                .collect::<Vec<_>>()
            {
                self.resolve_question(&request_id, None);
            }
        }
        let goes_on = |subagent: &Option<String>| {
            subagent
                .as_ref()
                .is_some_and(|id| still_running.contains(id))
        };
        for index in 0..self.items.len() {
            let stays = still_running.contains(&self.items[index].id);
            match &mut self.items[index].body {
                ChatItemBody::Assistant {
                    streaming,
                    subagent,
                    ..
                } if *streaming && !goes_on(subagent) => {
                    *streaming = false;
                    self.publish_item(index);
                }
                // A command left in the background outlives the turn like a
                // sub-agent does: its own end says how it went.
                ChatItemBody::Tool {
                    status: ToolStatus::Running,
                    subagent,
                    background,
                    ..
                } if !goes_on(subagent) && (outlives == Outlives::Nothing || !*background) => {
                    self.end_tool(index, outcome, None, None)
                }
                ChatItemBody::Subagent {
                    status: ToolStatus::Running,
                    ..
                }
                | ChatItemBody::Workflow {
                    status: ToolStatus::Running,
                    ..
                } if !stays => self.end_tool(index, outcome, None, None),
                _ => {}
            }
        }
        if outlives != Outlives::Subagents {
            for summary in &mut self.session.subagents {
                if summary.status == ToolStatus::Running
                    && !still_running.contains(&summary.item_id)
                {
                    summary.status = outcome;
                }
            }
        }
    }

    /// The process has gone.
    fn finish(&mut self, exit_code: Option<i32>, launcher: &Launcher) {
        self.stdin = None;
        self.session.running = false;
        self.session.mcp_servers.clear();
        // Ended by the user, what was running was stopped; else it failed.
        self.settle(
            if self.stopping {
                ToolStatus::Stopped
            } else {
                ToolStatus::Failed
            },
            Outlives::Nothing,
        );
        if self.unproven && !self.stopping {
            // It left before it answered anything: it will not carry this
            // conversation on, and is not asked to again.
            self.resume_refused = true;
        }
        self.unproven = false;
        if self.stopping {
            if self.turn_active {
                self.resting = ChatStatus::Idle;
            }
        } else if !self.turn_active && exit_code == Some(0) {
            // It left by itself, between turns and without an error.
            self.push(ChatItemBody::Notice {
                text: format!("{} ended the session.", self.provider_name),
                level: NoticeLevel::Info,
            });
        } else {
            self.resting = ChatStatus::Failed;
            let how = match exit_code {
                Some(code) => format!("exit code {code}"),
                None => "killed".to_string(),
            };
            let mut message = format!("{} stopped unexpectedly ({how}).", self.provider_name);
            let said = String::from_utf8_lossy(&self.stderr_tail);
            let said = said.trim();
            if !said.is_empty() {
                message.push_str(" It said: ");
                message.push_str(said);
            }
            self.push(ChatItemBody::Error { message });
        }
        self.turn_active = false;
        self.turn_from = None;
        self.monitor = None;
        self.owed = 0;
        self.drop_held();
        self.interrupting = false;
        let asleep = std::mem::take(&mut self.falling_asleep);
        self.settle_down(asleep, launcher);
        self.publish_session();
    }

    /// The chat turned out not to be one that can be started again.
    fn not_resumable(&mut self) {
        if self.session.resumable {
            self.session.resumable = false;
            self.session.asleep = false;
            self.publish_session();
        }
    }

    /// A restored chat's agent could not be started again: the chat ends, and
    /// its last item says why.
    fn could_not_continue(&mut self, reason: &str) {
        self.stdin = None;
        self.session.running = false;
        self.session.resumable = false;
        self.session.limit_stop = None;
        self.unproven = false;
        self.turn_active = false;
        self.turn_from = None;
        self.monitor = None;
        self.owed = 0;
        self.drop_held();
        self.interrupting = false;
        self.resting = ChatStatus::Failed;
        self.push(ChatItemBody::Error {
            message: format!("This chat could not be continued after the app restarted: {reason}."),
        });
        self.publish_session();
    }
}

/// Puts a saved chat back in the list, as it was but with nothing left open:
/// the process it talked to is gone, so its unanswered requests are cancelled
/// and its running tools and sub-agents stopped. One whose agent was alive and
/// idle is asleep. Announces nothing. Also returns what [`carry_on`] needs if
/// it was in a turn.
fn restore(
    saved: Saved,
    events: &EventBus,
    store: &Arc<Store>,
    commands: &Arc<CommandLists>,
    launcher: &Launcher,
) -> (Arc<Entry>, Option<Resume>) {
    let mut saved = saved;
    let as_saved = saved.session.clone();
    // Merging may be a part of it: the transcript says.
    let monitored = as_saved
        .pull_step
        .as_ref()
        .is_some_and(|step| step.kind != PullStepKind::Checks);
    tidy_session(&mut saved.session);
    let tidied = saved.session != as_saved;
    let was = {
        let session = &saved.session;
        (
            session.status,
            session.resumable,
            session.running,
            session.asleep,
        )
    };
    let alive = saved.session.running;
    let mid_turn = alive
        && matches!(
            saved.session.status,
            ChatStatus::Working | ChatStatus::Needs
        );
    // Only a turn that was cut short is worth a process now.
    let asleep = (alive && !mid_turn) || saved.session.asleep;
    saved.session.running = mid_turn;
    let (lines, pending_lines) = mpsc::unbounded_channel::<String>();
    // User-defined providers cannot chat, so a saved chat's is built in.
    let adapter = launcher.adapter(&saved.session.provider, true);
    if let (Some(adapter), true, None) = (&adapter, asleep, saved.session.mode) {
        // Saved before there were modes: the usual one, as when it is started.
        saved.session.mode = adapter.default_mode();
    }
    // Where its agent is started again now, if it is: its home, if the work
    // moved there and the provider can pick the conversation up from there.
    // For one that is asleep that is worked out when it is woken.
    let place = match &adapter {
        Some(adapter) if mid_turn => resume_place(
            adapter.as_ref(),
            &saved.session.worktree,
            &saved.session.home,
            saved.provider_session.as_deref(),
        )
        .to_string(),
        _ => saved.session.worktree.clone(),
    };
    let codec = match &adapter {
        Some(adapter) => adapter.codec(Path::new(&place)),
        None => Box::new(NoCodec),
    };
    // Told with the first thing said to it, which may be sent before it is up.
    let told = (saved.note.is_none() && !same_place(&place, Path::new(&saved.session.worktree)))
        .then(|| resumed_in_home_note(&place, &saved.session.worktree));
    if told.is_some() {
        saved.note = told.clone();
    }
    // Whatever the file says, numbers go on after the items that are there.
    let first_item = saved.first_item.max(1);
    let next_item = saved.next_item.max(first_item + saved.items.len() as u64);
    let id = saved.session.id.clone();
    let used = first_item > 1
        || saved
            .items
            .iter()
            .any(|item| matches!(item.body, ChatItemBody::User { .. }));
    let settled_model = saved.session.requested_model.clone();
    let settled_effort = saved.session.effort.clone();
    // They were of a process that is gone.
    saved.session.mcp_servers.clear();
    let mut lineage = saved.lineage;
    let tip = lineage.tip.as_ref();
    let untold = tip.is_some_and(|tip| tip.session.is_none()) && saved.provider_session.is_some();
    if used && untold && codec.copies_ended_turns_only() {
        // Saved before the daemon knew where such a conversation is, or cut
        // off in its first turn: not known, and not where nothing was said.
        lineage.tip = None;
        lineage.points.clear();
    }
    if !used && lineage.start.is_none() {
        // Nothing was said in it: whatever saved it, this is where it is.
        lineage.tip = Some(Point::default());
    }
    saved.session.can_fork = launcher
        .adapter(&saved.session.provider, true)
        .is_some_and(|adapter| can_fork(adapter.as_ref()));
    let mut state = State {
        events: events.clone(),
        provider_name: saved.provider_name,
        session: saved.session,
        published: None,
        items: saved.items,
        first_item,
        next_item,
        keys: HashMap::new(),
        codec,
        store: store.clone(),
        commands: commands.clone(),
        provider_session: saved.provider_session,
        settled_model,
        settled_effort,
        effort_ends_with: None,
        worktree_calls: Vec::new(),
        // Also for a chat that has ended: it is told when it is continued.
        note: saved.note,
        quiet: true,
        // Messages sent before the agent is up again wait here.
        stdin: mid_turn.then_some(lines),
        turn_active: false,
        owed: 0,
        agent_in_turn: false,
        held: Vec::new(),
        withdrawing: HashMap::new(),
        interrupting: false,
        stopping: false,
        resting: saved.resting,
        malformed: 0,
        stderr_tail: Vec::new(),
        detail_bytes: 0,
        stop: Arc::new(Notify::new()),
        unproven: false,
        resume_refused: saved.resume_refused,
        activity_told: None,
        shell: shell::Shell::default(),
        lineage,
        workflow_dirs: BTreeMap::new(),
        turn_from: None,
        active_ms: now_ms(),
        falling_asleep: false,
        used,
        removed: false,
        opened_ms: saved.opened_at_ms,
        limit_tries: saved.limit_tries,
        limit_declined: false,
        turn_ended: None,
        monitor: None,
    };
    state.shell.untold = saved.untold;
    state.workflow_dirs = saved.workflow_dirs;
    state.note_rewindable();
    // What the agent was doing when the daemon went is not what it does now.
    state.session.activity = None;
    state.session.turn_tokens = None;
    state.detail_bytes = state.items.iter().map(|item| detail_size(&item.body)).sum();
    let was_over = is_over(&state.session);
    // Cut off by the restart, not by an error of their own.
    state.settle(ToolStatus::Stopped, Outlives::Nothing);
    // Its sub-agents went on until then: nobody was told that it is over.
    if !was_over && is_over(&state.session) {
        state.session.unseen = true;
    }
    state.settle_shell();
    if mid_turn {
        state.push(ChatItemBody::Result {
            ok: false,
            interrupted: true,
            error: None,
            duration_ms: None,
            cost_usd: None,
            output_tokens: None,
            num_turns: None,
        });
        state.resting = ChatStatus::Idle;
        // Working again from the start: the turn goes on once the agent is up,
        // and until then no other message can be sent.
        state.turn_active = true;
        if monitored {
            state.monitor_again();
            state.session.pull_step = state.pull_step_now();
        }
    }
    state.session.seq += RESTORE_SEQ_GAP;
    state.session.status = state.status();
    // Worked out anew: the worktree or the CLI can have gone since.
    state.settle_down(asleep, launcher);
    state.published = Some(state.session.clone());
    state.quiet = false;
    // Closing what was left open has marked the chat as changed already. A
    // chat that is as it was saved is not written again.
    let session = &state.session;
    let now = (
        session.status,
        session.resumable,
        session.running,
        session.asleep,
    );
    if now != was || tidied {
        store.mark(&id);
    }
    let entry = Arc::new(Entry {
        id,
        state: StdMutex::new(state),
        ended: watch::Sender::new(0),
    });
    let resume = mid_turn.then(|| Resume {
        entry: entry.clone(),
        pending_lines,
        told,
    });
    (entry, resume)
}

/// Brings a saved session up to date with the disk: paths in the form git
/// lists them, a `home` for a chat saved before there was one, no created
/// worktree that is gone (one removed while the daemon was not running is
/// never announced as removed), and a home that is still there.
fn tidy_session(session: &mut ChatSession) {
    // Its sub-agents were in the process that is gone.
    session.still_working = false;
    session.pull_step = None;
    session.worktree = real_if_there(&session.worktree);
    session.spawned.retain(|made| Path::new(made).is_dir());
    session.home = match session.home.as_str() {
        "" => session.worktree.clone(),
        home => real_if_there(home),
    };
    // Back where it started, if that is still there. If neither is, the
    // repository is not known here: it stays as it is.
    if !Path::new(&session.home).is_dir() && Path::new(&session.worktree).is_dir() {
        tracing::info!(
            kind = "Chat",
            agent = %session.id,
            gone = %session.home,
            home = %session.worktree,
            "saved chat's home is gone; it is at home where it started again"
        );
        session.home = session.worktree.clone();
    }
}

/// The chat finished or failed, and no sub-agent of it goes on. A command in
/// the background does not count: a server may be left running for good.
fn is_over(session: &ChatSession) -> bool {
    matches!(session.status, ChatStatus::Done | ChatStatus::Failed)
        && !session.still_working
        && session
            .subagents
            .iter()
            .all(|one| one.status != ToolStatus::Running)
}

/// Starts the agent of a restored chat again, in the same worktree and on the
/// same conversation, and has it go on with the turn that was cut short.
async fn carry_on(launcher: Arc<Launcher>, resume: Resume) {
    let Resume {
        entry,
        pending_lines,
        told,
    } = resume;
    let (
        provider_id,
        worktree,
        home,
        provider_session,
        saved_mode,
        saved_model,
        saved_effort,
        start,
    ) = {
        let state = entry.state.lock().unwrap();
        (
            state.session.provider.clone(),
            state.session.worktree.clone(),
            state.session.home.clone(),
            state.provider_session.clone(),
            state.session.mode,
            state.session.requested_model.clone(),
            state.session.effort.clone(),
            state.lineage.start.clone(),
        )
    };
    if start.is_some() {
        // A copy whose agent had not begun its first turn: there is no turn
        // to go on with. It is as it was, and starts with the next message.
        entry.state.lock().unwrap().stopping = true;
    }
    // Stopped or removed by the user in the meantime: it stays ended.
    if entry.state.lock().unwrap().stopping {
        entry.finish(Some(0), &launcher);
        return;
    }
    let started = launcher
        .prepare(
            &provider_id,
            &worktree,
            &home,
            provider_session.as_deref(),
            true,
            start.as_ref(),
        )
        .and_then(|prepared| {
            launcher
                .launch(
                    &prepared,
                    saved_mode,
                    saved_model.as_deref(),
                    saved_effort.as_deref(),
                )
                .map(|(agent, mode)| (agent, mode, prepared))
        });
    let agent = match started {
        Ok((agent, mode, prepared)) => {
            log_resume_place(&entry.id, &worktree, &home, &prepared.place, prepared.why);
            let mut state = entry.state.lock().unwrap();
            state.unproven = provider_session.is_some() || start.is_some();
            // `restore` told it where it works, and reads its lines as from
            // there. Its home went meanwhile: it is where it began after all.
            if told.is_some() && same_place(&prepared.place, Path::new(&worktree)) {
                if state.note == told {
                    state.note = None;
                }
                state.codec = prepared.adapter.codec(Path::new(&prepared.place));
            }
            if state.session.mode != mode {
                state.session.mode = mode;
                state.publish_session();
            }
            drop(state);
            agent
        }
        Err(why) if launcher.open().is_ok() => {
            entry.could_not_continue(&why);
            return;
        }
        Err(_) => {
            // Not started because the daemon is going away: the chat is still
            // cut off, and the next daemon continues it. It is left alone
            // until it was copied to be saved like that, which is when it is
            // asked to leave.
            let asked = entry.state.lock().unwrap().stop.clone();
            asked.notified().await;
            entry.finish(Some(0), &launcher);
            return;
        }
    };
    entry.state.lock().unwrap().greet();
    {
        let mut state = entry.state.lock().unwrap();
        state.turn_active = state.owed > 0;
        state.turn_from = None;
        // Stopped or interrupted by the user in the meantime: they do not
        // want it to go on.
        if state.stopping || state.interrupting {
            state.interrupting = false;
            state.publish_session();
        } else {
            state.say(CONTINUE_MESSAGE);
        }
    }
    run(agent, entry, pending_lines, launcher);
}

/// Starts the agent of an ended chat again, on the conversation it had, in
/// the mode and with the model the session names. The chat is `running` from
/// here on, and with `asked` also `working`: the caller says the message that
/// asked for this. Called with the chat's state locked, so nothing else sees
/// it half done.
fn revive(
    launcher: &Arc<Launcher>,
    entry: &Arc<Entry>,
    state: &mut State,
    asked: bool,
) -> Result<()> {
    // Not a reason to give the chat up.
    launcher.open()?;
    let started = launcher.revivable(state).and_then(|prepared| {
        let model = state.session.requested_model.clone();
        launcher
            .launch(
                &prepared,
                state.session.mode,
                model.as_deref(),
                state.session.effort.as_deref(),
            )
            .map(|(agent, mode)| (agent, mode, prepared))
            .map_err(Some)
    });
    let (agent, mode, prepared) = match started {
        Ok(started) => started,
        Err(why) => {
            // The daemon began to go away just now.
            launcher.open()?;
            state.not_resumable();
            return Err(ended_for_good(why));
        }
    };
    log_resume_place(
        &entry.id,
        &state.session.worktree,
        &state.session.home,
        &prepared.place,
        prepared.why,
    );
    let (lines, pending_lines) = mpsc::unbounded_channel::<String>();
    state.stdin = Some(lines);
    // The new process knows nothing of the old one's keys and requests.
    state.codec = prepared.adapter.codec(Path::new(&prepared.place));
    state.keys.clear();
    state.started_in(&prepared);
    state.stop = Arc::new(Notify::new());
    state.stopping = false;
    state.interrupting = false;
    state.owed = 0;
    state.stderr_tail.clear();
    // A new conversation has nothing to prove.
    state.unproven = state.used;
    state.falling_asleep = false;
    state.session.running = true;
    state.session.resumable = false;
    state.session.asleep = false;
    state.session.mode = mode;
    // Its message is on its way: one `session` event says both.
    if asked {
        state.turn_begins();
    }
    state.turn_active = asked;
    state.publish_session();
    state.greet();
    let stop = state.stop.clone();
    run_with(agent, entry.clone(), pending_lines, launcher.clone(), stop);
    Ok(())
}

/// The refusal of a message or a change sent to a chat that has ended and
/// cannot be started again, with the reason if there is one to give.
fn ended_for_good(why: Option<String>) -> Error {
    Error::Invalid(match why {
        Some(why) => {
            format!("this chat has ended and cannot be continued ({why}); start a new one")
        }
        None => "this chat has ended; start a new one".to_string(),
    })
}

/// Checks an effort level against the model's own (`levels`) or, when those
/// are not known, against all the provider has.
fn takes_effort(
    provider_name: &str,
    adapter: &dyn ChatAdapter,
    effort: &str,
    levels: Option<&[String]>,
) -> Result<()> {
    let every = adapter.effort_levels();
    if every.is_empty() {
        return Err(no_effort(provider_name));
    }
    match levels {
        Some(levels) => check_effort(effort, levels),
        None => {
            let every: Vec<String> = every.iter().map(|level| level.to_string()).collect();
            check_effort(effort, &every)
        }
    }
}

fn no_effort(provider_name: &str) -> Error {
    Error::Invalid(format!(
        "{provider_name} has no effort levels to choose from"
    ))
}

/// An error as the end of a sentence: without its final full stop.
fn reason(error: &Error) -> String {
    error.to_string().trim_end_matches('.').to_string()
}

/// Stands in for a provider that can no longer chat, in a chat that is only
/// there to be read.
struct NoCodec;

impl ChatCodec for NoCodec {
    fn decode(&mut self, _line: &str) -> Vec<Update> {
        Vec::new()
    }

    fn user_message(&mut self, _text: &str) -> String {
        String::new()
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

/// True for an id of the provider's that can be put on a command line: only
/// what an id looks like.
fn plain_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().count() <= MAX_PROVIDER_SESSION_CHARS
        && !id.starts_with('-')
        && id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_' | '.'))
}

/// See [`ChatSession::can_fork`].
fn can_fork(adapter: &dyn ChatAdapter) -> bool {
    adapter.fork_args("any", None).is_some()
}

/// How often a change of nothing but the thinking count is published.
const ACTIVITY_INTERVAL: Duration = Duration::from_secs(1);
/// Longest answer in a person's own words to a question, in characters, and
/// the most answers to one question.
const MAX_ANSWER_CHARS: usize = 2000;
const MAX_ANSWERS: usize = 20;
/// Usage windows kept for a chat.
const MAX_LIMITS: usize = 8;

/// What goes on when a turn, or the process, ends.
#[derive(Debug, Clone, Copy, PartialEq)]
enum Outlives {
    Nothing,
    /// Only what was left running in the background.
    Background,
    /// Every sub-agent and workflow, and commands in the background.
    Subagents,
}

/// Bytes of detail an item holds: what [`drop_detail`] would free.
fn detail_size(body: &ChatItemBody) -> usize {
    let hunks_size = |hunks: &[DiffHunk]| -> usize {
        hunks
            .iter()
            .flat_map(|hunk| &hunk.lines)
            .map(String::len)
            .sum()
    };
    match body {
        ChatItemBody::Tool { output, diff, .. } => {
            output.as_ref().map_or(0, String::len) + diff.as_deref().map_or(0, hunks_size)
        }
        ChatItemBody::Permission {
            detail: Some(detail),
            ..
        } => {
            let notes: usize = detail.notes().iter().map(|note| note.text.len()).sum();
            notes
                + match detail {
                    PermissionDetail::Diff { hunks, .. } => hunks_size(hunks),
                    PermissionDetail::Content { text, .. }
                    | PermissionDetail::Plan { text, .. }
                    | PermissionDetail::Command { text, .. }
                    | PermissionDetail::Json { text, .. } => text.len(),
                }
        }
        ChatItemBody::Subagent { result, .. } => result.as_ref().map_or(0, String::len),
        ChatItemBody::Workflow { agents, .. } => workflow::previews_size(agents),
        ChatItemBody::Shell { output, .. } => output.as_ref().map_or(0, String::len),
        _ => 0,
    }
}

/// If `items` hold more than `limit` bytes of detail (`total` is the count),
/// takes it out of the oldest ones until they hold well under the limit, so
/// that this is not done again for every item that follows. A request that
/// still waits keeps its own: the person must see what they allow.
fn make_room(items: &mut [ChatItem], total: &mut usize, limit: usize) {
    if *total <= limit {
        return;
    }
    let room = limit / 4 * 3;
    for item in items {
        if *total <= room {
            break;
        }
        let size = detail_size(&item.body);
        let waits = matches!(
            item.body,
            ChatItemBody::Permission {
                status: PermissionStatus::Pending,
                ..
            }
        );
        if size > 0 && !waits {
            drop_detail(&mut item.body);
            *total = total.saturating_sub(size);
        }
    }
}

/// Takes the detail out of an item, to make room. The item itself stays.
fn drop_detail(body: &mut ChatItemBody) {
    match body {
        ChatItemBody::Tool {
            output,
            diff,
            diff_truncated,
            ..
        } => (*output, *diff, *diff_truncated) = (None, None, false),
        ChatItemBody::Permission { detail, .. } => *detail = None,
        ChatItemBody::Subagent { result, .. } => *result = None,
        ChatItemBody::Workflow { agents, .. } => workflow::drop_previews(agents),
        ChatItemBody::Shell { output, .. } => *output = None,
        _ => {}
    }
}

/// Which of the chats that could not be written [`save_dirty`] tries again,
/// beside writing every changed one.
#[derive(Clone, Copy, PartialEq)]
enum Save {
    /// Those that have waited long enough.
    Due,
    All,
}

fn listed(sessions: &StdMutex<Vec<Arc<Entry>>>, id: &str) -> Option<Arc<Entry>> {
    let sessions = sessions.lock().unwrap();
    sessions.iter().find(|entry| entry.id == id).cloned()
}

/// Writes every chat marked as changed. One that cannot be written is tried
/// again later (see [`Store::write_failed`]) and does not hold up the others.
/// Once the store is frozen it leaves the rest to [`Service::shutdown`].
fn save_dirty(store: &Store, sessions: &StdMutex<Vec<Arc<Entry>>>, which: Save, now: Instant) {
    let _saving = store.saving();
    let mut ids = store.take_dirty();
    ids.extend(store.retries((which == Save::Due).then_some(now)));
    for id in ids {
        // Not with the files held: a chat's lock can be held for long.
        let copy = listed(sessions, &id).map(|entry| entry.state.lock().unwrap().snapshot());
        let _writing = store.writing();
        if store.frozen() {
            return;
        }
        // Not listed: removed since it was marked.
        let Some(saved) = copy.filter(|_| listed(sessions, &id).is_some()) else {
            store.forget_failure(&id);
            store.taken_care_of(&id);
            continue;
        };
        // Said when it starts to fail and when it is over, not at every try.
        match store.write(&saved) {
            Ok(()) if store.forget_failure(&id) => {
                tracing::info!(chat = %id, "a chat that could not be saved is saved again");
            }
            Ok(()) => {}
            Err(error) if store.write_failed(&id, now) => {
                tracing::warn!(%error, chat = %id, "could not save a chat; trying again");
            }
            Err(_) => {}
        }
        store.taken_care_of(&id);
    }
}

/// The chat as the next daemon is to find it, if that is not on disk yet.
/// From here on it announces nothing.
fn last_copy(mut state: std::sync::MutexGuard<'_, State>, store: &Store) -> Option<Saved> {
    state.quiet = true;
    store.unsaved(&state.session.id).then(|| state.snapshot())
}

/// Writes these after the store was frozen, each of them once.
fn write_last(
    store: &Store,
    sessions: &StdMutex<Vec<Arc<Entry>>>,
    copies: impl IntoIterator<Item = Saved>,
) {
    for saved in copies {
        let id = &saved.session.id;
        let _writing = store.writing();
        // Removed meanwhile: it is not to come back.
        if listed(sessions, id).is_none() {
            continue;
        }
        if let Err(error) = store.write(&saved) {
            tracing::warn!(%error, chat = %id, "could not save a chat before the end");
        }
        store.forget_failure(id);
        store.taken_care_of(id);
    }
}

/// Writes changed chats, a moment after the first change or at once when the
/// session itself changed, for as long as the service lives. Also tries the
/// ones again that could not be written.
async fn save_when_dirty(store: Arc<Store>, sessions: Arc<StdMutex<Vec<Arc<Entry>>>>) {
    loop {
        tokio::select! {
            _ = store.woken() => {
                if store.closed() || store.frozen() {
                    return;
                }
                store.settle(SAVE_DELAY).await;
            }
            _ = store.retry_due() => {}
        }
        if store.closed() || store.frozen() {
            return;
        }
        let (store, sessions) = (store.clone(), sessions.clone());
        let _ = tokio::task::spawn_blocking(move || {
            save_dirty(&store, &sessions, Save::Due, Instant::now())
        })
        .await;
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.store.close();
    }
}

/// Wires a started agent to its session: its input, its output and its end.
fn run(
    agent: Agent,
    entry: Arc<Entry>,
    pending_lines: mpsc::UnboundedReceiver<String>,
    launcher: Arc<Launcher>,
) {
    let stop = entry.state.lock().unwrap().stop.clone();
    run_with(agent, entry, pending_lines, launcher, stop);
}

/// [`run`], for a caller that holds the chat's state locked.
fn run_with(
    agent: Agent,
    entry: Arc<Entry>,
    pending_lines: mpsc::UnboundedReceiver<String>,
    launcher: Arc<Launcher>,
    stop: Arc<Notify>,
) {
    tokio::spawn(write_lines(agent.stdin, pending_lines));
    let reader = tokio::spawn(read_lines(agent.stdout, entry.clone()));
    let errors = tokio::spawn(read_stderr(agent.stderr, entry.clone()));
    tokio::spawn(supervise(
        agent.child,
        entry,
        reader,
        errors,
        launcher,
        stop,
    ));
}

async fn write_lines(mut stdin: ChildStdin, mut lines: mpsc::UnboundedReceiver<String>) {
    while let Some(line) = lines.recv().await {
        let written = async {
            stdin.write_all(line.as_bytes()).await?;
            stdin.write_all(b"\n").await?;
            stdin.flush().await
        };
        if written.await.is_err() {
            break;
        }
    }
    // Dropping `stdin` closes the pipe.
}

async fn read_lines(stdout: impl AsyncRead + Unpin, entry: Arc<Entry>) {
    let mut lines = Lines::new(stdout, MAX_LINE_BYTES);
    while let Some(line) = lines.next().await {
        match line {
            // Bytes that are not UTF-8 become a line that does not parse.
            Line::Whole(line) => entry.on_line(&String::from_utf8_lossy(line)),
            Line::TooLong(start) => entry.on_long_line(&String::from_utf8_lossy(start)),
        }
    }
}

#[derive(Debug, PartialEq)]
enum Line<'a> {
    /// With its end, except for the last one.
    Whole(&'a [u8]),
    /// Longer than the limit: how it starts. Said as soon as it is; the rest
    /// is skipped.
    TooLong(&'a [u8]),
}

/// Lines of at most `limit` bytes, in memory for not much more than that,
/// whatever is printed.
struct Lines<R> {
    reader: BufReader<R>,
    line: Vec<u8>,
    limit: usize,
    /// In a line that was too long, whose end has not come yet.
    skipping: bool,
}

impl<R: AsyncRead + Unpin> Lines<R> {
    fn new(from: R, limit: usize) -> Self {
        Self {
            reader: BufReader::new(from),
            line: Vec::new(),
            limit,
            skipping: false,
        }
    }

    /// `None` at the end, also at one that comes as an error.
    async fn next(&mut self) -> Option<Line<'_>> {
        self.line.clear();
        // One long line does not take its memory for as long as the agent lives.
        self.line.shrink_to(KEPT_LINE_BYTES);
        loop {
            let read = self.reader.fill_buf().await.unwrap_or_default();
            if read.is_empty() {
                let last = !self.line.is_empty();
                return last.then_some(Line::Whole(&self.line));
            }
            let end = read.iter().position(|byte| *byte == b'\n');
            let part = &read[..end.map_or(read.len(), |at| at + 1)];
            let used = part.len();
            let too_long = !self.skipping && self.line.len() + used > self.limit;
            if !self.skipping && !too_long {
                self.line.extend_from_slice(part);
            }
            self.reader.consume(used);
            if too_long {
                self.skipping = end.is_none();
                self.line.truncate(KEPT_LINE_BYTES);
                self.line.shrink_to_fit();
                return Some(Line::TooLong(&self.line));
            }
            if end.is_some() && !std::mem::take(&mut self.skipping) {
                return Some(Line::Whole(&self.line));
            }
        }
    }
}

/// Keeps the end of the agent's error output, to explain a crash to the user.
/// It is shown in the transcript and never logged.
async fn read_stderr(mut stderr: impl AsyncRead + Unpin, entry: Arc<Entry>) {
    let mut chunk = [0u8; 1024];
    loop {
        match stderr.read(&mut chunk).await {
            Ok(0) | Err(_) => break,
            Ok(read) => {
                let mut state = entry.state.lock().unwrap();
                state.stderr_tail.extend_from_slice(&chunk[..read]);
                let excess = state.stderr_tail.len().saturating_sub(STDERR_TAIL_BYTES);
                state.stderr_tail.drain(..excess);
            }
        }
    }
}

async fn supervise(
    mut child: Child,
    entry: Arc<Entry>,
    reader: tokio::task::JoinHandle<()>,
    errors: tokio::task::JoinHandle<()>,
    launcher: Arc<Launcher>,
    stop: Arc<Notify>,
) {
    #[cfg(unix)]
    let mut leftovers = leftovers::Leftovers::of(child.id());
    #[cfg(unix)]
    let watching = leftovers.watch(|| {
        let state = entry.state.lock().unwrap();
        state.turn_active || state.something_runs()
    });
    #[cfg(not(unix))]
    let watching = std::future::pending::<()>();
    let mut killed = false;
    let status = tokio::select! {
        status = child.wait() => status,
        () = watching => unreachable!("it watches until the agent has gone"),
        _ = stop.notified() => {
            match tokio::time::timeout(STOP_GRACE, child.wait()).await {
                Ok(status) => status,
                Err(_) => {
                    killed = true;
                    #[cfg(unix)]
                    leftovers.hold_and_look().await;
                    let _ = child.start_kill();
                    child.wait().await
                }
            }
        }
    };
    // An agent that left as asked has ended its commands itself. One that
    // crashed, or was killed because it would not go, has not.
    #[cfg(unix)]
    if killed || !entry.state.lock().unwrap().stopping {
        leftovers.end().await;
    }
    // Whatever it printed before going is part of the transcript.
    for mut task in [reader, errors] {
        if tokio::time::timeout(DRAIN_LIMIT, &mut task).await.is_err() {
            task.abort();
        }
    }
    let exit_code = status.ok().and_then(|status| status.code());
    entry.finish(exit_code, &launcher);
}

fn no_images(provider_name: &str) -> Error {
    Error::Invalid(format!("{provider_name} cannot be sent pictures"))
}

/// How long the agent has to say whether it still holds a message.
const WITHDRAW_TIMEOUT: Duration = Duration::from_secs(10);
/// How many of the newest items are looked at for a message sent twice.
const SENT_AS_ITEMS: usize = 400;

fn validate_message(text: &str) -> Result<String> {
    let text = text.trim();
    if text.is_empty() {
        return Err(Error::Invalid("the message is empty".into()));
    }
    if text.contains('\0') {
        return Err(Error::Invalid(
            "the message must not contain NUL bytes".into(),
        ));
    }
    if text.len() > MAX_MESSAGE_BYTES {
        return Err(Error::Invalid(format!(
            "the message is too long ({} bytes; the limit is {MAX_MESSAGE_BYTES})",
            text.len()
        )));
    }
    Ok(text.to_string())
}

#[cfg(test)]
mod claude_lines_tests;
#[cfg(test)]
mod failure_tests;
#[cfg(test)]
mod fork_tests;
#[cfg(test)]
mod limit_tests;
#[cfg(test)]
mod monitor_tests;
#[cfg(test)]
mod tests;
