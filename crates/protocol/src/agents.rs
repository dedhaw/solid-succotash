//! Wire types for the `agents` feature: coding-agent CLIs ("providers") and
//! the sessions started with them.
//!
//! Nothing here ever carries a credential. Sign-in state is a three-way flag
//! derived from the provider's own status command.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

/// Whether the user is signed in to a provider, as far as its own CLI says.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AuthStatus {
    SignedIn,
    SignedOut,
    /// The CLI has no status command, is not installed, or did not answer.
    Unknown,
}

/// One entry of `GET /api/agents/providers`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Provider {
    /// Stable id used in every other call, e.g. `claude`.
    pub id: String,
    /// Human name, e.g. `Claude Code`.
    pub name: String,
    pub installed: bool,
    /// First line of the CLI's version output. Null if unavailable.
    pub version: Option<String>,
    pub auth: AuthStatus,
    /// True when `POST /api/agents/providers/{id}/login` can start a sign-in.
    pub can_login: bool,
    /// True when `POST /api/agents/providers/{id}/logout` can start a sign-out.
    #[serde(default)]
    pub can_logout: bool,
    /// False for providers the user defined in `agents/providers.toml`.
    pub builtin: bool,
    /// True when `POST /api/agents/chats` can run this provider as a structured
    /// chat. False: it can only run in a terminal (`POST /api/agents/sessions`).
    #[serde(default)]
    pub chat: bool,
    /// True when a chat message to this provider can carry pictures
    /// ([`SendChatMessage::images`]). False: name their paths in the text.
    #[serde(default)]
    pub images: bool,
    /// True when a chat with this provider has a [`ChatMode`]. False: it has
    /// none, and [`StartChat::mode`] does nothing. Missing on a daemon older
    /// than this field, where every chat has one.
    #[serde(default)]
    pub modes: bool,
    /// The modes that a chat with this provider can be in, in the order the
    /// app goes through them. Empty without `modes`. Missing on a daemon older
    /// than this field, where a chat with `modes` has every one.
    #[serde(default)]
    pub chat_modes: Vec<ChatMode>,
    /// The person's own settings for the CLI have it act without asking, also
    /// in a chat. For a chat that has not begun: a `ChatSession` says it too.
    #[serde(default, skip_serializing_if = "is_false")]
    pub never_asks: bool,
}

/// One model a provider's CLI offers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentModel {
    /// What goes after the CLI's model flag, verbatim.
    pub id: String,
    /// Human name. The id again when the CLI gives none.
    pub name: String,
    pub description: Option<String>,
    /// How hard the model can be told to think, least first, in the CLI's
    /// own words (`low`, `max`). Empty when it has no such levels.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub effort_levels: Vec<String>,
    /// The CLI says that the model takes no pictures. Absent otherwise, also
    /// when the CLI does not say.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub text_only: bool,
    /// False when the model menu leaves it out: it is not one of the first
    /// three of its provider, or the person took it out, and it was not added
    /// (`PUT /api/agents/models/shown`). Absent when true, and from a daemon
    /// older than this field, which shows every model.
    #[serde(default = "yes", skip_serializing_if = "is_true")]
    pub shown: bool,
}

fn yes() -> bool {
    true
}

fn is_true(value: &bool) -> bool {
    *value
}

/// Body of `PUT /api/agents/models/shown`: whether the model menu shows one
/// model of a provider.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShowModel {
    /// Provider id.
    pub provider: String,
    /// The model's id, as `GET /api/agents/models` lists it.
    pub model: String,
    pub shown: bool,
}

/// One entry of `GET /api/agents/models`: a provider that is installed and
/// not signed out, with the models its CLI lists.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderModels {
    /// Provider id, e.g. `claude`.
    pub provider: String,
    /// The provider's human name, e.g. `Claude Code`.
    pub name: String,
    /// Same as [`Provider::chat`].
    pub chat: bool,
    /// Name of the model the CLI uses when none is asked for. Null when it
    /// does not say.
    pub default_label: Option<String>,
    /// Empty when the CLI gave no list.
    pub models: Vec<AgentModel>,
    /// The effort levels of the model used when none is asked for. Empty
    /// when it has none, or the CLI does not say.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub default_effort_levels: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SessionStatus {
    Running,
    /// Exited with code 0.
    Finished,
    /// Exited with another code, or was killed (`exit_code` null).
    Failed,
}

/// One agent session. `GET /api/agents/sessions` returns an array of these.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Session {
    pub id: String,
    /// Provider id.
    pub provider: String,
    /// Absolute path of the worktree the agent runs in, on the daemon's machine.
    pub worktree: String,
    /// The terminal the agent runs in; see the `terminal` feature.
    pub terminal_id: String,
    pub title: String,
    pub status: SessionStatus,
    /// Null while running, and when the process was killed.
    pub exit_code: Option<i32>,
    /// Milliseconds since the Unix epoch.
    pub started_at_ms: u64,
    /// Worktrees this agent created, oldest first. Absolute paths.
    #[serde(default)]
    pub spawned: Vec<String>,
    /// The model it was started with. Null: the CLI's own default.
    #[serde(default)]
    pub model: Option<String>,
    /// The effort level it was started with. Missing: the CLI's own default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The one worktree whose workspace the session belongs to. It is
    /// `worktree` at the start, and becomes a worktree the agent creates to
    /// work in (not one of several made at once). If the home worktree is
    /// removed it falls back to `worktree`, or to the repository's main
    /// worktree when that is gone too. Empty only in a file saved before
    /// there was one; the daemon always answers with it set.
    #[serde(default)]
    pub home: String,
    /// What the agent itself last said it is doing. Missing: it said nothing
    /// (a CLI that does not report, or one just started), or it has ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub report: Option<AgentReport>,
}

/// What an agent in a terminal says it is doing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentState {
    Working,
    /// It waits for the person.
    Needs,
    /// It finished what it was asked.
    Done,
    /// It is at its prompt.
    Idle,
    /// What it was asked failed.
    Failed,
}

/// The last thing an agent in a terminal said about itself.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AgentReport {
    pub state: AgentState,
    /// It waits for the answer to a question rather than for a permission.
    #[serde(default)]
    pub question: bool,
    /// What it waits for, in its own words, when it gives any.
    #[serde(default)]
    pub message: Option<String>,
    /// Since when. Milliseconds since the Unix epoch.
    pub at_ms: u64,
}

/// Payload of the `agents`/`status` event: a session's `report` changed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionReported {
    /// Id of the `Session`.
    pub id: String,
    pub provider: String,
    pub worktree: String,
}

/// Payload of the `agents`/`moved` event: a terminal session's `home`
/// changed, because the agent created a worktree to work in or because the
/// worktree it was in is gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMoved {
    /// Id of the `Session`.
    pub id: String,
    pub provider: String,
    /// Its `home` from now on.
    pub home: String,
}

/// Body of `POST /api/agents/sessions`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartSession {
    pub provider: String,
    pub worktree: String,
    /// Initial prompt handed to the agent. Omit to start it idle.
    #[serde(default)]
    pub prompt: Option<String>,
    /// Shown in lists and on the terminal tab. Defaults to the prompt's first
    /// line, or the provider's name.
    #[serde(default)]
    pub title: Option<String>,
    /// A model id from `GET /api/agents/models`. Omit for the CLI's default.
    #[serde(default)]
    pub model: Option<String>,
    /// One of the model's `effort_levels`. Omit for the CLI's default.
    #[serde(default)]
    pub effort: Option<String>,
}

/// Response of `POST /api/agents/providers/{id}/login` and `.../logout`: the
/// terminal in which the provider's own sign-in or sign-out command is running.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LoginStarted {
    pub terminal_id: String,
}

/// Payload of the `agents`/`started` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionStarted {
    pub id: String,
    pub provider: String,
    pub worktree: String,
    pub terminal_id: String,
}

/// Payload of the `agents`/`finished` event. Published for failures too:
/// `exit_code` tells them apart (0 is success, null means killed).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionFinished {
    pub id: String,
    pub provider: String,
    /// What people call the provider ("Codex" for `codex`).
    #[serde(default)]
    pub provider_name: String,
    pub worktree: String,
    pub exit_code: Option<i32>,
    /// It crashed, or was killed from outside the app: nobody stopped it
    /// here. Left out when false.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub crashed: bool,
}

/// Which kind of session an agent is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentKind {
    /// A [`Session`]: the agent runs in a terminal.
    Terminal,
    /// A [`ChatSession`].
    Chat,
}

/// The agent named in an `agents`/`worktree_spawned` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawningAgent {
    pub kind: AgentKind,
    /// Id of the `Session` or `ChatSession`.
    pub id: String,
    pub provider: String,
    /// The worktree the agent was started in. Where it belongs now is
    /// `home` of its session; see `moved` and `from` of the event.
    pub worktree: String,
}

/// Payload of the `agents`/`worktree_spawned` event: an agent created a
/// worktree. `path` is now in that session's `spawned`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeSpawned {
    /// The repository's main worktree.
    pub repo: String,
    /// The new worktree.
    pub path: String,
    /// Null when the new worktree has no branch checked out.
    pub branch: Option<String>,
    pub agent: SpawningAgent,
    /// True when this made `path` the agent's `home`: it created the
    /// worktree to work in. False when the agent stays where it was (the
    /// worktree is for a sub-agent, or one of several made at once).
    #[serde(default)]
    pub moved: bool,
    /// The agent's `home` just before this. Empty only in a payload from a
    /// daemon that did not say it.
    #[serde(default)]
    pub from: String,
    /// Id of the workspace (`WorkspaceGroup`) the new worktree joined: the one
    /// that holds the agent's home, or for an agent at home in the main
    /// worktree the workspace its first worktree started. Empty when the
    /// worktree is no worktree of a registered repository.
    #[serde(default)]
    pub workspace: String,
}

/// One entry of `GET /api/agents/spawned`: a worktree an agent created, and
/// which agent. Kept until the worktree is removed, so it outlasts the
/// session that made it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SpawnedWorktree {
    /// The worktree. An absolute path.
    pub path: String,
    /// Provider id of the agent that created it.
    pub provider: String,
    pub kind: AgentKind,
    /// When it was noticed, in milliseconds since the Unix epoch.
    pub at_ms: u64,
}

// ---------------------------------------------------------------------------
// Chat sessions: an agent run as a structured conversation instead of as a
// program in a terminal. See "Chat sessions" in `docs/features/agents.md`.
// ---------------------------------------------------------------------------

/// What a chat session is doing, from the point of view of the person using it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatStatus {
    /// Nothing has been asked yet, or the last turn was interrupted or stopped.
    Idle,
    /// The agent is working on a turn.
    Working,
    /// The agent is waiting for a person: at least one permission request
    /// (listed in [`ChatSession::pending`]) or question
    /// ([`ChatSession::questions`]) is unanswered.
    Needs,
    /// The last turn finished and its answer is in the transcript.
    Done,
    /// The last turn ended in an error, or the agent's process died.
    Failed,
}

/// What a tool call does, so a client can pick its own words ("Read",
/// "Edited", "Running") without knowing each provider's tool names.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolKind {
    /// Reads a file. `target` is its path.
    Read,
    /// Changes an existing file. `target` is its path.
    Edit,
    /// Creates or overwrites a file. `target` is its path.
    Write,
    /// Runs a shell command. `target` is the command.
    Command,
    /// Searches files or the web. `target` is the pattern or query.
    Search,
    /// Fetches a URL. `target` is the URL.
    Fetch,
    /// Anything else. `target` is null; show the tool's name.
    Other,
}

/// State of a tool call or of a sub-agent.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ToolStatus {
    Running,
    Done,
    /// It reported an error, or the agent died first.
    Failed,
    /// A person (or a permission rule) refused it. It did not run.
    Denied,
    /// It was cut short while it ran, and not by an error: the user
    /// interrupted the turn or stopped the chat, or the app restarted. A
    /// daemon older than this status says `failed` for these.
    Stopped,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionStatus {
    Pending,
    Allowed,
    Denied,
    /// The agent withdrew the request (the turn was interrupted, or the agent
    /// ended) before anyone answered.
    Cancelled,
}

/// The answer to a permission request.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PermissionDecision {
    Allow,
    Deny,
}

/// One entry of a chat transcript. `id` is unique within its session and never
/// changes; an item is updated in place (same `id`) as it progresses.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatItem {
    pub id: String,
    /// When the item was created. Milliseconds since the Unix epoch.
    pub at_ms: u64,
    #[serde(flatten)]
    pub body: ChatItemBody,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ChatItemBody {
    /// Something the person said.
    User {
        /// Empty when the message is pictures alone.
        text: String,
        /// The pictures sent with it, in order. Absent when there are none.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ChatImage>,
        /// The [`SendChatMessage::queue_id`] it was sent with. Absent when it
        /// had none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        queue_id: Option<String>,
    },
    /// Text from the agent, or from one of its sub-agents. While `streaming`
    /// is true more text follows in `delta` events.
    Assistant {
        text: String,
        streaming: bool,
        /// Id of the `subagent` item that said this. Null: the agent itself.
        /// A client keeps a sub-agent's text out of the conversation and
        /// shows it with that sub-agent.
        #[serde(default)]
        subagent: Option<String>,
    },
    /// One tool call.
    Tool {
        /// The provider's own name for the tool, e.g. `Bash`.
        tool: String,
        kind: ToolKind,
        /// The file, command, pattern or URL. Paths inside the worktree are
        /// relative to it. Null when the tool has no single target.
        target: Option<String>,
        /// What the call is for, in the agent's own words ("Run the unit
        /// tests"). Null when the provider gave none. A client shows it in
        /// place of a command's shell line.
        #[serde(default)]
        description: Option<String>,
        status: ToolStatus,
        /// Lines added and removed, for `edit` and `write` once they are done.
        added: Option<u32>,
        removed: Option<u32>,
        /// Id of the `subagent` item that made this call. Null: the agent itself.
        subagent: Option<String>,
        /// One line more about the call than `target` says: the lines a read
        /// asked for ("lines 10-59"), where a search looks ("in src, *.ts"),
        /// or, for a tool with no target, the gist of its input (a skill's
        /// name, a query). At most 200 characters. Absent when there is none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        /// What the call printed or answered, once it has ended: a command's
        /// output, a search's hits, or why a call failed. At most about
        /// 8 KiB: of a longer one the start and the end are kept, with a line
        /// between them that says how much was left out. Absent when there is
        /// nothing to show (a read's text and an edit's "updated" are not
        /// kept).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        /// What an `edit` or `write` changed, once it is done. Absent for
        /// other calls and when the provider did not say.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff: Option<Vec<DiffHunk>>,
        /// True when `diff` is not the whole change (see [`DiffHunk`]).
        #[serde(default, skip_serializing_if = "is_false")]
        diff_truncated: bool,
        /// True for a command left running in the background: the agent got
        /// its answer at once and went on, and the call stays `running`
        /// until the command ends, which can be turns later.
        #[serde(default, skip_serializing_if = "is_false")]
        background: bool,
    },
    /// A sub-agent the agent started.
    Subagent {
        /// The sub-agent's type as the provider names it, e.g. `Explore`.
        name: String,
        /// The short task description the agent gave it.
        description: Option<String>,
        /// The task as the agent wrote it for the sub-agent. Null when the
        /// provider gave none.
        #[serde(default)]
        prompt: Option<String>,
        status: ToolStatus,
        /// True when it runs in the background: the agent goes on, and ends
        /// its turn, without waiting for it.
        #[serde(default, skip_serializing_if = "is_false")]
        background: bool,
        /// What it is doing now, in the provider's words ("Running List
        /// directory contents"). The latest only. At most 200 characters.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        activity: Option<String>,
        /// Tool calls it has made so far, tokens it has used and how long it
        /// has run, as the provider counts them. Updated as it works; final
        /// once it has ended.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_uses: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        /// Its final report to the agent, once it is `done`. At most 20,000
        /// characters.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<String>,
        /// Id of the `subagent` item that started this one. Absent: the
        /// agent itself did.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        subagent: Option<String>,
        /// When the provider said that it began. Absent while it waits to,
        /// and from a daemon older than this field.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        started_at_ms: Option<u64>,
    },
    /// A workflow the agent started: a script that runs many agents, in
    /// phases. It runs in the background: the turn can end before it does.
    Workflow {
        name: String,
        description: Option<String>,
        /// `denied`: it was not allowed to run.
        status: ToolStatus,
        /// When the provider said that it began.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        started_at_ms: Option<u64>,
        /// Every phase the script names, also those not reached yet.
        #[serde(default)]
        phases: Vec<WorkflowPhase>,
        /// Its agents so far, in the order the script started them: how many
        /// there will be is not known. At most 200.
        #[serde(default)]
        agents: Vec<WorkflowAgent>,
        /// Agents that are not in `agents`.
        #[serde(default, skip_serializing_if = "is_zero")]
        agents_omitted: u32,
        /// Tool calls, tokens and time of the whole workflow, as the provider
        /// counts them.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tool_uses: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<u64>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
        /// Why it `failed`, on one line. Absent when the provider did not say.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
    /// The agent asks to be allowed to do something. Answer with
    /// `POST /api/agents/chats/{id}/permissions/{request_id}` while `pending`.
    Permission {
        request_id: String,
        tool: String,
        kind: ToolKind,
        target: Option<String>,
        /// The `tool` items this is about, by id, when the provider says so.
        /// Empty: the nearest one before it with the same tool and target.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        calls: Vec<String>,
        status: PermissionStatus,
        /// What the request is for, in the provider's own words. Absent when
        /// it gave none.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        /// What exactly is asked: the change, the file, the plan.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<PermissionDetail>,
        /// Ways to allow this and not be asked again in this chat. Send one's
        /// `id` as `suggestion` with `allow`. Empty when there are none.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        suggestions: Vec<PermissionSuggestion>,
    },
    /// The end of a turn.
    Result {
        ok: bool,
        /// True when the turn ended because it was interrupted.
        interrupted: bool,
        /// Why the turn failed. Null when `ok`.
        error: Option<String>,
        /// How long the turn took, as the provider reports it.
        duration_ms: Option<u64>,
        /// What this turn cost in US dollars, where the provider says or it
        /// can be worked out. The session's `cost_usd` is the total.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cost_usd: Option<f64>,
        /// Tokens the agent wrote in this turn.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output_tokens: Option<u64>,
        /// Steps the agent took in this turn, as the provider counts them:
        /// roughly one per answer or round of tool calls.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        num_turns: Option<u32>,
    },
    /// The agent's process failed (could not continue, or died).
    Error { message: String },
    /// Something the harness or one of its hooks says to the person: a
    /// hook's message, a blocked prompt, a compacted conversation. Plain
    /// text, never the context a hook adds for the agent.
    Notice { text: String, level: NoticeLevel },
    /// The agent asks the person to choose. Answer with
    /// `POST /api/agents/chats/{id}/questions/{request_id}` while `pending`.
    Question {
        request_id: String,
        /// One to a few questions, asked together and answered together.
        questions: Vec<ChatQuestion>,
        /// What was answered, by question text: the labels chosen, or the
        /// person's own words. Empty until `answered`.
        #[serde(default)]
        answers: BTreeMap<String, Vec<String>>,
        status: QuestionStatus,
    },
    /// A shell command the person ran from the chat (`!git status`): theirs,
    /// not a call of the agent. The agent is told of it, and of what it
    /// printed, with the next user message.
    Shell {
        /// The command, without the `!`.
        command: String,
        /// Absolute path of the folder it ran in: the chat's `home`.
        cwd: String,
        /// True when that is the repository's main worktree because the
        /// chat's workspace had no worktree of its own yet.
        #[serde(default, skip_serializing_if = "is_false")]
        main_worktree: bool,
        /// `running`, then `done` (exit code 0), `failed`, or `stopped` (by
        /// the person, or by the app closing).
        status: ToolStatus,
        /// Absent while it runs and when it was stopped. 128 and the
        /// signal's number for a command that a signal ended.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        exit_code: Option<i32>,
        /// What it has printed so far, output and error output in the order
        /// they came, without escape codes. At most about 8 KiB, cut like a
        /// tool call's `output`. Absent when there is nothing.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        output: Option<String>,
        /// How long it ran, once it is over and that is known.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        duration_ms: Option<u64>,
    },
}

/// Body of `POST /api/agents/chats/{id}/shell`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunShell {
    /// What the person's login shell runs, without the `!`. At most 16 KiB.
    pub command: String,
}

/// A picture in a [`ChatItemBody::User`] message: where the daemon keeps its
/// copy of it, never the picture itself. The file can be gone.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatImage {
    /// Absolute path on the daemon's machine. Read it with
    /// `GET /api/fs/image`; it can be sent again as a [`ChatImageRef`].
    pub path: String,
    /// What the file was called.
    pub name: String,
    /// `image/png`, `image/jpeg`, `image/gif` or `image/webp`.
    pub media_type: String,
    /// In pixels, so that room can be kept for it before it has loaded.
    pub width: u32,
    pub height: u32,
}

/// One question of a [`ChatItemBody::Question`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatQuestion {
    /// The question, in full. Also the key its answer is sent under.
    pub question: String,
    /// A word or two for a tab or a chip ("Colour"). Null when not given.
    pub header: Option<String>,
    /// The choices offered. A person may also answer in their own words.
    pub options: Vec<QuestionOption>,
    /// True when more than one option may be chosen.
    pub multi_select: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct QuestionOption {
    pub label: String,
    /// What choosing it means. Null when not given.
    pub description: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QuestionStatus {
    Pending,
    Answered,
    /// Nobody answered: it was dismissed, the turn was interrupted, or the
    /// agent ended.
    Cancelled,
}

/// An unanswered question, as listed in [`ChatSession::questions`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingQuestion {
    pub request_id: String,
    /// The `question` item of the transcript this is shown as.
    pub item_id: String,
    pub questions: Vec<ChatQuestion>,
    pub at_ms: u64,
}

/// One answer in [`AnswerQuestion::answers`]: one label (or the person's own
/// words), or several for a question that takes more than one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum QuestionAnswer {
    One(String),
    Many(Vec<String>),
}

/// Body of `POST /api/agents/chats/{id}/questions/{request_id}`.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct AnswerQuestion {
    /// By question text: every question of the request needs one.
    #[serde(default)]
    pub answers: BTreeMap<String, QuestionAnswer>,
    /// True to not answer: the agent is told the person dismissed the
    /// question, and goes on without it. `answers` is then ignored.
    #[serde(default)]
    pub dismiss: bool,
}

/// What a chat's agent is doing right now, beyond "working". Comes and goes
/// within a turn.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatActivity {
    pub kind: ActivityKind,
    /// For `thinking`: about how many tokens of thought so far. Null until
    /// the provider says, and for `compacting`.
    pub tokens: Option<u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ActivityKind {
    /// The agent is thinking before it answers or acts.
    Thinking,
    /// The conversation is being summarized to make room.
    Compacting,
}

/// How full the agent's context window is, as the provider itself counts it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ContextUsage {
    pub used_tokens: u64,
    pub max_tokens: u64,
    /// `used_tokens` of `max_tokens`, 0 to 100, as the provider rounds it.
    pub percent: u32,
}

/// One of the account's usage limits, as the provider last reported it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RateLimit {
    /// The provider's name for the window, e.g. `five_hour`, `seven_day`.
    pub window: String,
    /// How much of it is used, 0 to 1. Null when not said.
    pub utilization: Option<f64>,
    /// When it starts over. Milliseconds since the Unix epoch.
    pub resets_at_ms: Option<u64>,
    /// The provider's word for where things stand, e.g. `allowed`,
    /// `allowed_warning`, `rejected`.
    pub status: String,
}

/// A chat whose last turn one of the account's usage limits refused.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LimitStop {
    /// When that limit starts over, as the provider said. Milliseconds since
    /// the Unix epoch. Null when it did not say: the chat then cannot go on
    /// by itself.
    pub resets_at_ms: Option<u64>,
    /// When the daemon sends the agent a message to go on. Null: it does not.
    pub continues_at_ms: Option<u64>,
}

/// Body of `POST /api/agents/chats/{id}/continue-at-reset`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetContinueAtReset {
    pub on: bool,
}

fn no_stops(count: &u32) -> bool {
    *count == 0
}

fn is_zero(value: &u32) -> bool {
    *value == 0
}

fn is_false(value: &bool) -> bool {
    !*value
}

/// One changed stretch of a file, as in a unified diff.
///
/// A diff is cut to fit: at most 20 hunks, 200 lines and 16 KiB in all, and
/// 400 characters a line. Whatever carries the hunks says so with a
/// `truncated` flag beside them.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffHunk {
    /// Line the hunk starts at in the file before the change, from 1. 0 when
    /// it is not known (a change that has not been made yet) or the file is
    /// new.
    pub old_start: u32,
    /// Line it starts at after the change. 0 when it is not known.
    pub new_start: u32,
    /// Each line with its sign first: ` ` unchanged, `-` removed, `+` added.
    pub lines: Vec<String>,
}

/// What a permission request asks for, in full. Text is cut to fit and says
/// so with `truncated`. `notes` say what else the call has.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PermissionDetail {
    /// A change to a file. The agent names the text it replaces, not where
    /// it is, so the hunks' line numbers are 0.
    Diff {
        path: String,
        hunks: Vec<DiffHunk>,
        #[serde(default, skip_serializing_if = "is_false")]
        truncated: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        notes: Vec<PermissionNote>,
    },
    /// A file to be written whole. `text` is at most 8 KiB.
    Content {
        path: String,
        text: String,
        #[serde(default, skip_serializing_if = "is_false")]
        truncated: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        notes: Vec<PermissionNote>,
    },
    /// A plan the agent wants to carry out, in Markdown. At most 24 KiB.
    Plan {
        text: String,
        #[serde(default, skip_serializing_if = "is_false")]
        truncated: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        notes: Vec<PermissionNote>,
    },
    /// A command `target` does not say all of: it is too long for it, or it
    /// has `notes`. Whole (at most 16 KiB).
    Command {
        text: String,
        #[serde(default, skip_serializing_if = "is_false")]
        truncated: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        notes: Vec<PermissionNote>,
    },
    /// Anything else as text: the call's input as indented JSON, or a change
    /// to several files as one patch. At most 4 KiB.
    Json {
        text: String,
        #[serde(default, skip_serializing_if = "is_false")]
        truncated: bool,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        notes: Vec<PermissionNote>,
    },
}

impl PermissionDetail {
    /// There is more than this: it must not be allowed on the strength of it.
    pub fn truncated(&self) -> bool {
        match self {
            Self::Diff { truncated, .. }
            | Self::Content { truncated, .. }
            | Self::Plan { truncated, .. }
            | Self::Command { truncated, .. }
            | Self::Json { truncated, .. } => *truncated,
        }
    }

    pub fn notes(&self) -> &[PermissionNote] {
        match self {
            Self::Diff { notes, .. }
            | Self::Content { notes, .. }
            | Self::Plan { notes, .. }
            | Self::Command { notes, .. }
            | Self::Json { notes, .. } => notes,
        }
    }
}

/// Something a request asks for that the rest of its [`PermissionDetail`]
/// does not show. It must be shown wherever the request can be allowed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionNote {
    /// A sentence, or a field of the call as "`name`: value".
    pub text: String,
    /// It makes the request allow more than it seems to.
    #[serde(default, skip_serializing_if = "is_false")]
    pub warning: bool,
}

/// A way to allow a permission request and not be asked again. It only ever
/// covers this chat: nothing in the user's settings files changes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PermissionSuggestion {
    /// Sent back as [`AnswerPermission::suggestion`].
    pub id: String,
    /// What it does, for a button: "Always allow `npm test *` in this chat".
    pub label: String,
}

/// How loud a [`ChatItemBody::Notice`] is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum NoticeLevel {
    Info,
    /// Something was stopped or went wrong (a hook blocked the prompt).
    Warning,
}

/// An unanswered permission request, as listed in [`ChatSession::pending`].
/// A question to the person is not one: see [`ChatSession::questions`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingPermission {
    pub request_id: String,
    /// The `permission` item of the transcript this request is shown as.
    pub item_id: String,
    pub tool: String,
    pub kind: ToolKind,
    pub target: Option<String>,
    pub at_ms: u64,
    /// As in the `permission` item.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<PermissionDetail>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub suggestions: Vec<PermissionSuggestion>,
}

/// One phase of a `workflow` item.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowPhase {
    /// What [`WorkflowAgent::phase`] names it by.
    pub index: u32,
    pub title: String,
}

/// One agent of a `workflow` item. Texts are on one line and cut to at most
/// 240 characters; a number is absent until the provider has reported it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkflowAgent {
    /// Unique in its workflow.
    pub index: u32,
    /// The provider's own id for it. Absent until it has given one, and then
    /// there is no transcript to ask for with
    /// `GET /api/agents/chats/{id}/workflows/{item_id}/agents/{index}`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub id: Option<String>,
    pub label: Option<String>,
    /// `index` of its phase. Absent: it belongs to none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phase: Option<u32>,
    pub status: WorkflowAgentStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// How its task begins.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt: Option<String>,
    /// While it runs: the tool it used last, by the provider's name for it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool: Option<String>,
    /// While it runs: what it used that tool on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_uses: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub duration_ms: Option<u64>,
    /// How its answer begins, once it is `done`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<String>,
    /// Why it `failed`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowAgentStatus {
    /// Asked for, and not begun: it waits for a free place.
    Waiting,
    Running,
    Done,
    Failed,
    /// Cut short with the workflow.
    Stopped,
}

/// What one agent of a `workflow` item said and did, as far as the provider's
/// own files tell: no provider promises them, so there may be nothing.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct WorkflowTranscript {
    /// `user` (its task), `assistant`, `tool`, `subagent` and `notice` items,
    /// oldest first. Their ids are not those of the chat's items, and their
    /// `at_ms` is 0: not known.
    pub items: Vec<ChatItem>,
    /// True when what came before `items` was left out.
    #[serde(default, skip_serializing_if = "is_false")]
    pub truncated: bool,
    /// Why there is nothing to show. Absent when there is something.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub missing: Option<TranscriptMissing>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptMissing {
    /// The provider did not say where it writes it.
    NotRecorded,
    /// There is no file, or not where the provider keeps such files: not
    /// written yet, or deleted since.
    NoFile,
    /// There is a file, and nothing in it is understood: the provider
    /// writes them another way now.
    NotUnderstood,
}

/// A sub-agent of a chat session, as listed in [`ChatSession::subagents`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SubagentSummary {
    /// The `subagent` or `workflow` item of the transcript.
    pub item_id: String,
    pub name: String,
    pub description: Option<String>,
    pub status: ToolStatus,
}

/// How much a chat's agent does without asking first.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatMode {
    /// The agent acts by itself; the provider's own safety check stops what
    /// looks risky. The default.
    Auto,
    /// Every edit and every command that is not plainly harmless is asked
    /// about first.
    Ask,
    /// File edits are made without asking; other actions are asked about.
    AcceptEdits,
    /// The agent only reads and plans; it changes nothing.
    Plan,
}

/// One chat session. `GET /api/agents/chats` returns an array of these, and
/// the `agent_chat`/`session` event carries one.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatSession {
    pub id: String,
    /// Provider id.
    pub provider: String,
    /// Absolute path of the worktree the agent was started in, on the
    /// daemon's machine.
    pub worktree: String,
    /// The one worktree whose workspace the chat belongs to. It is `worktree`
    /// at the start, and becomes a worktree the chat creates to work in or is
    /// handed. A worktree made for a sub-agent, or one of several made at
    /// once, does not change it, except that the first worktree of a chat
    /// started with `make_worktree` always does. If the home worktree is
    /// removed it falls back to `worktree`, or to the repository's main
    /// worktree when that is gone too. Empty only in a file saved before
    /// there was one; the daemon always answers with it set.
    #[serde(default)]
    pub home: String,
    /// True for a chat started with `make_worktree` that has not created or
    /// been handed a worktree yet.
    #[serde(default)]
    pub awaiting_worktree: bool,
    pub title: String,
    pub status: ChatStatus,
    /// True while the agent's process is alive and can take a message.
    pub running: bool,
    /// The model the provider says it is using. Null until it has said so.
    pub model: Option<String>,
    /// The model that was asked for, at start or with
    /// `POST /api/agents/chats/{id}/model`. Null: the CLI's own default.
    #[serde(default)]
    pub requested_model: Option<String>,
    /// What the session has cost so far in US dollars, as the provider reports
    /// it at the end of each turn. Null until then, or if it does not say.
    pub cost_usd: Option<f64>,
    /// How much the agent does without asking. Null when the provider has
    /// no such modes.
    #[serde(default)]
    pub mode: Option<ChatMode>,
    /// Unanswered permission requests, oldest first.
    pub pending: Vec<PendingPermission>,
    /// Every sub-agent started in this session, oldest first.
    pub subagents: Vec<SubagentSummary>,
    /// Worktrees this agent created, oldest first. Absolute paths.
    #[serde(default)]
    pub spawned: Vec<String>,
    /// Milliseconds since the Unix epoch.
    pub started_at_ms: u64,
    pub updated_at_ms: u64,
    /// Number of this session's last event. Every `session`, `item` and
    /// `delta` event of a session takes the next number, starting at 1.
    pub seq: u64,
    /// True for an ended chat (`running: false`) that a message can start
    /// again: `POST /api/agents/chats/{id}/messages` then runs the agent anew
    /// on the same conversation, and the transcript goes on. False while the
    /// agent is alive, and for an ended chat that cannot be carried on (the
    /// provider is gone or cannot resume, the worktree is gone, the agent
    /// never said which conversation it was in, or it refused to resume).
    #[serde(default)]
    pub resumable: bool,
    /// Questions the agent asked the person that are not answered yet,
    /// oldest first. Like `pending`, one makes the status `needs`.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub questions: Vec<PendingQuestion>,
    /// What the agent is doing right now, when the provider says more than
    /// "working": thinking, or compacting the conversation. Absent
    /// otherwise, and always when no turn is running. Changes of the token
    /// count alone are published about once a second.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub activity: Option<ChatActivity>,
    /// Tokens the agent has written in the turn that is running, so far:
    /// the provider's own count of every answer of the turn that is
    /// complete, plus a running count of the one being written (which its
    /// own count replaces when it is complete, so the number can step back a
    /// little). The turn's `result` item has the final count. Absent when no
    /// turn runs, and for a provider that does not say. Changes of it alone
    /// are published about once a second.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub turn_tokens: Option<u64>,
    /// How full the context window is, as of the end of the last turn.
    /// Absent until a turn has ended, or if the provider does not say.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context: Option<ContextUsage>,
    /// The account's usage limits as the provider last reported them, one
    /// entry a window. Empty until it has.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub limits: Vec<RateLimit>,
    /// The last turn was refused by one of them. Absent once a message was
    /// sent, or the agent has done a turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_stop: Option<LimitStop>,
    /// The agent holds a message that is sent with a
    /// [`SendChatMessage::queue_id`] while it works, and takes it at its next
    /// step. Absent: it does not, and such a message is refused as any other.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub holds: bool,
    /// How often a usage limit has stopped the chat since a person last wrote
    /// to it. It stays when the chat went on by itself. While it is not 0, a
    /// client MUST NOT send by itself what a person wrote earlier. Absent: 0.
    #[serde(default, skip_serializing_if = "no_stops")]
    pub limit_stops: u32,
    /// A person switched on that this chat goes on by itself when a usage
    /// limit that stopped it has reset. Absent: it does not.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub continue_at_reset: bool,
    /// The mode the agent says it is in, in the provider's own word, when
    /// it is one this app does not offer (`bypassPermissions`). `mode` then
    /// still holds the last mode the app knows, which is no longer true:
    /// show this instead. Absent while the agent is in a mode the app knows.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub other_mode: Option<String>,
    /// The person's own settings for the provider have the agent run commands
    /// and change files without asking, and the chat cannot change that. Say
    /// so for as long as the chat is shown.
    #[serde(default, skip_serializing_if = "is_false")]
    pub never_asks: bool,
    /// The effort level that was asked for, at start or with
    /// `POST /api/agents/chats/{id}/effort`. Absent: the CLI's own default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
    /// The effort level the agent says it works at, which is how its default
    /// is known. Absent until it has said so, or when the model has none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effort_in_use: Option<String>,
    /// The MCP servers of the running agent, as of the start or end of the
    /// last turn or the last `POST /api/agents/chats/{id}/mcp`. Empty when it
    /// has none, and once it has ended.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub mcp_servers: Vec<McpServer>,
    /// True if the provider can copy a conversation, so that this chat can
    /// be forked: `POST /api/agents/chats/{id}/fork`.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub can_fork: bool,
    /// Id of the first `user` item the chat can be rewound to; it can be to
    /// every later one too. Absent if there is none: nothing was said yet,
    /// or everything was said before the daemon kept what this takes.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rewindable_from: Option<String>,
    /// The chat this one is a copy of. Absent if it is not one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub forked_from: Option<ChatForkedFrom>,
    /// True for a chat whose idle agent the daemon shut down to save memory,
    /// or did not start again when it started itself. `running` is then false
    /// and `resumable` true, but the chat did not end: show it as the idle
    /// chat it is. The next message starts its agent again. Absent otherwise.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub asleep: bool,
    /// True while no turn runs but a sub-agent goes on, and
    /// `POST /api/agents/chats/{id}/interrupt` ends that. `status` stays what
    /// the turn made it, since the chat takes a message all the same. Absent
    /// otherwise, also for a provider that cannot end only that.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub still_working: bool,
    /// The chat finished or failed, with its sub-agents, and nobody has looked at it since
    /// (`POST /api/agents/chats/{id}/seen`). Absent otherwise.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub unseen: bool,
    /// The agent has a command running that waits for a pull request's
    /// checks, or merges one. It can be so after the turn, for a command in
    /// the background. Absent otherwise, and once the agent has ended.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pull_step: Option<PullStep>,
}

/// What a chat's agent is doing about a pull request right now.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullStep {
    pub kind: PullStepKind,
    /// The pull request's number, when the command names it, or once the
    /// app has looked it up for a chat that monitors.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub number: Option<u64>,
    /// How its checks stand, while the chat monitors it and once the app has
    /// read them.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub checks: Option<PullStepChecks>,
}

/// The checks of a monitored pull request's head commit, counted. Only the
/// newest run of each check counts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullStepChecks {
    pub total: u32,
    /// Not finished yet.
    pub pending: u32,
    /// Failed, timed out, cancelled or in need of action.
    pub failed: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PullStepKind {
    /// It waits for the checks to end, to merge after or to see how they went.
    Checks,
    /// It merges the pull request.
    Merging,
    /// It was asked to monitor the pull request (`/monitor-pr`) and is at it:
    /// it waits for the checks and looks into the ones that fail.
    Monitoring,
}

/// Where a chat was copied from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatForkedFrom {
    /// The source's id. The source may have been removed since.
    pub id: String,
    /// The source's title when the copy was made.
    pub title: String,
    /// The copy ends before one of the source's messages.
    #[serde(default)]
    pub rewound: bool,
}

/// Body of `POST /api/agents/chats/{id}/fork`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ForkChat {
    /// Id of a `user` item: the copy ends just before it. Absent: all of the
    /// chat, or while a turn runs all that came before that turn.
    #[serde(default)]
    pub before_item: Option<String>,
}

/// An MCP server of a chat. Its command, URL, headers and environment are
/// never told: they can hold credentials.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct McpServer {
    pub name: String,
    /// `connected`, `connecting`, `failed`, `needs_sign_in` or `off`; any
    /// other word is the provider's own.
    pub status: String,
    /// Where it is set up, in the provider's word (`project`, `user`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scope: Option<String>,
    /// How many tools it has. Absent unless it is connected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools: Option<u32>,
    /// Why it failed: one short line.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// Body of `POST /api/agents/chats/{id}/mcp`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct RefreshMcp {
    /// Name of a server to connect to again first. Omit to only look again.
    #[serde(default)]
    pub reconnect: Option<String>,
}

/// How long an agent sits idle before it is shut down, unless set otherwise.
pub const DEFAULT_SLEEP_AFTER_SECS: u64 = 30 * 60;

/// How the daemon looks after chats. `GET /api/agents/chat-settings`, and the
/// `agent_chat`/`settings` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ChatSettings {
    /// Seconds an agent sits idle before its process is shut down. 0: never.
    pub sleep_after_secs: u64,
    /// Chats nobody has used for this many days are deleted, for good. 0:
    /// never, which is what holds unless a person sets it.
    pub delete_unused_days: u32,
    /// The daemon's machine does not go to sleep by itself while an agent
    /// works. Absent where the daemon cannot do that (anywhere but macOS).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub keep_awake: Option<bool>,
    /// It is being kept awake right now. Told, never set.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub awake_now: Option<bool>,
}

impl Default for ChatSettings {
    fn default() -> Self {
        Self {
            sleep_after_secs: DEFAULT_SLEEP_AFTER_SECS,
            delete_unused_days: 0,
            keep_awake: None,
            awake_now: None,
        }
    }
}

/// Body of `PATCH /api/agents/chat-settings`: only what is given changes.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct ChatSettingsPatch {
    pub sleep_after_secs: Option<u64>,
    pub delete_unused_days: Option<u32>,
    /// Refused where [`ChatSettings::keep_awake`] is absent.
    pub keep_awake: Option<bool>,
}

/// Query of `GET /api/agents/chat-cleanup`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCleanupQuery {
    /// Absent or 0: `unused` is empty.
    #[serde(default)]
    pub days: u32,
}

/// Response of `GET /api/agents/chat-cleanup`: chats that could go, by id.
/// Asking deletes nothing.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCleanup {
    /// What `delete_unused_days` set to `days` would delete now.
    pub unused: Vec<String>,
    /// Chats without a live agent whose worktree is no directory (any more)
    /// and whose work did not move into another one that is.
    pub worktree_gone: Vec<String>,
    /// Chats in which a shell command of the person's (`!npm run dev`) runs
    /// now, whether their agent is alive or not. Deleting one ends it.
    #[serde(default)]
    pub running_commands: Vec<String>,
}

/// Body of `POST /api/agents/open-chats`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenChats {
    /// Ids of every chat that a tab of this window holds. Unknown ids are
    /// ignored.
    pub chats: Vec<String>,
}

/// Response of `GET /api/agents/chats/{id}`: the session and its transcript so
/// far. Events of this session with a `seq` greater than `session.seq` come
/// after this snapshot; the others are already in it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatTranscript {
    pub session: ChatSession,
    pub items: Vec<ChatItem>,
}

/// Body of `POST /api/agents/chats`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct StartChat {
    pub provider: String,
    pub worktree: String,
    /// First message. Omit to start the agent idle.
    #[serde(default)]
    pub prompt: Option<String>,
    /// Defaults to the prompt's first line, or the provider's name.
    #[serde(default)]
    pub title: Option<String>,
    /// Defaults to `auto`. Ignored by a provider that has no modes.
    #[serde(default)]
    pub mode: Option<ChatMode>,
    /// True for a chat started in a workspace that has no worktree yet:
    /// `worktree` is the repository's main worktree, and the agent is asked,
    /// with its first message, to create a worktree for the work and do it
    /// there. The request is not part of the transcript.
    #[serde(default)]
    pub make_worktree: bool,
    /// A model id from `GET /api/agents/models`. Omit for the CLI's default.
    #[serde(default)]
    pub model: Option<String>,
    /// One of the model's `effort_levels`. Omit for the CLI's default.
    #[serde(default)]
    pub effort: Option<String>,
    /// Pictures of the first message, as in [`SendChatMessage::images`].
    /// With pictures and no `prompt` they are the first message.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ChatImageRef>,
}

/// Body of `POST /api/agents/chats/{id}/effort`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetChatEffort {
    /// Null or absent: back to the CLI's own default.
    #[serde(default)]
    pub effort: Option<String>,
}

/// Body of `POST /api/agents/chats/{id}/model`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetChatModel {
    /// Null or absent: back to the CLI's own default.
    #[serde(default)]
    pub model: Option<String>,
}

/// Body of `POST /api/agents/chats/{id}/title`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameChat {
    /// The new title: one line, at most 120 characters, not empty.
    pub title: String,
}

/// One entry of `GET /api/agents/commands`: a slash command the provider's
/// CLI takes as a message (`/name arguments`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCommand {
    /// Without the slash, e.g. `compact`.
    pub name: String,
    /// One line on what it does. Empty when the CLI gives none.
    pub description: String,
    /// What to type after the name, e.g. `<model>` or `[on|off]`. Null when
    /// it takes nothing.
    pub argument_hint: Option<String>,
    /// Other names it answers to, without the slash.
    #[serde(default)]
    pub aliases: Vec<String>,
}

/// Query of `GET /api/agents/commands`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatCommandsQuery {
    /// Provider id.
    pub provider: String,
    /// Absolute path of the worktree the chat is (or will be) in.
    pub worktree: String,
}

/// Body of `POST /api/agents/chats/{id}/mode`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SetChatMode {
    pub mode: ChatMode,
}

/// Body of `POST /api/agents/chats/{id}/messages`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SendChatMessage {
    /// May be empty when there are `images`.
    #[serde(default)]
    pub text: String,
    /// Pictures the agent is to see, in order. At most 20.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<ChatImageRef>,
    /// A UUID the client made for this message, for one that waits in the
    /// client's queue. The same id never makes two messages: sent again, the
    /// answer is what became of the first. With it, and in a chat that
    /// [`ChatSession::holds`], a message sent while the agent works is not
    /// refused: the agent holds it and takes it at its next step, or when the
    /// turn ends. The answer is then `202` with `null`, and the `user` item
    /// comes, with this id, when the agent takes the message. Until then
    /// `DELETE /api/agents/chats/{id}/queue/{queue_id}` takes it back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queue_id: Option<String>,
}

/// A picture to send, by the file it is in.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatImageRef {
    /// Absolute path on the daemon's machine: a file it kept
    /// (`POST /api/fs/drop`, or an earlier [`ChatImage`]), or one in the
    /// chat's worktree. Any other is refused.
    pub path: String,
    /// What to call it. Omit for the file's own name.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
}

/// Body of `POST /api/agents/chats/{id}/worktrees`: a worktree that was
/// created for this chat's work by someone else (the app, when the user names
/// a workspace that had no worktree yet).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AdoptWorktree {
    /// Absolute path of the worktree.
    pub path: String,
}

/// Body of `POST /api/agents/chats/{id}/permissions/{request_id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnswerPermission {
    pub decision: PermissionDecision,
    /// With `deny`: told to the agent as the reason. Optional.
    #[serde(default)]
    pub message: Option<String>,
    /// With `allow`: the `id` of one of the request's `suggestions`, to also
    /// not be asked the same again in this chat. Optional.
    #[serde(default)]
    pub suggestion: Option<String>,
}

/// Payload of the `agent_chat`/`item` event: an item was added, or replaced
/// (same `item.id`).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ChatItemEvent {
    pub session_id: String,
    pub seq: u64,
    pub item: ChatItem,
}

/// Payload of the `agent_chat`/`delta` event: append `text` to the `assistant`
/// item `item_id`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatDeltaEvent {
    pub session_id: String,
    pub seq: u64,
    pub item_id: String,
    pub text: String,
}

/// Payload of the `agent_chat`/`removed` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatRemoved {
    pub id: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn session_serialises_in_the_documented_shape() {
        let session = Session {
            id: "s1".into(),
            provider: "claude".into(),
            worktree: "/repo/wt".into(),
            terminal_id: "t1".into(),
            title: "Fix the bug".into(),
            status: SessionStatus::Running,
            exit_code: None,
            started_at_ms: 7,
            spawned: vec!["/repo/wt-2".into()],
            model: Some("sonnet".into()),
            effort: None,
            home: "/repo/wt".into(),
            report: None,
        };
        assert_eq!(
            serde_json::to_value(&session).unwrap(),
            serde_json::json!({
                "id": "s1",
                "provider": "claude",
                "worktree": "/repo/wt",
                "terminal_id": "t1",
                "title": "Fix the bug",
                "status": "running",
                "exit_code": null,
                "started_at_ms": 7,
                "spawned": ["/repo/wt-2"],
                "model": "sonnet",
                "home": "/repo/wt",
            })
        );
    }

    #[test]
    fn sessions_from_an_older_daemon_have_spawned_nothing() {
        let session: Session = serde_json::from_str(
            r#"{ "id": "s1", "provider": "claude", "worktree": "/w", "terminal_id": "t1",
                 "title": "x", "status": "running", "exit_code": null, "started_at_ms": 7 }"#,
        )
        .unwrap();
        assert!(session.spawned.is_empty());
        assert_eq!(session.model, None);
        assert_eq!(session.home, "");

        let chat: ChatSession = serde_json::from_str(
            r#"{ "id": "c1", "provider": "claude", "worktree": "/w", "title": "x",
                 "status": "idle", "running": true, "model": null, "cost_usd": null,
                 "pending": [], "subagents": [], "started_at_ms": 1, "updated_at_ms": 1,
                 "seq": 1 }"#,
        )
        .unwrap();
        assert!(chat.spawned.is_empty());
        assert_eq!(chat.requested_model, None);
        assert_eq!((chat.home.as_str(), chat.awaiting_worktree), ("", false));
        assert!(chat.questions.is_empty() && chat.limits.is_empty());
        assert!(!chat.never_asks);
        assert_eq!(
            (chat.activity, chat.context, chat.other_mode),
            (None, None, None)
        );
    }

    #[test]
    fn provider_models_serialise_in_the_documented_shape() {
        let entry = ProviderModels {
            provider: "claude".into(),
            name: "Claude Code".into(),
            chat: true,
            default_label: Some("Opus 5.5".into()),
            models: vec![
                AgentModel {
                    id: "sonnet".into(),
                    name: "Sonnet 5.5".into(),
                    description: Some("Most efficient for simpler tasks".into()),
                    effort_levels: vec!["low".into(), "high".into()],
                    text_only: false,
                    shown: true,
                },
                AgentModel {
                    id: "ollama/qwen".into(),
                    name: "ollama/qwen".into(),
                    description: None,
                    effort_levels: Vec::new(),
                    text_only: false,
                    shown: true,
                },
            ],
            default_effort_levels: Vec::new(),
        };
        assert_eq!(
            serde_json::to_value(&entry).unwrap(),
            serde_json::json!({
                "provider": "claude",
                "name": "Claude Code",
                "chat": true,
                "default_label": "Opus 5.5",
                "models": [
                    { "id": "sonnet", "name": "Sonnet 5.5",
                      "description": "Most efficient for simpler tasks",
                      "effort_levels": ["low", "high"] },
                    { "id": "ollama/qwen", "name": "ollama/qwen", "description": null },
                ],
            })
        );
    }

    #[test]
    fn a_model_is_optional_wherever_one_can_be_asked_for() {
        let chat: StartChat =
            serde_json::from_str(r#"{ "provider": "claude", "worktree": "/w" }"#).unwrap();
        assert_eq!(chat.model, None);
        let chat: StartChat = serde_json::from_str(
            r#"{ "provider": "claude", "worktree": "/w", "model": "sonnet" }"#,
        )
        .unwrap();
        assert_eq!(chat.model.as_deref(), Some("sonnet"));
        let set: SetChatModel = serde_json::from_str(r#"{ "model": null }"#).unwrap();
        assert_eq!(set.model, None);
        let set: SetChatModel = serde_json::from_str(r#"{ "model": "opus" }"#).unwrap();
        assert_eq!(set.model.as_deref(), Some("opus"));
    }

    #[test]
    fn worktree_spawned_serialises_in_the_documented_shape() {
        let event = WorktreeSpawned {
            repo: "/repo".into(),
            path: "/repo-wt/fix".into(),
            branch: None,
            agent: SpawningAgent {
                kind: AgentKind::Chat,
                id: "c1".into(),
                provider: "claude".into(),
                worktree: "/repo".into(),
            },
            moved: true,
            from: "/repo-wt/earlier".into(),
            workspace: "ws_1".into(),
        };
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            serde_json::json!({
                "repo": "/repo",
                "path": "/repo-wt/fix",
                "branch": null,
                "agent": {
                    "kind": "chat",
                    "id": "c1",
                    "provider": "claude",
                    "worktree": "/repo",
                },
                "moved": true,
                "from": "/repo-wt/earlier",
                "workspace": "ws_1",
            })
        );
    }

    #[test]
    fn worktree_spawned_from_an_older_daemon_moved_nobody() {
        let event: WorktreeSpawned = serde_json::from_str(
            r#"{ "repo": "/repo", "path": "/repo-wt/fix", "branch": "fix",
                 "agent": { "kind": "terminal", "id": "s1", "provider": "claude",
                            "worktree": "/repo" } }"#,
        )
        .unwrap();
        assert!(!event.moved);
        assert_eq!(event.from, "");
    }

    #[test]
    fn a_provider_from_a_daemon_without_sign_out_cannot_sign_out() {
        let provider: Provider = serde_json::from_str(
            r#"{ "id": "claude", "name": "Claude Code", "installed": true,
                 "version": null, "auth": "unknown", "can_login": true, "builtin": true }"#,
        )
        .unwrap();
        assert!(!provider.can_logout);
    }

    #[test]
    fn start_session_needs_only_provider_and_worktree() {
        let body: StartSession =
            serde_json::from_str(r#"{ "provider": "codex", "worktree": "/w" }"#).unwrap();
        assert_eq!(body.prompt, None);
        assert_eq!(body.title, None);
        assert_eq!(body.model, None);
    }

    #[test]
    fn auth_status_uses_snake_case() {
        assert_eq!(
            serde_json::to_string(&AuthStatus::SignedOut).unwrap(),
            r#""signed_out""#
        );
    }

    #[test]
    fn chat_items_are_flat_objects_tagged_by_type() {
        let item = ChatItem {
            id: "i3".into(),
            at_ms: 9,
            body: ChatItemBody::Tool {
                tool: "Edit".into(),
                kind: ToolKind::Edit,
                target: Some("lib/auth.ts".into()),
                description: None,
                status: ToolStatus::Done,
                added: Some(9),
                removed: Some(4),
                subagent: None,
                summary: None,
                output: None,
                diff: None,
                diff_truncated: false,
                background: false,
            },
        };
        let json = serde_json::json!({
            "id": "i3",
            "at_ms": 9,
            "type": "tool",
            "tool": "Edit",
            "kind": "edit",
            "target": "lib/auth.ts",
            "description": null,
            "status": "done",
            "added": 9,
            "removed": 4,
            "subagent": null,
        });
        assert_eq!(serde_json::to_value(&item).unwrap(), json);
        assert_eq!(
            serde_json::from_value::<ChatItem>(json.clone()).unwrap(),
            item
        );

        // A transcript saved before `description` existed still loads.
        let mut old = json;
        old.as_object_mut().unwrap().remove("description");
        assert_eq!(serde_json::from_value::<ChatItem>(old).unwrap(), item);
    }

    #[test]
    fn notice_items_carry_text_and_a_level() {
        let item = ChatItem {
            id: "i5".into(),
            at_ms: 2,
            body: ChatItemBody::Notice {
                text: "This session is recorded.".into(),
                level: NoticeLevel::Info,
            },
        };
        let json = serde_json::json!({
            "id": "i5",
            "at_ms": 2,
            "type": "notice",
            "text": "This session is recorded.",
            "level": "info",
        });
        assert_eq!(serde_json::to_value(&item).unwrap(), json);
        assert_eq!(serde_json::from_value::<ChatItem>(json).unwrap(), item);
    }

    #[test]
    fn permission_items_and_answers_use_the_documented_words() {
        let item = ChatItem {
            id: "i4".into(),
            at_ms: 1,
            body: ChatItemBody::Permission {
                request_id: "r1".into(),
                tool: "Bash".into(),
                kind: ToolKind::Command,
                target: Some("npm install".into()),
                calls: vec![],
                status: PermissionStatus::Pending,
                description: None,
                detail: None,
                suggestions: vec![],
            },
        };
        let json = serde_json::to_value(&item).unwrap();
        assert_eq!(json["type"], "permission");
        assert_eq!(json["kind"], "command");
        assert_eq!(json["status"], "pending");
        // What is not there is left out, as a daemon before it would.
        for key in ["description", "detail", "suggestions"] {
            assert!(json.get(key).is_none(), "{key}");
        }

        let answer: AnswerPermission = serde_json::from_str(r#"{ "decision": "deny" }"#).unwrap();
        assert_eq!(answer.decision, PermissionDecision::Deny);
        assert_eq!(answer.message, None);
        assert_eq!(answer.suggestion, None);
        let answer: AnswerPermission =
            serde_json::from_str(r#"{ "decision": "allow", "suggestion": "s0" }"#).unwrap();
        assert_eq!(answer.suggestion.as_deref(), Some("s0"));
    }

    #[test]
    fn what_a_tool_did_and_what_a_request_asks_travel_in_the_documented_shape() {
        let hunk = DiffHunk {
            old_start: 7,
            new_start: 7,
            lines: vec![" one".into(), "-two".into(), "+three".into()],
        };
        let tool = ChatItem {
            id: "i3".into(),
            at_ms: 9,
            body: ChatItemBody::Tool {
                tool: "Edit".into(),
                kind: ToolKind::Edit,
                target: Some("lib/auth.ts".into()),
                description: None,
                status: ToolStatus::Failed,
                added: Some(1),
                removed: Some(1),
                subagent: None,
                summary: Some("lines 1-20".into()),
                output: Some("it broke".into()),
                diff: Some(vec![hunk.clone()]),
                diff_truncated: true,
                background: false,
            },
        };
        let json = serde_json::to_value(&tool).unwrap();
        assert_eq!(json["summary"], "lines 1-20");
        assert_eq!(json["output"], "it broke");
        assert_eq!(
            json["diff"],
            serde_json::json!([{ "old_start": 7, "new_start": 7,
                "lines": [" one", "-two", "+three"] }])
        );
        assert_eq!(json["diff_truncated"], true);
        assert_eq!(serde_json::from_value::<ChatItem>(json).unwrap(), tool);

        let details = [
            (
                PermissionDetail::Diff {
                    path: "a.txt".into(),
                    hunks: vec![hunk],
                    truncated: false,
                    notes: vec![],
                },
                serde_json::json!({ "type": "diff", "path": "a.txt", "hunks": [
                    { "old_start": 7, "new_start": 7, "lines": [" one", "-two", "+three"] }] }),
            ),
            (
                PermissionDetail::Content {
                    path: "new.txt".into(),
                    text: "one\n".into(),
                    truncated: true,
                    notes: vec![],
                },
                serde_json::json!({ "type": "content", "path": "new.txt", "text": "one\n",
                    "truncated": true }),
            ),
            (
                PermissionDetail::Plan {
                    text: "# Plan".into(),
                    truncated: false,
                    notes: vec![],
                },
                serde_json::json!({ "type": "plan", "text": "# Plan" }),
            ),
            (
                PermissionDetail::Command {
                    text: "make".into(),
                    truncated: false,
                    notes: vec![],
                },
                serde_json::json!({ "type": "command", "text": "make" }),
            ),
            (
                PermissionDetail::Json {
                    text: "{}".into(),
                    truncated: false,
                    notes: vec![],
                },
                serde_json::json!({ "type": "json", "text": "{}" }),
            ),
        ];
        for (detail, json) in details {
            assert_eq!(serde_json::to_value(&detail).unwrap(), json);
            assert_eq!(
                serde_json::from_value::<PermissionDetail>(json).unwrap(),
                detail
            );
        }

        let pending = PendingPermission {
            request_id: "r1".into(),
            item_id: "i4".into(),
            tool: "Bash".into(),
            kind: ToolKind::Command,
            target: Some("touch x1".into()),
            at_ms: 1,
            description: Some("Create file x1".into()),
            detail: None,
            suggestions: vec![PermissionSuggestion {
                id: "s0".into(),
                label: "Always allow `touch x1 *` in this chat".into(),
            }],
        };
        let json = serde_json::to_value(&pending).unwrap();
        assert_eq!(json["description"], "Create file x1");
        assert_eq!(
            json["suggestions"],
            serde_json::json!([{ "id": "s0",
                "label": "Always allow `touch x1 *` in this chat" }])
        );
        // One listed by a daemon from before these fields still reads.
        let old = serde_json::json!({ "request_id": "r1", "item_id": "i4", "tool": "Bash",
            "kind": "command", "target": "touch x1", "at_ms": 1 });
        let old: PendingPermission = serde_json::from_value(old).unwrap();
        assert_eq!((old.description, old.detail), (None, None));
        assert!(old.suggestions.is_empty());
    }

    #[test]
    fn a_provider_from_an_older_daemon_does_not_support_chat() {
        let provider: Provider = serde_json::from_str(
            r#"{ "id": "x", "name": "X", "installed": true, "version": null,
                 "auth": "unknown", "can_login": false, "builtin": false }"#,
        )
        .unwrap();
        assert!(!provider.chat);
    }

    #[test]
    fn questions_activity_and_usage_travel_in_the_documented_shape() {
        let question = ChatItem {
            id: "i4".into(),
            at_ms: 9,
            body: ChatItemBody::Question {
                request_id: "r1".into(),
                questions: vec![ChatQuestion {
                    question: "Which colour?".into(),
                    header: Some("Colour".into()),
                    options: vec![QuestionOption {
                        label: "red".into(),
                        description: None,
                    }],
                    multi_select: false,
                }],
                answers: [("Which colour?".to_string(), vec!["red".to_string()])].into(),
                status: QuestionStatus::Answered,
            },
        };
        assert_eq!(
            serde_json::to_value(&question).unwrap(),
            serde_json::json!({ "id": "i4", "at_ms": 9, "type": "question", "request_id": "r1",
                "questions": [{ "question": "Which colour?", "header": "Colour",
                    "options": [{ "label": "red", "description": null }],
                    "multi_select": false }],
                "answers": { "Which colour?": ["red"] }, "status": "answered" })
        );
        for (status, word) in [
            (QuestionStatus::Pending, "pending"),
            (QuestionStatus::Cancelled, "cancelled"),
        ] {
            assert_eq!(
                serde_json::to_value(status).unwrap(),
                serde_json::json!(word)
            );
        }

        // An answer is one label or several; dismissing needs no answers.
        let answer: AnswerQuestion = serde_json::from_value(
            serde_json::json!({ "answers": { "Which colour?": "red", "Which toppings?": ["ham", "cheese"] } }),
        )
        .unwrap();
        assert_eq!(
            answer.answers["Which colour?"],
            QuestionAnswer::One("red".into())
        );
        assert_eq!(
            answer.answers["Which toppings?"],
            QuestionAnswer::Many(vec!["ham".into(), "cheese".into()])
        );
        assert!(!answer.dismiss);
        let dismiss: AnswerQuestion =
            serde_json::from_value(serde_json::json!({ "dismiss": true })).unwrap();
        assert!(dismiss.dismiss && dismiss.answers.is_empty());

        assert_eq!(
            serde_json::to_value(ChatActivity {
                kind: ActivityKind::Thinking,
                tokens: Some(269),
            })
            .unwrap(),
            serde_json::json!({ "kind": "thinking", "tokens": 269 })
        );
        assert_eq!(
            serde_json::to_value(ChatActivity {
                kind: ActivityKind::Compacting,
                tokens: None,
            })
            .unwrap(),
            serde_json::json!({ "kind": "compacting", "tokens": null })
        );
        assert_eq!(
            serde_json::to_value(RateLimit {
                window: "seven_day".into(),
                utilization: Some(0.39),
                resets_at_ms: Some(1_798_740_000_000),
                status: "allowed".into(),
            })
            .unwrap(),
            serde_json::json!({ "window": "seven_day", "utilization": 0.39,
                    "resets_at_ms": 1_798_740_000_000u64, "status": "allowed" })
        );
    }

    #[test]
    fn items_and_sessions_saved_before_these_fields_still_load() {
        let subagent: ChatItem =
            serde_json::from_value(serde_json::json!({ "id": "i2", "at_ms": 1,
            "type": "subagent", "name": "Explore", "description": null, "status": "done" }))
            .unwrap();
        assert_eq!(
            subagent.body,
            ChatItemBody::Subagent {
                name: "Explore".into(),
                description: None,
                prompt: None,
                status: ToolStatus::Done,
                background: false,
                activity: None,
                tool_uses: None,
                tokens: None,
                duration_ms: None,
                result: None,
                subagent: None,
                started_at_ms: None,
            }
        );
        // And what is not there is not written: an older client sees what
        // it always saw.
        assert_eq!(
            serde_json::to_value(&subagent).unwrap(),
            serde_json::json!({ "id": "i2", "at_ms": 1, "type": "subagent", "name": "Explore",
                    "description": null, "prompt": null, "status": "done" })
        );
        let result: ChatItem = serde_json::from_value(serde_json::json!({ "id": "i3", "at_ms": 1,
            "type": "result", "ok": true, "interrupted": false, "error": null,
            "duration_ms": 12 }))
        .unwrap();
        assert_eq!(
            serde_json::to_value(&result).unwrap(),
            serde_json::json!({ "id": "i3", "at_ms": 1, "type": "result", "ok": true,
                    "interrupted": false, "error": null, "duration_ms": 12 })
        );
        let tool: ChatItem = serde_json::from_value(serde_json::json!({ "id": "i4", "at_ms": 1,
            "type": "tool", "tool": "Bash", "kind": "command", "target": "ls",
            "status": "done", "added": null, "removed": null, "description": null,
            "subagent": null }))
        .unwrap();
        assert!(matches!(
            tool.body,
            ChatItemBody::Tool {
                background: false,
                ..
            }
        ));
    }

    #[test]
    fn a_message_without_pictures_looks_as_it_did_before_there_were_any() {
        let old = serde_json::json!({ "id": "i1", "at_ms": 1, "type": "user", "text": "Hi" });
        let item: ChatItem = serde_json::from_value(old.clone()).unwrap();
        assert!(matches!(&item.body, ChatItemBody::User { images, .. } if images.is_empty()));
        assert_eq!(serde_json::to_value(item).unwrap(), old);

        let old = serde_json::json!({ "text": "Hi" });
        let message: SendChatMessage = serde_json::from_value(old.clone()).unwrap();
        assert_eq!(serde_json::to_value(message).unwrap(), old);

        // What the transcript has can be sent again as it is.
        let image = serde_json::json!({ "path": "/d/a.png", "name": "shot.png",
            "media_type": "image/png", "width": 4, "height": 3 });
        let alone: SendChatMessage =
            serde_json::from_value(serde_json::json!({ "images": [image] })).unwrap();
        assert_eq!(alone.text, "");
        assert_eq!(alone.images[0].name.as_deref(), Some("shot.png"));
    }
}
