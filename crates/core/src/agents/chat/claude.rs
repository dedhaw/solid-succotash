//! Claude Code as a chat: `claude -p` with JSON lines in both directions.
//!
//! The flags and message shapes here were checked against Claude Code 2.1.352
//! by running it (see "Chat sessions" in `docs/features/agents.md`):
//!
//! - `--input-format stream-json` takes one user message per line on stdin and
//!   keeps the process alive between turns.
//! - `--output-format stream-json --verbose --include-partial-messages` prints
//!   one JSON object per line: `system`, `stream_event` (text deltas),
//!   `assistant` (one finished content block), `user` (tool results) and
//!   `result` (end of a turn).
//! - `--permission-prompt-tool stdio` turns a permission prompt into a
//!   `control_request` line with subtype `can_use_tool`, answered by a
//!   `control_response` line on stdin. An interrupt is a `control_request` we
//!   send.
//!
//! - Every line carries the conversation's `session_id`; it is read from the
//!   `system`/`init` line (printed when the first message arrives, not at
//!   start) and from `result`. `--resume <session_id>` beside the flags above
//!   carries that conversation on in a new process, under the same id, also
//!   when the earlier process was killed in the middle of a turn (checked by
//!   doing both). It has to run in the same directory: Claude Code keeps its
//!   conversations per directory.
//!
//! - What the harness says to the person comes as `system` lines:
//!   `informational` (`content`, `level`) for a hook's `systemMessage`
//!   ("Stop says: ...") and for a prompt a hook blocked, and `hook_response`
//!   for a `SessionStart` hook, whose `output` is what the hook printed: a
//!   JSON object first, then perhaps context for the agent. Only the
//!   object's `systemMessage` is for the person. `compact_boundary` marks a
//!   compacted conversation. (All three seen from Claude Code 2.1.352.)
//! - A `control_request` we send with subtype `initialize` is answered at
//!   once (before any message) with, among much else, `commands`: every slash
//!   command this process takes, each with `name`, `description`,
//!   `argumentHint` and sometimes `aliases`. A `system`/`commands_changed`
//!   line carries the whole list again when it changes (`/reload-skills`). A
//!   user message that starts with `/name` runs that command: no flag needed.
//!
//! - A `control_request` with subtype `set_model` and a `model` changes the
//!   model of the running process; without `model` it goes back to the
//!   default. The answer is a `control_response`: `success` with the model's
//!   full name in `response.model`, or `error` for a model it does not know
//!   (checked by sending both, without a turn). In the middle of a turn it
//!   is answered at once too, and the turn's next request to a model goes to
//!   the new one (checked with a turn that waited for a command).
//!
//! - A `control_request` with subtype `apply_flag_settings` and `settings:
//!   { "effortLevel": "low" }` changes the effort of the running process from
//!   its next request to the model on; `null` goes back to the default, also
//!   from a level given with `--effort`. Nothing is written to a settings
//!   file. The answer is `success` also for a level that does not exist,
//!   which is then ignored: a level has to be checked before it is sent. A
//!   `get_settings` request is answered with, among much else,
//!   `applied.effort`: the level in use, null for a model without levels.
//!   `--effort` with a level the model lacks takes the nearest it has.
//!   (Checked with a stand-in API that noted each request's
//!   `output_config.effort`. `--resume` does not bring the level back.)
//!   Its `permissions.ask` adds rules to ask, which win over every rule that
//!   allows and over what a mode allows by itself, for as long as the process
//!   runs. They come on top of a `--settings` flag and stay when the effort
//!   changes. `Bash(dangerouslyDisableSandbox:true)` was checked so in all
//!   four modes, after `--resume`, a fork and a change of mode. Of two
//!   `--settings` flags the CLI uses only the last, so we do not pass one.
//!
//! - `init` names the MCP servers (`mcp_servers`: `name`, `status`). A
//!   `control_request` with subtype `mcp_status` is answered with
//!   `mcpServers`, each with `status` (`connected`, `pending` while it
//!   connects, `failed`, `needs-auth`, `disabled`), `error`, `scope`, `tools`
//!   and its whole `config`, credentials included: see [`super::mcp`].
//!   `mcp_reconnect` with `serverName` answers once the server is connected,
//!   or with an `error` when it is not (after 30 seconds at the latest).
//!   `mcp_toggle` is not used: it saves the choice in `~/.claude.json` for
//!   every later chat in the directory. (All seen with servers made for it.)
//!
//! - A tool's result is a `user` line with a `tool_result` block and, for
//!   the agent's own calls, a `tool_use_result` beside it: `stdout` and
//!   `stderr` for `Bash`, `structuredPatch` for `Edit`, `type: "create"` and
//!   `content` for a new file. A sub-agent's own calls come with the block
//!   only.
//! - A `can_use_tool` request also has a `description` and
//!   `permission_suggestions`: `addRules`, `addDirectories` and `setMode`
//!   entries, each with a `destination`. One sent back in the answer's
//!   `updatedPermissions` is applied; with `destination: "session"` it holds
//!   for the conversation and nothing is written to a settings file (checked
//!   for `addRules` and `setMode`).
//! - A question to the person is a `can_use_tool` request for
//!   `AskUserQuestion` with `input.questions`. It is answered by allowing it
//!   with `updatedInput`: the input plus `answers`, from each question's text
//!   to a label, or to a list of labels where several may be chosen (checked
//!   for both, also with words that are no label), or by denying it when it
//!   was dismissed (checked). See [`ASK_USER_QUESTION_ENABLED`].
//! - What runs beside the agent is a task, told in `system` lines by the
//!   `tool_use_id` of the call that started it: `task_started`,
//!   `task_progress` (a sub-agent's `description` and `usage`) and
//!   `task_notification` (`status`, `summary`). A sub-agent that hands its
//!   report back with its `SubagentHandback` tool has it in
//!   `handback_report.text` (in the call's result: `handbackReport.text`),
//!   and a note about that in `summary`; one that was stopped has its
//!   description there. A command left in the background has
//!   `task_type: "local_bash"` and answers its call at once with
//!   `tool_use_result.backgroundTaskId`.
//! - A `Workflow` call starts a task that runs agents of its own: see
//!   [`super::workflow`].
//! - While a `thinking` block is streamed, `system`/`thinking_tokens` lines
//!   count its tokens (`estimated_tokens`); the thinking itself comes empty.
//!   The count is a guess: 232 and 543 for thinking that was 96 and 493.
//! - What an answer took is known when it is complete: its `message_delta`
//!   event has `usage.output_tokens`, thinking included. The ones of a turn
//!   add up to the `usage.output_tokens` of its `result` line (171 + 579 =
//!   750, seen with 2.1.352). `message_start` and the `assistant` lines have
//!   a `usage.output_tokens` too, which is a placeholder (2 or 3).
//!   `system`/`status` with `status: "compacting"` lasts until the next
//!   status line, and `compact_boundary` has `compact_metadata` (`trigger`,
//!   `pre_tokens`, `post_tokens`).
//! - A `result` line has `total_cost_usd`, `num_turns`, `usage.output_tokens`
//!   and `model_usage_since_last_result` (by model, with `costUSD`). A
//!   `control_request` we send with subtype `get_context_usage` is answered
//!   with `totalTokens`, `maxTokens` and `percentage`. A `rate_limit_event`
//!   line has `rate_limit_info.unifiedWindows`, by window, with
//!   `utilization`, `resetsAt` (seconds) and `status`.
//!
//! - `--resume <session_id> --fork-session` starts on a copy of that
//!   conversation under a new `session_id` and leaves the file of the first
//!   as it is. The hidden `--resume-session-at <uuid>` ends the copy with the
//!   message of that `uuid`, that message included; every `assistant` and
//!   `user` line has one. Checked for the uuid of an answer, a tool call
//!   whose result is left out, a tool result, an interrupted turn, a slash
//!   command's answer, and for messages from before a `/compact` or, by the
//!   earlier `session_id`, a `/clear`. A copy keeps the uuids, so it can be
//!   copied at them again. An unknown uuid ends the CLI with "No message found
//!   with message.uuid of: ...". The conversation is read as the CLI starts,
//!   not with the first message. A copy's `total_cost_usd` begins with the
//!   source's when the source's process has ended, and without it when it is
//!   still running; the turn's own cost is right in both.
//!
//! Only the fields named here are read. A line is never logged or stored
//! whole: some carry account details.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use workspace_protocol::agents::{
    ActivityKind, ChatActivity, ChatCommand, ChatMode, ChatQuestion, ContextUsage, DiffHunk,
    NoticeLevel, PermissionDecision, PermissionDetail, PermissionNote, PermissionSuggestion,
    QuestionOption, RateLimit, ToolKind, ToolStatus,
};

use super::super::models::is_effort_level;
use super::workflow::{self, WorkflowProgress};
use super::{mcp, ChatAdapter, ChatCodec, ImageData, SubagentProgress, ToolCall, Update};

/// Longest tool target kept, in characters. A command can be a whole script.
pub(super) const MAX_TARGET_CHARS: usize = 2000;
/// How much of a sub-agent's task, and of one thing it says, is kept.
const MAX_SUBAGENT_TEXT_CHARS: usize = 20_000;
const MAX_ERROR_CHARS: usize = 2000;
/// Longest notice kept, in characters.
const MAX_NOTICE_CHARS: usize = 2000;
/// Slash commands kept from one list, and how much of each.
const MAX_COMMANDS: usize = 1000;
const MAX_COMMAND_NAME_CHARS: usize = 120;
const MAX_COMMAND_DESCRIPTION_CHARS: usize = 400;
const MAX_COMMAND_HINT_CHARS: usize = 200;
/// Longest one-line summary of a tool call's input, in characters.
pub(super) const MAX_SUMMARY_CHARS: usize = 200;
/// Most of a tool call's output kept, in bytes: the start and the end.
const MAX_OUTPUT_BYTES: usize = 8 * 1024;
/// How much of one diff is kept.
const MAX_DIFF_HUNKS: usize = 20;
const MAX_DIFF_LINES: usize = 200;
const MAX_DIFF_BYTES: usize = 16 * 1024;
const MAX_DIFF_LINE_CHARS: usize = 400;
/// Unchanged lines shown around a change that is worked out from the text an
/// edit replaces.
const DIFF_CONTEXT_LINES: usize = 3;
/// How much of what a permission request asks for is kept, in bytes.
pub(super) const MAX_WRITE_BYTES: usize = 8 * 1024;
const MAX_PLAN_BYTES: usize = 24 * 1024;
pub(super) const MAX_COMMAND_BYTES: usize = 16 * 1024;
pub(super) const MAX_JSON_BYTES: usize = 4 * 1024;
/// The same for the notes on a request.
const MAX_NOTES_BYTES: usize = 2 * 1024;
/// How much of it is sent when a person asks for the whole of it. More than
/// this is not something one reads: it can only be denied.
pub(super) const MAX_WHOLE_BYTES: usize = 1024 * 1024;
pub(super) const MAX_PERMISSION_DESCRIPTION_CHARS: usize = 500;
/// Ways to "always allow" kept from one request, and how big one may be.
const MAX_SUGGESTIONS: usize = 8;
const MAX_SUGGESTION_BYTES: usize = 4 * 1024;
/// A longer label is more than one reads on a button: it is not offered.
const MAX_SUGGESTION_LABEL_CHARS: usize = 1000;
const MAX_SUGGESTION_LABEL_LINES: usize = 10;
/// Tool calls remembered until their result arrives.
const MAX_OPEN_TOOLS: usize = 2000;
/// Longest name kept for what started a turn.
const MAX_ORIGIN_CHARS: usize = 64;
/// The CLI's word, in `system/init`, for saying what becomes of each message
/// it is sent (`command_lifecycle` lines).
const MESSAGE_LIFECYCLE: &str = "msg_lifecycle_v1";
/// How much of a question to the person is kept.
pub(super) const MAX_QUESTIONS: usize = 8;
pub(super) const MAX_QUESTION_OPTIONS: usize = 20;
pub(super) const MAX_QUESTION_CHARS: usize = 1000;
pub(super) const MAX_QUESTION_HEADER_CHARS: usize = 100;
pub(super) const MAX_OPTION_LABEL_CHARS: usize = 200;
pub(super) const MAX_OPTION_DESCRIPTION_CHARS: usize = 1000;
/// Tools that have the CLI wake the agent at a later time. The timer is in
/// the CLI's memory only and nothing says when the last one is done, so an
/// agent that used one is not shut down for being idle.
const TIMER_TOOLS: [&str; 2] = ["CronCreate", "ScheduleWakeup"];
/// The tool a sub-agent hands its report back with.
pub(super) const HANDBACK_TOOL: &str = "SubagentHandback";
/// Commands left running in the background that are remembered until they end.
const MAX_BACKGROUND_SHELLS: usize = 200;
/// Usage windows kept from one rate-limit line, and how long a name may be.
const MAX_LIMITS: usize = 8;
const MAX_LIMIT_NAME_CHARS: usize = 40;
/// Longest name kept of a mode or a request the app does not know.
const MAX_FOREIGN_NAME_CHARS: usize = 60;

/// Whether the agent may ask the person a question with choices to pick from
/// (Claude Code's `AskUserQuestion` tool).
///
/// The daemon carries such a question and its answer: a `question` item,
/// `ChatSession::questions`, `POST /chats/{id}/questions/{request_id}`. The
/// chat view draws it as a card that answers or skips it (`Question.tsx`). A
/// question nobody can answer would hang the turn: an interface without such
/// a card needs this `false`, which switches the tool off
/// (`--disallowed-tools AskUserQuestion`), and the agent asks in plain text.
pub const ASK_USER_QUESTION_ENABLED: bool = true;

/// Id of the request [`ChatCodec::hello`] sends.
const HELLO_REQUEST: &str = "hello-1";
const RULE_REQUEST: &str = "ask-outside-sandbox";

pub struct ClaudeAdapter;

/// The CLI's name for a mode.
fn mode_name(mode: ChatMode) -> &'static str {
    match mode {
        ChatMode::Auto => "auto",
        ChatMode::Ask => "default",
        ChatMode::AcceptEdits => "acceptEdits",
        ChatMode::Plan => "plan",
    }
}

/// The mode the CLI names. `None` for one this app does not offer.
fn mode_named(name: &str) -> Option<ChatMode> {
    match name {
        "auto" => Some(ChatMode::Auto),
        "default" | "manual" => Some(ChatMode::Ask),
        "acceptEdits" => Some(ChatMode::AcceptEdits),
        "plan" => Some(ChatMode::Plan),
        _ => None,
    }
}

impl ChatAdapter for ClaudeAdapter {
    fn args(&self) -> Vec<String> {
        chat_args(ASK_USER_QUESTION_ENABLED)
    }

    fn resume_args(&self, session_id: &str) -> Option<Vec<String>> {
        Some(vec!["--resume".to_string(), session_id.to_string()])
    }

    fn fork_args(&self, session_id: &str, at: Option<&str>) -> Option<Vec<String>> {
        let mut args = self.resume_args(session_id)?;
        args.push("--fork-session".to_string());
        if let Some(at) = at {
            args.extend(["--resume-session-at".to_string(), at.to_string()]);
        }
        Some(args)
    }

    fn default_mode(&self) -> Option<ChatMode> {
        Some(ChatMode::Auto)
    }

    fn mode_args(&self, mode: ChatMode) -> Vec<String> {
        vec!["--permission-mode".to_string(), mode_name(mode).to_string()]
    }

    fn takes_images(&self) -> bool {
        true
    }

    fn effort_levels(&self) -> &'static [&'static str] {
        &["low", "medium", "high", "xhigh", "max"]
    }

    fn effort_args(&self, effort: &str) -> Vec<String> {
        vec!["--effort".to_string(), effort.to_string()]
    }

    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        Box::new(ClaudeCodec::new(worktree))
    }

    /// `--resume <id>` finds the conversation from any worktree of the
    /// repository (Claude Code 2.1.352, tried by hand), unlike `--continue`,
    /// which looks in the directory it is started in only.
    fn resumes_anywhere(&self) -> bool {
        true
    }
}

/// The arguments that start the CLI as a chat. `questions`: the agent may ask
/// the person a question with choices (see [`ASK_USER_QUESTION_ENABLED`]).
fn chat_args(questions: bool) -> Vec<String> {
    let mut args = vec![
        "-p",
        "--input-format",
        "stream-json",
        "--output-format",
        "stream-json",
        "--verbose",
        "--include-partial-messages",
        "--permission-prompt-tool",
        "stdio",
    ];
    if !questions {
        // Without the tool the agent asks in plain text instead.
        args.extend(["--disallowed-tools", "AskUserQuestion"]);
    }
    args.iter().map(|arg| arg.to_string()).collect()
}

pub struct ClaudeCodec {
    /// The rule to ask was sent and the CLI has not answered yet.
    rule_open: bool,
    /// The worktree as given and as the file system names it, to shorten paths.
    roots: Vec<PathBuf>,
    next_key: u64,
    /// The text block being streamed.
    open_text: Option<String>,
    /// The text block whose stream just ended, until its full text arrives.
    closed_text: Option<String>,
    /// Tool-use ids that are sub-agents.
    subagents: HashSet<String>,
    /// What the last `rate_limit_event` said of the request it came with: a
    /// limit refused it, and when that one resets. `None`: none did.
    refused_by_limit: Option<Option<u64>>,
    /// The agent's last words in this turn are the CLI's, that a limit was
    /// reached.
    limit_hit: bool,
    /// A limit ended the last turn, and when it resets was not said yet.
    owes_reset: bool,
    /// Tool-use ids of `Workflow` calls that have not ended.
    workflows: HashSet<String>,
    /// Input of each unanswered permission request: allowing one echoes it.
    permission_inputs: HashMap<String, Value>,
    /// The ways to "always allow" each unanswered request, by the id we gave
    /// them, as they are sent back: scoped to this conversation.
    permission_suggestions: HashMap<String, Vec<(String, Value)>>,
    /// What is remembered of each tool call until its result arrives.
    open_tools: HashMap<String, OpenTool>,
    interrupts: u64,
    /// The CLI said that it reports what becomes of a message (see
    /// [`ChatCodec::hold`]).
    holds: bool,
    /// The messages the CLI holds for its next step: the `uuid` each was
    /// sent with, and the id it is held as (see [`ChatCodec::hold`]). The
    /// `uuid` is new each time, so what the CLI says late about a message
    /// that was taken back is not read as said of the same one held again.
    held: HashMap<String, String>,
    /// Requests to take a held message back that have no answer yet: the
    /// request's id, and the message's `uuid`.
    withdrawals: HashMap<String, String>,
    withdraw_requests: u64,
    /// The CLI works on a turn: a message it takes now is read in that turn.
    in_turn: bool,
    /// The conversation's id as last reported.
    session: Option<String>,
    mode_requests: u64,
    /// The mode the CLI last said it is in.
    mode: Option<ChatMode>,
    /// What hooks said to the person through `hook_response` lines.
    hook_messages: Vec<String>,
    model_requests: u64,
    /// The model of each change of model not yet answered, by request id.
    model_changes: HashMap<String, Option<String>>,
    /// The questions of each unanswered question request, as the CLI worded
    /// them and in the order they were reported: an answer is keyed by them.
    question_texts: HashMap<String, Vec<(String, bool)>>,
    /// Tool-use ids of commands left running in the background.
    background_shells: HashSet<String>,
    /// Sub-agents whose final report came with their notification.
    reported: HashSet<String>,
    /// A thinking block of the agent's own answer is being streamed.
    thinking: bool,
    /// The CLI said it is compacting, and has not said anything else since.
    compacting: bool,
    /// What the agent wrote in this turn, for [`Update::TurnTokens`].
    written: Written,
    /// The mode the CLI last named, when it is one the app does not offer.
    other_mode: Option<String>,
    context_requests: u64,
    effort_requests: u64,
    /// Which level is in use has been asked for.
    effort_asked: bool,
    mcp_requests: u64,
    /// The last `init` line named MCP servers.
    has_mcp: bool,
    /// The level of each change of effort not yet answered, by request id.
    effort_changes: HashMap<String, Option<String>>,
    /// The session's total cost as of the last `result` line.
    last_total_cost: Option<f64>,
    /// Tasks the CLI says it has in the background, of any kind.
    background_tasks: usize,
    /// The agent used a tool that starts it again later, by itself.
    has_timers: bool,
}

impl ClaudeCodec {
    /// Reads the lines of one agent alone: those whose `parent_tool_use_id`
    /// is `key`, which the caller sees to.
    pub(super) fn of_agent(worktree: &Path, key: &str) -> Self {
        let mut codec = Self::new(worktree);
        codec.subagents.insert(key.to_string());
        codec
    }

    pub fn new(worktree: &Path) -> Self {
        let mut roots = vec![worktree.to_path_buf()];
        if let Ok(real) = worktree.canonicalize() {
            if real != worktree {
                roots.push(real);
            }
        }
        Self {
            rule_open: false,
            roots,
            next_key: 0,
            open_text: None,
            closed_text: None,
            subagents: HashSet::new(),
            refused_by_limit: None,
            limit_hit: false,
            owes_reset: false,
            workflows: HashSet::new(),
            permission_inputs: HashMap::new(),
            permission_suggestions: HashMap::new(),
            open_tools: HashMap::new(),
            interrupts: 0,
            holds: false,
            held: HashMap::new(),
            withdrawals: HashMap::new(),
            withdraw_requests: 0,
            in_turn: false,
            session: None,
            mode_requests: 0,
            mode: None,
            hook_messages: Vec::new(),
            model_requests: 0,
            model_changes: HashMap::new(),
            question_texts: HashMap::new(),
            background_shells: HashSet::new(),
            reported: HashSet::new(),
            thinking: false,
            compacting: false,
            written: Written::default(),
            other_mode: None,
            context_requests: 0,
            effort_requests: 0,
            effort_asked: false,
            mcp_requests: 0,
            has_mcp: false,
            effort_changes: HashMap::new(),
            last_total_cost: None,
            background_tasks: 0,
            has_timers: false,
        }
    }

    /// Reports the conversation's id when a line names a new one.
    fn note_session(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let Some(id) = message["session_id"].as_str().filter(|id| !id.is_empty()) else {
            return;
        };
        if self.session.as_deref() != Some(id) {
            self.session = Some(id.to_string());
            updates.push(Update::ProviderSession(id.to_string()));
        }
    }

    /// Reports the mode a `system` line says the CLI is in.
    fn note_mode(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let Some(name) = message["permissionMode"].as_str() else {
            return;
        };
        if let Some(mode) = mode_named(name) {
            self.mode = Some(mode);
            self.other_mode = None;
            updates.push(Update::Mode(mode));
            return;
        }
        // A mode the app does not offer (`bypassPermissions`, `dontAsk`):
        // said once, so that the session does not go on naming the old one.
        let name = plain_name(name);
        if !name.is_empty() && self.other_mode.as_deref() != Some(name.as_str()) {
            self.other_mode = Some(name.clone());
            updates.push(Update::OtherMode(name));
        }
    }

    /// The command of call `id` was left running in the background. Said
    /// once for each, and not for more than can be remembered: such a call
    /// then ends with its result, like any other.
    fn shell_in_background(&mut self, id: &str, updates: &mut Vec<Update>) {
        if self.background_shells.len() < MAX_BACKGROUND_SHELLS
            && self.background_shells.insert(id.to_string())
        {
            updates.push(Update::ToolBackground {
                key: id.to_string(),
            });
        }
    }

    /// Says how much the agent has written in this turn, if that changed.
    fn tell_written(&mut self, updates: &mut Vec<Update>) {
        let total = self.written.total();
        if total != self.written.told {
            self.written.told = total;
            updates.push(Update::TurnTokens(total));
        }
    }

    /// What the agent is doing right now, from what was last said.
    fn activity(&self, tokens: Option<u32>) -> Option<ChatActivity> {
        let kind = if self.compacting {
            ActivityKind::Compacting
        } else if self.thinking {
            ActivityKind::Thinking
        } else {
            return None;
        };
        Some(ChatActivity {
            kind,
            tokens: tokens.filter(|_| kind == ActivityKind::Thinking),
        })
    }

    /// An answer to one of our requests. To the first one: the slash
    /// commands. To a change of mode the CLI refused: the mode is still the
    /// one it last named. To a change of model: whether it took it, and the
    /// full name of the model it is using now.
    fn on_control_response(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let response = &message["response"];
        if response["request_id"] == HELLO_REQUEST {
            // Only `commands` is read: the rest names the account.
            if let Some(commands) = commands(&response["response"]["commands"]) {
                updates.push(Update::Commands(commands));
            }
            return;
        }
        let Some(request_id) = response["request_id"].as_str() else {
            return;
        };
        let refused = response["subtype"] == "error";
        if request_id == RULE_REQUEST {
            self.rule_open = false;
            if refused {
                updates.push(no_rule());
            }
            return;
        }
        if let Some(uuid) = self.withdrawals.remove(request_id) {
            // `cancelled: false`: the CLI had taken it already, or never
            // had it.
            let done = !refused && response["response"]["cancelled"] == true;
            let id = match done {
                true => self.held.remove(&uuid),
                false => self.held.get(&uuid).cloned(),
            };
            // None: its `command_lifecycle` line said so first.
            if let Some(id) = id {
                updates.push(Update::Withdrawn { id, done });
            }
            return;
        }
        if request_id.starts_with("context-") {
            // Only the three numbers are read.
            let usage = &response["response"];
            if let (false, Some(used), Some(max)) = (
                refused,
                usage["totalTokens"].as_u64(),
                usage["maxTokens"].as_u64(),
            ) {
                let percent = match usage["percentage"].as_f64() {
                    Some(percent) if percent.is_finite() => percent.clamp(0.0, 100.0).round(),
                    _ if max > 0 => (used as f64 * 100.0 / max as f64).min(100.0).round(),
                    _ => 0.0,
                };
                updates.push(Update::Context(ContextUsage {
                    used_tokens: used,
                    max_tokens: max,
                    percent: percent as u32,
                }));
            }
            // Asked for after each turn; the level of a chat nobody has
            // changed is asked for once, after its first.
            if !self.effort_asked {
                updates.push(self.ask_effort());
            }
            return;
        }
        if request_id.starts_with("mcp-status-") {
            if let Some(servers) = mcp::servers(&response["response"]) {
                self.has_mcp = !servers.is_empty();
                updates.push(Update::Mcp(servers));
            }
            return;
        }
        if request_id.starts_with("mcp-reconnect-") {
            // Whether it worked is in the list.
            updates.push(Update::Send(self.mcp_status()));
            return;
        }
        if request_id.starts_with("effort-in-use-") {
            // Only this one word is read: the rest is the user's settings.
            if !refused {
                updates.push(Update::EffortInUse(
                    response["response"]["applied"]["effort"]
                        .as_str()
                        .filter(|level| is_effort_level(level))
                        .map(str::to_string),
                ));
            }
            return;
        }
        if let Some(effort) = self.effort_changes.remove(request_id) {
            updates.push(Update::EffortChange {
                effort,
                accepted: !refused,
            });
            updates.push(self.ask_effort());
            return;
        }
        if request_id.starts_with("mode-") && refused {
            match (&self.other_mode, self.mode) {
                (Some(other), _) => updates.push(Update::OtherMode(other.clone())),
                (None, Some(mode)) => updates.push(Update::Mode(mode)),
                (None, None) => {}
            }
        }
        if let Some(model) = self.model_changes.remove(request_id) {
            updates.push(Update::ModelChange {
                model,
                accepted: !refused,
            });
            if !refused {
                // Another model can have another default.
                updates.push(self.ask_effort());
            }
            if let (false, Some(now)) = (refused, response["response"]["model"].as_str()) {
                updates.push(Update::Model(now.to_string()));
            }
        }
    }

    /// The request for the state of the MCP servers.
    fn mcp_status(&mut self) -> String {
        self.mcp_requests += 1;
        json!({
            "type": "control_request",
            "request_id": format!("mcp-status-{}", self.mcp_requests),
            "request": { "subtype": "mcp_status" },
        })
        .to_string()
    }

    /// Asks which effort level is in use now.
    fn ask_effort(&mut self) -> Update {
        self.effort_requests += 1;
        self.effort_asked = true;
        Update::Send(
            json!({
                "type": "control_request",
                "request_id": format!("effort-in-use-{}", self.effort_requests),
                "request": { "subtype": "get_settings" },
            })
            .to_string(),
        )
    }

    fn workflow_news(&self, message: &Value) -> WorkflowProgress {
        let mut news = workflow::read(message);
        for agent in &mut news.agents {
            agent.activity = agent.activity.take().map(|text| self.relative(&text));
        }
        news
    }

    fn new_text_key(&mut self) -> String {
        self.next_key += 1;
        format!("text-{}", self.next_key)
    }

    fn relative(&self, path: &str) -> String {
        for root in &self.roots {
            if let Ok(inside) = Path::new(path).strip_prefix(root) {
                if !inside.as_os_str().is_empty() {
                    return inside.to_string_lossy().into_owned();
                }
            }
        }
        path.to_string()
    }

    fn tool_call(&self, name: &str, input: &Value) -> ToolCall {
        let text = |key: &str| input.get(key).and_then(Value::as_str).map(bounded_target);
        let path = |key: &str| {
            input
                .get(key)
                .and_then(Value::as_str)
                .map(|path| bounded_target(&self.relative(path)))
        };
        let (kind, target) = match name {
            "Read" => (ToolKind::Read, path("file_path")),
            "Edit" | "MultiEdit" => (ToolKind::Edit, path("file_path")),
            "NotebookEdit" => (ToolKind::Edit, path("notebook_path")),
            "Write" => (ToolKind::Write, path("file_path")),
            "Bash" => (ToolKind::Command, text("command")),
            "Grep" | "Glob" => (ToolKind::Search, text("pattern")),
            "WebSearch" => (ToolKind::Search, text("query")),
            "WebFetch" => (ToolKind::Fetch, text("url")),
            "EnterWorktree" => (ToolKind::Other, text("name")),
            _ => (ToolKind::Other, None),
        };
        // Only a command says what it is for; a file call's path already does.
        let description = match kind {
            ToolKind::Command => text("description").filter(|text| !text.trim().is_empty()),
            _ => None,
        };
        ToolCall {
            tool: name.to_string(),
            kind,
            target,
            description,
            summary: self.summary(name, kind, input),
        }
    }

    /// One line more about a call than its target says. See
    /// `ChatItemBody::Tool::summary`.
    fn summary(&self, name: &str, kind: ToolKind, input: &Value) -> Option<String> {
        let text = |key: &str| input[key].as_str().filter(|text| !text.trim().is_empty());
        let place = |key: &str| text(key).map(|path| format!("in {}", self.relative(path)));
        let said = match (name, kind) {
            ("Read", _) => {
                let (from, count) = (input["offset"].as_u64(), input["limit"].as_u64());
                match (from, count, text("pages")) {
                    (_, _, Some(pages)) => Some(format!("pages {pages}")),
                    (Some(from), Some(count), _) => Some(format!(
                        "lines {from}-{}",
                        from.saturating_add(count.saturating_sub(1))
                    )),
                    (Some(from), None, _) => Some(format!("from line {from}")),
                    (None, Some(count), _) => Some(format!("lines 1-{count}")),
                    (None, None, None) => None,
                }
            }
            ("Grep", _) => {
                let parts: Vec<String> = [
                    place("path"),
                    text("glob").map(str::to_string),
                    text("type").map(|kind| format!("{kind} files")),
                ]
                .into_iter()
                .flatten()
                .collect();
                (!parts.is_empty()).then(|| parts.join(", "))
            }
            ("Glob", _) => place("path"),
            // The plan is in the request to carry it out.
            ("EnterPlanMode" | "ExitPlanMode", _) => None,
            ("Skill", _) => text("skill").map(str::to_string),
            ("ToolSearch", _) => text("query").map(str::to_string),
            ("AskUserQuestion", _) => input["questions"][0]["question"]
                .as_str()
                .map(str::to_string),
            ("TodoWrite", _) => input["todos"]
                .as_array()
                .map(|todos| super::plan::progress(todos, "content")),
            (_, ToolKind::Other) => input_gist(input),
            _ => None,
        };
        said.map(|text| one_line(&text, MAX_SUMMARY_CHARS))
            .filter(|text| !text.is_empty())
    }

    /// What a permission request asks for, in full. `None` when the target
    /// already says all of it. It is cut to fit in the transcript, or with
    /// `whole` only at [`MAX_WHOLE_BYTES`].
    fn permission_detail(
        &self,
        tool: &str,
        input: &Value,
        whole: bool,
    ) -> Option<PermissionDetail> {
        let most = |bytes: usize| if whole { MAX_WHOLE_BYTES } else { bytes };
        let path = |key: &str| {
            let path = input[key].as_str().unwrap_or("");
            bounded_target(&self.relative(path))
        };
        let (notes, cut) = fit_notes(extras(tool, input).notes, most(MAX_NOTES_BYTES));
        let text = |key: &str| input[key].as_str();
        match (tool, text("command"), text("content"), text("plan")) {
            ("Edit" | "MultiEdit", ..) if edits_are_text(tool, input) => {
                if let Some(change) = input_change(tool, input, whole) {
                    return Some(PermissionDetail::Diff {
                        path: path("file_path"),
                        hunks: change.hunks,
                        truncated: change.truncated || cut,
                        notes,
                    });
                }
            }
            ("Write", _, Some(content), _) => {
                let (text, truncated) = head(content, most(MAX_WRITE_BYTES));
                return Some(PermissionDetail::Content {
                    path: path("file_path"),
                    text,
                    truncated: truncated || cut,
                    notes,
                });
            }
            ("ExitPlanMode", _, _, Some(plan)) => {
                let (text, truncated) = head(plan, most(MAX_PLAN_BYTES));
                return Some(PermissionDetail::Plan {
                    text,
                    truncated: truncated || cut,
                    notes,
                });
            }
            ("Bash", Some(command), ..) => {
                if notes.is_empty() && command.chars().count() <= MAX_TARGET_CHARS {
                    return None;
                }
                let (text, truncated) = head(command, most(MAX_COMMAND_BYTES));
                return Some(PermissionDetail::Command {
                    text,
                    truncated: truncated || cut,
                    notes,
                });
            }
            ("Read", ..) if notes.is_empty() && text("file_path").is_some() => return None,
            _ => {}
        }
        // Any other tool, and one of the above whose input is not as we know it.
        if input.as_object().is_some_and(|fields| fields.is_empty()) || input.is_null() {
            return None;
        }
        let pretty = serde_json::to_string_pretty(input).ok()?;
        let (text, truncated) = head(&pretty, most(MAX_JSON_BYTES));
        Some(PermissionDetail::Json {
            text,
            truncated,
            // Every field is in the text already.
            notes: outside_sandbox(input).into_iter().collect(),
        })
    }

    /// The ways the CLI proposes to not be asked again, as we offer them:
    /// each with an id, a label in our words and the entry to send back.
    ///
    /// Only what stays inside this conversation is offered. Where the CLI
    /// would write a rule to a settings file (`localSettings` and the like),
    /// the entry is sent back with `session` as its destination, so a click
    /// in the app never changes the user's files. A change to a mode the app
    /// does not have is not offered at all, and neither is what a button
    /// cannot show whole: allowing this one call is always possible.
    fn suggestions(&self, list: &Value) -> Vec<(PermissionSuggestion, Value)> {
        let mut offered = Vec::new();
        let entries = list.as_array().into_iter().flatten().take(MAX_SUGGESTIONS);
        for (index, entry) in entries.enumerate() {
            let label = match entry["type"].as_str() {
                Some("addRules") if entry["behavior"] == "allow" => rules_label(&entry["rules"]),
                Some("setMode") => match entry["mode"].as_str().and_then(mode_named) {
                    Some(ChatMode::AcceptEdits) => {
                        Some("Always allow edits in this chat".to_string())
                    }
                    Some(ChatMode::Auto) => Some("Switch this chat to auto mode".to_string()),
                    _ => None,
                },
                Some("addDirectories") => {
                    // One that is not a text would be allowed unsaid.
                    let folders: Option<Vec<String>> = entry["directories"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .map(|folder| Some(format!("`{}`", folder.as_str()?)))
                        .collect();
                    folders
                        .filter(|folders| !folders.is_empty())
                        .map(|folders| {
                            format!("Always allow access to {} in this chat", folders.join(", "))
                        })
                }
                _ => None,
            };
            // The button must say all that it allows, or not be there.
            let Some(label) = label.filter(|label| says_it_all(label)) else {
                continue;
            };
            let mut entry = entry.clone();
            entry["destination"] = json!("session");
            if entry.to_string().len() > MAX_SUGGESTION_BYTES {
                continue;
            }
            offered.push((
                PermissionSuggestion {
                    id: format!("s{index}"),
                    label,
                },
                entry,
            ));
        }
        offered
    }

    fn on_stream_event(&mut self, message: &Value, updates: &mut Vec<Update>) {
        // A sub-agent's text comes whole, in its `assistant` lines.
        if !message["parent_tool_use_id"].is_null() {
            return;
        }
        let event = &message["event"];
        // Thinking lasts as long as its block: any other start or stop ends it.
        let thinks =
            event["type"] == "content_block_start" && event["content_block"]["type"] == "thinking";
        let ends = matches!(
            event["type"].as_str(),
            Some("content_block_start" | "content_block_stop" | "message_start" | "message_stop")
        );
        if thinks != self.thinking && (thinks || ends) {
            self.thinking = thinks;
            updates.push(Update::Activity(self.activity(None)));
        }
        self.written.note(event);
        self.tell_written(updates);
        match event["type"].as_str() {
            Some("message_start") => self.closed_text = None,
            Some("content_block_start") => {
                self.closed_text = None;
                if let Some(key) = self.open_text.take() {
                    updates.push(Update::TextEnd { key, text: None });
                }
                if event["content_block"]["type"] == "text" {
                    self.open_text = Some(self.new_text_key());
                }
            }
            Some("content_block_delta") => {
                let (Some(key), Some(text)) = (&self.open_text, event["delta"]["text"].as_str())
                else {
                    return;
                };
                if event["delta"]["type"] == "text_delta" && !text.is_empty() {
                    updates.push(Update::TextDelta {
                        key: key.clone(),
                        text: text.to_string(),
                    });
                }
            }
            Some("content_block_stop") => {
                if let Some(key) = self.open_text.take() {
                    updates.push(Update::TextEnd {
                        key: key.clone(),
                        text: None,
                    });
                    self.closed_text = Some(key);
                }
            }
            _ => {}
        }
    }

    fn on_assistant(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let parent = message["parent_tool_use_id"].as_str().map(str::to_string);
        if parent.is_none() {
            // Also what the CLI calls a server that is busy: then no limit
            // refused the request, and the line about limits does not say so.
            self.limit_hit = message["error"] == "rate_limit";
        }
        let Some(blocks) = message["message"]["content"].as_array() else {
            return;
        };
        for block in blocks {
            match block["type"].as_str() {
                Some("text") => {
                    let Some(text) = block["text"].as_str() else {
                        continue;
                    };
                    if let Some(parent) = &parent {
                        // A sub-agent's words: whole blocks, kept with it.
                        if self.subagents.contains(parent) && !text.trim().is_empty() {
                            updates.push(Update::SubagentText {
                                parent: parent.clone(),
                                text: bounded_text(text),
                            });
                        }
                        continue;
                    }
                    // The full text of the block that was just streamed, or of
                    // one that was not streamed at all.
                    let key = self
                        .open_text
                        .take()
                        .or_else(|| self.closed_text.take())
                        .unwrap_or_else(|| self.new_text_key());
                    updates.push(Update::TextEnd {
                        key,
                        text: Some(text.to_string()),
                    });
                }
                Some("tool_use") => {
                    let (Some(id), Some(name)) = (block["id"].as_str(), block["name"].as_str())
                    else {
                        continue;
                    };
                    let input = &block["input"];
                    self.has_timers |= TIMER_TOOLS.contains(&name);
                    if let Some(names) = makes_worktree(name, input) {
                        updates.push(Update::MakesWorktree {
                            key: id.to_string(),
                            names,
                            // A sub-agent given a worktree of its own, or
                            // one a sub-agent makes for itself.
                            for_subagent: parent.is_some() || name == "Agent" || name == "Task",
                        });
                    }
                    if name == "Agent" || name == "Task" {
                        self.subagents.insert(id.to_string());
                        updates.push(Update::Subagent {
                            key: id.to_string(),
                            name: input["subagent_type"]
                                .as_str()
                                .filter(|kind| !kind.is_empty())
                                .unwrap_or(name)
                                .to_string(),
                            description: input["description"].as_str().map(bounded_target),
                            prompt: input["prompt"]
                                .as_str()
                                .filter(|prompt| !prompt.trim().is_empty())
                                .map(bounded_text),
                            parent: parent.clone(),
                            background: input["run_in_background"] == true,
                        });
                    } else if name == "Workflow" {
                        self.workflows.insert(id.to_string());
                        updates.push(Update::Workflow {
                            key: id.to_string(),
                            // A saved one has a name; that of a script comes
                            // when it starts.
                            name: input["name"]
                                .as_str()
                                .map(bounded_target)
                                .filter(|name| !name.is_empty())
                                .unwrap_or_else(|| name.to_string()),
                        });
                    } else if name == HANDBACK_TOOL && parent.is_some() {
                        // Its report: its last words, not something it did.
                        if let (Some(parent), Some(text)) = (&parent, input["message"].as_str()) {
                            if self.subagents.contains(parent) && !text.trim().is_empty() {
                                updates.push(Update::SubagentText {
                                    parent: parent.clone(),
                                    text: bounded_text(text.trim()),
                                });
                            }
                        }
                    } else if name == "AskUserQuestion"
                        && !questions(&input["questions"]).0.is_empty()
                    {
                        // Shown as the question itself, once the CLI asks
                        // us to put it to the person: no row of its own.
                    } else {
                        let call = self.tool_call(name, input);
                        if self.open_tools.len() < MAX_OPEN_TOOLS {
                            let open = OpenTool {
                                name: name.to_string(),
                                kind: call.kind,
                                change: input_change(name, input, false),
                            };
                            self.open_tools.insert(id.to_string(), open);
                        }
                        updates.push(Update::Tool {
                            key: id.to_string(),
                            call,
                            parent: parent.clone(),
                        });
                    }
                }
                _ => {}
            }
        }
    }

    /// A `user` line from the CLI carries tool results.
    fn on_user(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let Some(blocks) = message["message"]["content"].as_array() else {
            return;
        };
        let result = &message["tool_use_result"];
        for block in blocks {
            if block["type"] != "tool_result" {
                continue;
            }
            let Some(id) = block["tool_use_id"].as_str() else {
                continue;
            };
            let failed = block["is_error"].as_bool().unwrap_or(false);
            let did_not_run = message["tool_result_meta"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|meta| {
                    // "Refused before it ran": a person or a rule said no, or
                    // the turn was interrupted while it waited for an answer.
                    // A call stopped while running also has a
                    // `non_execution_kind`, with `call_ended` beside it.
                    meta["id"] == id
                        && (meta["permission_decision"]["decision"] == "reject"
                            || (meta["non_execution_kind"].is_string()
                                && meta["call_ended"].is_null()))
                });
            let is_subagent = self.subagents.contains(id);
            if !failed && result["status"] == "async_launched" && self.workflows.contains(id) {
                // It goes on in the background until its `task_notification`.
                updates.extend(workflow::folder(result).map(|dir| Update::WorkflowFolder {
                    key: id.to_string(),
                    dir,
                }));
                continue;
            }
            self.workflows.remove(id);
            if is_subagent && !failed {
                // A sub-agent sent to the background answers at once with a
                // status other than "completed"; its end comes later as a
                // `task_notification`.
                if let Some(status) = result["status"].as_str() {
                    if status != "completed" {
                        updates.push(Update::SubagentProgress {
                            key: id.to_string(),
                            progress: SubagentProgress {
                                background: Some(true),
                                ..SubagentProgress::default()
                            },
                        });
                        continue;
                    }
                }
            }
            if is_subagent {
                // Its final report and what it took, with the end itself.
                // The result block wraps the report in a note to the agent,
                // so it is only read when the report came no other way.
                let handed_back = result["handbackReport"]["text"].as_str();
                let report = match (handed_back, result["content"].as_array()) {
                    (Some(report), _) => Some(report.to_string()),
                    (None, Some(parts)) => Some(text_blocks(parts)),
                    (None, None) if self.reported.contains(id) => None,
                    (None, None) => block_text(&block["content"]),
                };
                updates.push(Update::SubagentProgress {
                    key: id.to_string(),
                    progress: SubagentProgress {
                        result: report
                            .filter(|report| !report.trim().is_empty())
                            .map(|report| bounded_text(report.trim())),
                        tool_uses: count(&result["totalToolUseCount"]),
                        tokens: result["totalTokens"].as_u64(),
                        duration_ms: result["totalDurationMs"].as_u64(),
                        ..SubagentProgress::default()
                    },
                });
            }
            let open = self.open_tools.remove(id);
            if !failed && !is_subagent {
                // A command left running in the background: the agent has
                // its answer, the command goes on. Its end comes later as a
                // `task_notification`.
                if result["backgroundTaskId"].is_string() {
                    self.shell_in_background(id, updates);
                }
                if self.background_shells.contains(id) {
                    continue;
                }
            }
            let mut end = Update::ToolEnd {
                key: id.to_string(),
                status: if failed && did_not_run {
                    ToolStatus::Denied
                } else if failed {
                    ToolStatus::Failed
                } else {
                    ToolStatus::Done
                },
                added: None,
                removed: None,
                output: None,
                diff: None,
                diff_truncated: false,
            };
            if let Update::ToolEnd {
                added,
                removed,
                output,
                diff,
                diff_truncated,
                ..
            } = &mut end
            {
                if !failed {
                    (*added, *removed) = line_counts(result);
                    let shown = patch_hunks(result);
                    // A sub-agent's own calls come without a structured
                    // result: what the call asked for is all there is.
                    let asked = open.as_ref().and_then(|open| open.change.clone());
                    match (shown, asked) {
                        (Some((hunks, truncated)), _) => {
                            (*diff, *diff_truncated) = (Some(hunks), truncated);
                        }
                        (None, Some(change)) if added.is_none() && removed.is_none() => {
                            (*added, *removed) = (Some(change.added), change.removed);
                            (*diff, *diff_truncated) = (Some(change.hunks), change.truncated);
                        }
                        _ => {}
                    }
                }
                if !is_subagent && keeps_output(open.as_ref(), failed) {
                    *output = result_text(block, result);
                }
            }
            updates.push(end);
        }
    }

    fn on_system(&mut self, message: &Value, updates: &mut Vec<Update>) {
        match message["subtype"].as_str() {
            Some("init") => {
                self.note_session(message, updates);
                if let Some(model) = message["model"].as_str() {
                    updates.push(Update::Model(model.to_string()));
                }
                self.note_mode(message, updates);
                let lifecycle = message["capabilities"]
                    .as_array()
                    .is_some_and(|all| all.iter().any(|one| one == MESSAGE_LIFECYCLE));
                if lifecycle && !self.holds {
                    self.holds = true;
                    updates.push(Update::Holds);
                }
                if let Some(servers) = message["mcp_servers"].as_array() {
                    if !servers.is_empty() {
                        updates.push(Update::Send(self.mcp_status()));
                    } else if self.has_mcp {
                        updates.push(Update::Mcp(Vec::new()));
                    }
                    self.has_mcp = !servers.is_empty();
                }
            }
            Some("status") => {
                self.note_mode(message, updates);
                // Said before each request to the model, so at least once in
                // every turn, also one the CLI starts by itself. (`init` is
                // not the sign: a CLI may print it before any turn.)
                if message["status"] == "requesting" {
                    self.in_turn = true;
                    updates.push(Update::TurnStart);
                }
                // "compacting", until the next status line says otherwise.
                // A line that only names the mode has no `status` at all.
                if let Some(status) = message.get("status") {
                    let compacting = status == "compacting";
                    if compacting != self.compacting {
                        self.compacting = compacting;
                        updates.push(Update::Activity(self.activity(None)));
                    }
                }
            }
            Some("thinking_tokens") => {
                // Also said for a sub-agent's thinking, which is not the
                // chat's: only while a block of the agent's own is open.
                if let (true, false, Some(tokens)) = (
                    self.thinking,
                    self.compacting,
                    count(&message["estimated_tokens"]),
                ) {
                    updates.push(Update::Activity(self.activity(Some(tokens))));
                    self.written.thought(tokens);
                    self.tell_written(updates);
                }
            }
            Some("informational") => {
                let level = match message["level"].as_str() {
                    Some("warning" | "error") => NoticeLevel::Warning,
                    _ => NoticeLevel::Info,
                };
                if let Some(text) = message["content"].as_str().and_then(notice_text) {
                    // "SessionStart says: ..." for what a start hook already said.
                    let repeats = self
                        .hook_messages
                        .iter()
                        .any(|said| text.ends_with(said.as_str()));
                    if !repeats {
                        updates.push(Update::Notice {
                            text,
                            level,
                            once: false,
                        });
                    }
                }
            }
            Some("hook_response") => {
                let said = message["output"]
                    .as_str()
                    .and_then(hook_system_message)
                    .and_then(|text| notice_text(&text));
                if let Some(text) = said {
                    if self.hook_messages.len() < MAX_HOOK_MESSAGES {
                        self.hook_messages.push(text.clone());
                    }
                    updates.push(Update::Notice {
                        text,
                        level: NoticeLevel::Info,
                        once: true,
                    });
                }
            }
            Some("compact_boundary") => updates.push(Update::Notice {
                text: compacted_text(&message["compact_metadata"]),
                level: NoticeLevel::Info,
                once: false,
            }),
            Some("commands_changed") => {
                if let Some(commands) = commands(&message["commands"]) {
                    updates.push(Update::Commands(commands));
                }
            }
            Some("background_tasks_changed") => {
                self.background_tasks = message["tasks"].as_array().map_or(0, Vec::len);
            }
            Some("task_started") => {
                let Some(id) = message["tool_use_id"].as_str() else {
                    return;
                };
                let background = message["is_backgrounded"].as_bool();
                if self.subagents.contains(id) {
                    updates.push(Update::SubagentProgress {
                        key: id.to_string(),
                        progress: SubagentProgress {
                            background,
                            started: true,
                            ..SubagentProgress::default()
                        },
                    });
                } else if self.workflows.contains(id) {
                    updates.push(Update::WorkflowProgress {
                        key: id.to_string(),
                        progress: self.workflow_news(message),
                    });
                } else if message["task_type"] == "local_bash" && background == Some(true) {
                    self.shell_in_background(id, updates);
                }
            }
            Some("task_progress") => {
                let Some(id) = message["tool_use_id"].as_str() else {
                    return;
                };
                if self.subagents.contains(id) {
                    updates.push(Update::SubagentProgress {
                        key: id.to_string(),
                        progress: SubagentProgress {
                            activity: message["description"]
                                .as_str()
                                .map(|text| one_line(text, MAX_SUMMARY_CHARS))
                                .filter(|text| !text.is_empty()),
                            ..task_usage(&message["usage"])
                        },
                    });
                } else if self.workflows.contains(id) {
                    updates.push(Update::WorkflowProgress {
                        key: id.to_string(),
                        progress: self.workflow_news(message),
                    });
                }
            }
            Some("task_notification") => {
                let Some(id) = message["tool_use_id"].as_str() else {
                    return;
                };
                let status = match message["status"].as_str() {
                    Some("completed") => ToolStatus::Done,
                    Some("killed" | "stopped" | "cancelled") => ToolStatus::Stopped,
                    _ => ToolStatus::Failed,
                };
                let summary = message["summary"]
                    .as_str()
                    .filter(|summary| !summary.trim().is_empty());
                let mut output = None;
                if self.subagents.contains(id) {
                    // `summary` is a note when the report was handed back,
                    // and only the description of one that was stopped.
                    let report = message["handback_report"]["text"]
                        .as_str()
                        .or(summary)
                        .filter(|_| status != ToolStatus::Stopped);
                    if report.is_some() {
                        self.reported.insert(id.to_string());
                    }
                    // For a sub-agent in the background this is the only
                    // place its report is; for the others it comes again
                    // with the call's result.
                    updates.push(Update::SubagentProgress {
                        key: id.to_string(),
                        progress: SubagentProgress {
                            result: report.map(|report| bounded_text(report.trim())),
                            ..task_usage(&message["usage"])
                        },
                    });
                } else if self.workflows.remove(id) {
                    updates.push(Update::WorkflowProgress {
                        key: id.to_string(),
                        progress: self.workflow_news(message),
                    });
                } else if self.background_shells.remove(id) {
                    // "Background command "…" completed (exit code 0)".
                    output = summary.and_then(bounded_output);
                } else {
                    return;
                }
                updates.push(Update::ToolEnd {
                    key: id.to_string(),
                    status,
                    added: None,
                    removed: None,
                    output,
                    diff: None,
                    diff_truncated: false,
                });
            }
            _ => {}
        }
    }

    fn on_control_request(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let Some(request_id) = message["request_id"].as_str() else {
            updates.push(Update::Malformed);
            return;
        };
        let request = &message["request"];
        let tool = request["tool_name"].as_str();
        match (request["subtype"].as_str(), tool) {
            (Some("can_use_tool"), Some(tool)) => {
                let input = request["input"].clone();
                // A question to the person is answered, not allowed. One
                // that cannot be read as such is a request like any other.
                let asked = (tool == "AskUserQuestion")
                    .then(|| questions(&input["questions"]))
                    .filter(|(asked, _)| !asked.is_empty());
                if let Some((questions, texts)) = asked {
                    self.permission_inputs.insert(request_id.to_string(), input);
                    self.question_texts.insert(request_id.to_string(), texts);
                    updates.push(Update::Question {
                        request_id: request_id.to_string(),
                        questions,
                    });
                    return;
                }
                let call = self.tool_call(tool, &input);
                let detail = self.permission_detail(tool, &input, false);
                // They would go on to allow what they do not name.
                let offered = if extras(tool, &input).beyond_rules {
                    Vec::new()
                } else {
                    self.suggestions(&request["permission_suggestions"])
                };
                let (suggestions, entries): (Vec<_>, Vec<_>) = offered
                    .into_iter()
                    .map(|(offered, entry)| (offered.clone(), (offered.id, entry)))
                    .unzip();
                self.permission_inputs.insert(request_id.to_string(), input);
                self.permission_suggestions
                    .insert(request_id.to_string(), entries);
                updates.push(Update::Permission {
                    request_id: request_id.to_string(),
                    call,
                    description: request["description"]
                        .as_str()
                        .map(|text| cut(text.trim(), MAX_PERMISSION_DESCRIPTION_CHARS))
                        .filter(|text| !text.is_empty()),
                    detail,
                    suggestions,
                });
            }
            // Anything else the CLI asks of its host is refused, so that it
            // does not wait for an answer that will never come. The person
            // is told, once for each kind of request.
            (subtype, _) => {
                updates.push(Update::Send(
                    json!({
                        "type": "control_response",
                        "response": {
                            "subtype": "error",
                            "request_id": request_id,
                            "error": "not supported by this host",
                        },
                    })
                    .to_string(),
                ));
                let what = subtype.map(plain_name).filter(|name| !name.is_empty());
                updates.push(Update::Notice {
                    text: match what {
                        Some(what) => format!(
                            "The agent asked the app for something it cannot do here \
                             (`{what}`). The request was refused."
                        ),
                        None => "The agent asked the app for something it cannot do here. \
                                 The request was refused."
                            .to_string(),
                    },
                    level: NoticeLevel::Warning,
                    once: true,
                });
            }
        }
    }

    /// What became of a message the CLI was sent. Only those it holds for us
    /// are followed: the others start their turn as they are written.
    fn on_lifecycle(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let Some(uuid) = message["command_uuid"].as_str() else {
            return;
        };
        match message["state"].as_str() {
            Some("started") => {
                if let Some(id) = self.held.remove(uuid) {
                    updates.push(Update::Taken {
                        id,
                        into_turn: self.in_turn,
                    });
                }
                self.in_turn = true;
            }
            Some("cancelled") => {
                if let Some(id) = self.held.remove(uuid) {
                    updates.push(Update::Withdrawn { id, done: true });
                }
            }
            // `queued` (also said a second time when an interrupt leaves the
            // message where it is) and `completed` change nothing here.
            _ => {}
        }
    }

    fn on_result(&mut self, message: &Value, updates: &mut Vec<Update>) {
        self.note_session(message, updates);
        self.in_turn = false;
        let ok = match message["is_error"].as_bool() {
            Some(is_error) => !is_error,
            None => message["subtype"] == "success",
        };
        let error = (!ok).then(|| {
            let text = message["result"]
                .as_str()
                .filter(|text| !text.trim().is_empty())
                .or(message["subtype"].as_str())
                .unwrap_or("the turn failed");
            text.chars().take(MAX_ERROR_CHARS).collect()
        });
        // Whatever it was doing, the turn is over.
        if self.thinking || self.compacting {
            (self.thinking, self.compacting) = (false, false);
            updates.push(Update::Activity(None));
        }
        // The next turn counts from nothing.
        self.written.turn_ends();
        let total = message["total_cost_usd"].as_f64();
        // This turn's own cost: the line's figure for it, else what the
        // total grew by since the line before.
        let turn_cost = match message["model_usage_since_last_result"].as_object() {
            Some(models) => Some(
                models
                    .values()
                    .filter_map(|model| model["costUSD"].as_f64())
                    .sum::<f64>(),
            ),
            None => match (total, self.last_total_cost) {
                (Some(total), Some(before)) => Some(total - before),
                _ => None,
            },
        }
        .filter(|cost| cost.is_finite() && *cost >= 0.0);
        if total.is_some() {
            self.last_total_cost = total;
        }
        updates.push(Update::TurnEnd {
            ok,
            error,
            duration_ms: message["duration_ms"].as_u64(),
            cost_usd: total,
            origin: turn_origin(&message["origin"]),
            turn_cost_usd: turn_cost,
            output_tokens: message["usage"]["output_tokens"].as_u64(),
            num_turns: count(&message["num_turns"]),
        });
        let limit_hit = std::mem::take(&mut self.limit_hit) && !ok;
        let reset = self.refused_by_limit.flatten();
        self.owes_reset = limit_hit && reset.is_none();
        if limit_hit {
            updates.push(Update::LimitReached {
                resets_at_ms: reset,
            });
        }
        // How full the context is now. The CLI's own count: the window a
        // `result` line names for a model is not always the one in use.
        self.context_requests += 1;
        updates.push(Update::Send(
            json!({
                "type": "control_request",
                "request_id": format!("context-{}", self.context_requests),
                "request": { "subtype": "get_context_usage" },
            })
            .to_string(),
        ));
        if self.has_mcp {
            updates.push(Update::Send(self.mcp_status()));
        }
    }

    /// The account's usage limits from a `rate_limit_event` line. Only the
    /// windows are read, and of each only how full it is, when it starts
    /// over and its status.
    fn on_rate_limit(&mut self, message: &Value, updates: &mut Vec<Update>) {
        let info = &message["rate_limit_info"];
        let limit = |window: &str, from: &Value| RateLimit {
            window: cut(window, MAX_LIMIT_NAME_CHARS),
            utilization: from["utilization"]
                .as_f64()
                .filter(|used| used.is_finite())
                .map(|used| used.clamp(0.0, 1.0)),
            resets_at_ms: from["resetsAt"]
                .as_u64()
                .map(|seconds| seconds.saturating_mul(1000)),
            status: cut(
                from["status"]
                    .as_str()
                    .or(info["status"].as_str())
                    .unwrap_or("unknown"),
                MAX_LIMIT_NAME_CHARS,
            ),
        };
        let mut limits: Vec<RateLimit> = info["unifiedWindows"]
            .as_object()
            .into_iter()
            .flatten()
            .filter(|(window, _)| !window.is_empty())
            .take(MAX_LIMITS)
            .map(|(window, from)| limit(window, from))
            .collect();
        if limits.is_empty() {
            // An older shape: one window, named beside its numbers.
            if let Some(window) = info["rateLimitType"]
                .as_str()
                .filter(|name| !name.is_empty())
            {
                limits.push(limit(window, info));
            }
        }
        if !limits.is_empty() {
            updates.push(Update::Limits(limits));
        }
        // The line's own status and time are of the limit that decided over
        // the request; the windows are all there are. Where only paying more
        // helps, no time is of use.
        self.refused_by_limit = (info["status"] == "rejected").then(|| {
            info["resetsAt"]
                .as_u64()
                .filter(|_| info["errorCode"] != "credits_required")
                .map(|seconds| seconds.saturating_mul(1000))
        });
        if let (true, Some(Some(resets_at_ms))) = (self.owes_reset, self.refused_by_limit) {
            self.owes_reset = false;
            updates.push(Update::LimitReached {
                resets_at_ms: Some(resets_at_ms),
            });
        }
    }
}

/// What a sub-agent's task says it has used so far.
pub(super) fn task_usage(usage: &Value) -> SubagentProgress {
    SubagentProgress {
        tool_uses: count(&usage["tool_uses"]),
        tokens: usage["total_tokens"].as_u64(),
        duration_ms: usage["duration_ms"].as_u64(),
        ..SubagentProgress::default()
    }
}

/// The tokens the agent has written in the turn that is running: the CLI's
/// own count of each answer that is complete, and a running count of the one
/// that is being written, which has no count of its own until it is.
#[derive(Debug, Default)]
struct Written {
    /// The answers of this turn that are complete, as the CLI counted them.
    complete: u64,
    /// The CLI's count of the answer at hand, once it has said it.
    counted: Option<u64>,
    /// The thinking of the answer at hand: its blocks that have ended, and
    /// the CLI's running count of the one that has not.
    thought: u64,
    thinking: u64,
    /// Characters of text and of tool input written in the answer at hand.
    chars: u64,
    /// Of its count, how much the CLI says was thinking.
    counted_thinking: Option<u64>,
    /// The total last told.
    told: u64,
    /// The text and tool input of the answers this chat has completed: their
    /// characters, and the tokens the CLI counted for them. What is being
    /// written is counted at that rate.
    known_chars: u64,
    known_tokens: u64,
}

/// About how many characters a token is, where only the characters are
/// known and the chat has not shown its own rate: 1,684 characters were 578
/// tokens and 221 were 86 (2.1.352, English prose).
const CHARS_A_TOKEN: u64 = 3;
/// The chat's own rate is used once this many tokens of it are known, and
/// while it is a rate a language or code could have.
const KNOWN_ENOUGH: u64 = 100;
const RATES: std::ops::RangeInclusive<u64> = 2..=6;

impl Written {
    /// Takes an event of the agent's own stream.
    fn note(&mut self, event: &Value) {
        match event["type"].as_str() {
            Some("message_start" | "message_stop") => self.answer_ends(),
            // One thinking block has ended; the next counts from nothing.
            Some("content_block_start" | "content_block_stop") => {
                self.thought += std::mem::take(&mut self.thinking);
            }
            Some("content_block_delta") => {
                let delta = &event["delta"];
                let text = delta["text"].as_str().or(delta["partial_json"].as_str());
                self.chars += text.map_or(0, |text| text.chars().count() as u64);
            }
            Some("message_delta") => {
                let usage = &event["usage"];
                if let Some(tokens) = usage["output_tokens"].as_u64() {
                    self.counted = Some(tokens);
                    self.counted_thinking =
                        usage["output_tokens_details"]["thinking_tokens"].as_u64();
                }
            }
            _ => {}
        }
    }

    /// The CLI's running count of the thinking block that is open.
    fn thought(&mut self, tokens: u32) {
        self.thinking = u64::from(tokens);
    }

    /// The answer at hand is over, or another begins: its count is kept. One
    /// that ended with no count (it was cut off) is not in the turn's.
    fn answer_ends(&mut self) {
        let counted = self.counted.take();
        // What its text took is its count less its thinking, which only the
        // CLI knows: an answer that thought and does not say is not learnt from.
        let thinking = self.counted_thinking.take();
        let thought = self.thought + self.thinking > 0;
        if let (Some(counted), true, true) =
            (counted, self.chars > 0, thinking.is_some() || !thought)
        {
            self.known_chars += self.chars;
            self.known_tokens += counted.saturating_sub(thinking.unwrap_or(0));
        }
        self.complete += counted.unwrap_or(0);
        (self.thought, self.thinking, self.chars) = (0, 0, 0);
    }

    /// About how many tokens the characters written in the answer at hand are.
    fn written(&self) -> u64 {
        let known = self.known_tokens >= KNOWN_ENOUGH
            && RATES.contains(&(self.known_chars / self.known_tokens));
        if known {
            (self.chars * self.known_tokens).div_ceil(self.known_chars)
        } else {
            self.chars.div_ceil(CHARS_A_TOKEN)
        }
    }

    /// The next turn counts from nothing, at the rate this chat has shown.
    fn turn_ends(&mut self) {
        *self = Written {
            known_chars: self.known_chars,
            known_tokens: self.known_tokens,
            ..Written::default()
        };
    }

    fn total(&self) -> u64 {
        let writing = self
            .counted
            .unwrap_or_else(|| self.thought + self.thinking + self.written());
        self.complete + writing
    }
}

/// A count as a `u32`. `None` for what is not a whole number that fits.
pub(super) fn count(value: &Value) -> Option<u32> {
    value.as_u64().and_then(|count| u32::try_from(count).ok())
}

/// The text blocks of a message's content, one after the other.
fn text_blocks(parts: &[Value]) -> String {
    parts
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect::<Vec<_>>()
        .join("\n")
}

/// The text of a result block's content: a string, or text blocks.
fn block_text(content: &Value) -> Option<String> {
    match content {
        Value::String(text) => Some(text.clone()),
        Value::Array(parts) => Some(text_blocks(parts)),
        _ => None,
    }
}

/// A name from the CLI as it may be shown in a sentence: letters, digits,
/// `_` and `-` only, and not long.
pub(super) fn plain_name(name: &str) -> String {
    name.chars()
        .filter(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
        .take(MAX_FOREIGN_NAME_CHARS)
        .collect()
}

/// A number with its thousands apart: `182,000`.
fn grouped(number: u64) -> String {
    let digits = number.to_string();
    let mut out = String::new();
    for (index, digit) in digits.chars().enumerate() {
        if index > 0 && (digits.len() - index).is_multiple_of(3) {
            out.push(',');
        }
        out.push(digit);
    }
    out
}

/// What the notice of a compacted conversation says: why it was compacted
/// (`trigger`: `manual` for `/compact`, else by itself) and how long it was
/// before (`pre_tokens`) and is now (`post_tokens`).
fn compacted_text(metadata: &Value) -> String {
    let mut text = if metadata["trigger"] == "manual" {
        "The conversation was compacted, as asked".to_string()
    } else {
        "The conversation was compacted to make room".to_string()
    };
    match (
        metadata["pre_tokens"].as_u64(),
        metadata["post_tokens"].as_u64(),
    ) {
        (Some(before), Some(after)) => text.push_str(&format!(
            ": from {} tokens to {}",
            grouped(before),
            grouped(after)
        )),
        (Some(before), None) => text.push_str(&format!(": it was {} tokens long", grouped(before))),
        _ => {}
    }
    text.push('.');
    text
}

/// The questions of an `AskUserQuestion` call, cut to fit, and beside them
/// each one's text as the CLI worded it (answers are keyed by that) and
/// whether it takes several answers. A question without text, and one asked
/// twice, is left out.
fn questions(list: &Value) -> (Vec<ChatQuestion>, Vec<(String, bool)>) {
    let (mut asked, mut texts): (Vec<ChatQuestion>, Vec<(String, bool)>) = (vec![], vec![]);
    for entry in list.as_array().into_iter().flatten() {
        if asked.len() >= MAX_QUESTIONS {
            break;
        }
        let Some(text) = entry["question"]
            .as_str()
            .filter(|text| !text.trim().is_empty())
        else {
            continue;
        };
        let question = cut(text.trim(), MAX_QUESTION_CHARS);
        if asked.iter().any(|known| known.question == question) {
            continue;
        }
        let said = |value: &Value, limit: usize| {
            value
                .as_str()
                .map(|text| cut(text.trim(), limit))
                .filter(|text| !text.is_empty())
        };
        let multi_select = entry["multiSelect"] == true;
        asked.push(ChatQuestion {
            question,
            header: said(&entry["header"], MAX_QUESTION_HEADER_CHARS),
            options: entry["options"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|option| {
                    Some(QuestionOption {
                        label: said(&option["label"], MAX_OPTION_LABEL_CHARS)?,
                        description: said(&option["description"], MAX_OPTION_DESCRIPTION_CHARS),
                    })
                })
                .take(MAX_QUESTION_OPTIONS)
                .collect(),
            multi_select,
        });
        texts.push((text.to_string(), multi_select));
    }
    (asked, texts)
}

/// What a `result` line says started its turn. Absent or null: a user
/// message. Else the CLI's word for it, `task-notification` so far.
fn turn_origin(origin: &Value) -> Option<String> {
    if origin.is_null() {
        return None;
    }
    let kind = origin["kind"].as_str().unwrap_or("other");
    Some(kind.chars().take(MAX_ORIGIN_CHARS).collect())
}

impl ChatCodec for ClaudeCodec {
    fn has_work(&self) -> bool {
        self.background_tasks > 0 || !self.background_shells.is_empty() || self.has_timers
    }

    fn decode(&mut self, line: &str) -> Vec<Update> {
        let mut updates = Vec::new();
        let line = line.trim();
        if line.is_empty() {
            return updates;
        }
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return vec![Update::Malformed];
        };
        let Some(kind) = message.get("type").and_then(Value::as_str) else {
            return vec![Update::Malformed];
        };
        match kind {
            "stream_event" => self.on_stream_event(&message, &mut updates),
            "assistant" => {
                // It reads what it is sent in order, so the answer about the
                // rule is due before the first message.
                if std::mem::take(&mut self.rule_open) {
                    updates.push(no_rule());
                }
                self.on_assistant(&message, &mut updates);
            }
            "user" => self.on_user(&message, &mut updates),
            "system" => self.on_system(&message, &mut updates),
            "control_request" => self.on_control_request(&message, &mut updates),
            "control_response" => self.on_control_response(&message, &mut updates),
            "rate_limit_event" => self.on_rate_limit(&message, &mut updates),
            "control_cancel_request" => {
                if let Some(request_id) = message["request_id"].as_str() {
                    self.permission_inputs.remove(request_id);
                    self.permission_suggestions.remove(request_id);
                    self.question_texts.remove(request_id);
                    updates.push(Update::PermissionCancelled {
                        request_id: request_id.to_string(),
                    });
                }
            }
            "result" => self.on_result(&message, &mut updates),
            "command_lifecycle" => self.on_lifecycle(&message, &mut updates),
            // Answers to our own requests, rate-limit notices and whatever a
            // later version adds.
            _ => {}
        }
        // A message of the conversation itself, not of a sub-agent's.
        if matches!(kind, "assistant" | "user") && message["parent_tool_use_id"].is_null() {
            self.in_turn = true;
            if let Some(id) = message["uuid"].as_str() {
                updates.push(Update::At(id.to_string()));
            }
        }
        updates
    }

    /// A `result` has its `type` after the long part, what the agent said, but
    /// what the turn cost and whether it failed before it (2.1.352). No other
    /// line names the cost.
    fn decode_cut(&mut self, start: &str) -> Vec<Update> {
        let mut fields = whole_fields(start);
        if !fields.contains_key("total_cost_usd") && fields.get("type") != Some(&json!("result")) {
            return Vec::new();
        }
        fields.insert("type".into(), "result".into());
        fields.entry("is_error").or_insert(false.into());
        self.decode(&Value::Object(fields).to_string())
    }

    fn hello(&mut self) -> Vec<String> {
        let ask = |id: &str, request: Value| {
            json!({ "type": "control_request", "request_id": id, "request": request }).to_string()
        };
        // Accept-edits and auto mode, and any rule that allows a command, let
        // it run outside the sandbox too, unasked. A rule to ask wins over
        // all of them. It holds as long as the process, so each one gets it.
        let rule = format!("Bash({OUTSIDE_SANDBOX}:true)");
        self.rule_open = true;
        vec![
            ask(HELLO_REQUEST, json!({ "subtype": "initialize" })),
            ask(
                RULE_REQUEST,
                json!({ "subtype": "apply_flag_settings",
                        "settings": { "permissions": { "ask": [rule] } } }),
            ),
        ]
    }

    fn user_message(&mut self, text: &str) -> String {
        self.message_with_images(text, &[])
    }

    fn message_with_images(&mut self, text: &str, images: &[ImageData]) -> String {
        // The pictures first: that is how the model reads them best.
        let mut content: Vec<Value> = images
            .iter()
            .map(|image| {
                json!({
                    "type": "image",
                    "source": {
                        "type": "base64",
                        "media_type": image.media_type,
                        "data": image.base64,
                    },
                })
            })
            .collect();
        // The API refuses an empty text block.
        if content.is_empty() || !text.is_empty() {
            content.push(json!({ "type": "text", "text": text }));
        }
        json!({ "type": "user", "message": { "role": "user", "content": content } }).to_string()
    }

    /// As a block of its own before the message: the CLI looks for a slash
    /// command in the last block only.
    fn add_context(&mut self, line: &str, context: &str) -> Option<String> {
        let mut message: Value = serde_json::from_str(line).ok()?;
        message["message"]["content"]
            .as_array_mut()?
            .insert(0, json!({ "type": "text", "text": context }));
        Some(message.to_string())
    }

    /// The CLI keeps a `user` line that comes during a turn and reads it
    /// after the tool call that runs, or as the next turn when none follows
    /// (2.1.352, tried by hand). With a `uuid` it says what becomes of it, in
    /// `command_lifecycle` lines.
    fn hold(&mut self, line: &str, id: &str) -> Option<String> {
        if !self.holds {
            return None;
        }
        let mut message: Value = serde_json::from_str(line).ok()?;
        let uuid = uuid::Uuid::new_v4().to_string();
        message["uuid"] = uuid.as_str().into();
        self.held.insert(uuid, id.to_string());
        Some(message.to_string())
    }

    fn withdraw(&mut self, id: &str) -> Option<String> {
        let uuid = self.held.iter().find(|(_, held)| *held == id)?.0.clone();
        self.withdraw_requests += 1;
        let request_id = format!("withdraw-{}", self.withdraw_requests);
        self.withdrawals.insert(request_id.clone(), uuid.clone());
        Some(
            json!({
                "type": "control_request",
                "request_id": request_id,
                "request": { "subtype": "cancel_async_message", "message_uuid": uuid },
            })
            .to_string(),
        )
    }

    fn interrupt(&mut self) -> Option<String> {
        self.interrupts += 1;
        Some(
            json!({
                "type": "control_request",
                "request_id": format!("interrupt-{}", self.interrupts),
                "request": { "subtype": "interrupt" },
            })
            .to_string(),
        )
    }

    fn set_mode(&mut self, mode: ChatMode) -> Option<String> {
        self.mode_requests += 1;
        Some(
            json!({
                "type": "control_request",
                "request_id": format!("mode-{}", self.mode_requests),
                "request": { "subtype": "set_permission_mode", "mode": mode_name(mode) },
            })
            .to_string(),
        )
    }

    fn set_model(&mut self, model: Option<&str>) -> Option<String> {
        self.model_requests += 1;
        let request_id = format!("model-{}", self.model_requests);
        self.model_changes
            .insert(request_id.clone(), model.map(str::to_string));
        let request = match model {
            Some(model) => json!({ "subtype": "set_model", "model": model }),
            // Without a model: the CLI's own default.
            None => json!({ "subtype": "set_model" }),
        };
        Some(
            json!({
                "type": "control_request",
                "request_id": request_id,
                "request": request,
            })
            .to_string(),
        )
    }

    fn mcp(&mut self, reconnect: Option<&str>) -> Option<String> {
        let Some(server) = reconnect else {
            return Some(self.mcp_status());
        };
        self.mcp_requests += 1;
        Some(
            json!({
                "type": "control_request",
                "request_id": format!("mcp-reconnect-{}", self.mcp_requests),
                "request": { "subtype": "mcp_reconnect", "serverName": server },
            })
            .to_string(),
        )
    }

    fn set_effort(&mut self, effort: Option<&str>) -> Option<String> {
        self.effort_requests += 1;
        let request_id = format!("effort-{}", self.effort_requests);
        self.effort_changes
            .insert(request_id.clone(), effort.map(str::to_string));
        Some(
            json!({
                "type": "control_request",
                "request_id": request_id,
                "request": {
                    "subtype": "apply_flag_settings",
                    "settings": { "effortLevel": effort },
                },
            })
            .to_string(),
        )
    }

    fn answer(
        &mut self,
        request_id: &str,
        decision: PermissionDecision,
        message: Option<&str>,
        suggestion: Option<&str>,
    ) -> Option<String> {
        // A question is answered with [`ChatCodec::answer_question`].
        if self.question_texts.contains_key(request_id) {
            return None;
        }
        let input = self.permission_inputs.remove(request_id)?;
        let suggestions = self
            .permission_suggestions
            .remove(request_id)
            .unwrap_or_default();
        let always = suggestions
            .into_iter()
            .find(|(id, _)| Some(id.as_str()) == suggestion)
            .map(|(_, entry)| entry);
        let response = match (decision, always) {
            (PermissionDecision::Allow, Some(entry)) => json!({
                "behavior": "allow",
                "updatedInput": input,
                "updatedPermissions": [entry],
            }),
            (PermissionDecision::Allow, None) => {
                json!({ "behavior": "allow", "updatedInput": input })
            }
            (PermissionDecision::Deny, _) => json!({
                "behavior": "deny",
                "message": message.unwrap_or("The user denied this request."),
            }),
        };
        Some(
            json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": request_id,
                    "response": response,
                },
            })
            .to_string(),
        )
    }

    fn whole_request(&self, request_id: &str, tool: &str) -> Option<PermissionDetail> {
        self.permission_detail(tool, self.permission_inputs.get(request_id)?, true)
    }

    /// An answer goes back as the call's own input with `answers` added: by
    /// question text, one label as a string, several as a list. Dismissing
    /// denies the call, and the agent goes on without an answer.
    fn answer_question(
        &mut self,
        request_id: &str,
        answers: Option<&[Vec<String>]>,
    ) -> Option<String> {
        let texts = self.question_texts.remove(request_id)?;
        let mut input = self.permission_inputs.remove(request_id)?;
        let response = match answers {
            Some(answers) => {
                let given: serde_json::Map<String, Value> = texts
                    .into_iter()
                    .zip(answers)
                    .map(|((question, multi_select), said)| {
                        let value = match (multi_select, said.as_slice()) {
                            (false, [one]) => json!(one),
                            _ => json!(said),
                        };
                        (question, value)
                    })
                    .collect();
                if let Some(input) = input.as_object_mut() {
                    input.insert("answers".to_string(), Value::Object(given));
                }
                json!({ "behavior": "allow", "updatedInput": input })
            }
            None => json!({
                "behavior": "deny",
                "message": "The user dismissed the question without answering it.",
            }),
        };
        Some(
            json!({
                "type": "control_response",
                "response": {
                    "subtype": "success",
                    "request_id": request_id,
                    "response": response,
                },
            })
            .to_string(),
        )
    }
}

/// For a tool call that creates a git worktree, the text in which the
/// worktree's name is to be found, if the call says it: the command of a
/// shell call that runs `git worktree add`, the name given to Claude Code's
/// own worktree tool, and nothing for a sub-agent given a worktree of its own
/// (the harness picks that name). `None` for any other call.
fn makes_worktree(tool: &str, input: &Value) -> Option<Option<String>> {
    match tool {
        "EnterWorktree" => Some(input["name"].as_str().map(bounded_target)),
        "Agent" | "Task" => (input["isolation"].as_str() == Some("worktree")).then_some(None),
        "Bash" => input["command"]
            .as_str()
            .filter(|command| adds_worktree(command))
            .map(|command| Some(bounded_target(command))),
        _ => None,
    }
}

/// True if a shell command runs `git worktree add`, with or without options
/// between `git` and `worktree` (`git -C ../repo worktree add ...`).
pub(super) fn adds_worktree(command: &str) -> bool {
    let words: Vec<&str> = command.split_whitespace().collect();
    let is_git = |word: &str| word == "git" || word.ends_with("/git");
    words.windows(2).enumerate().any(|(index, pair)| {
        pair == ["worktree", "add"] && words[..index].iter().any(|word| is_git(word))
    })
}

/// How many hook messages are remembered, to tell a repeat.
const MAX_HOOK_MESSAGES: usize = 16;

/// A notice as kept: trimmed and bounded. `None` for nothing to say.
fn notice_text(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    Some(text.chars().take(MAX_NOTICE_CHARS).collect())
}

/// The `systemMessage` of what a hook printed. A hook answers with a JSON
/// object; whatever follows it (context for the agent) is not for the person
/// and is not read.
fn hook_system_message(output: &str) -> Option<String> {
    let output = output.trim_start();
    if !output.starts_with('{') {
        return None;
    }
    let first = serde_json::Deserializer::from_str(output)
        .into_iter::<Value>()
        .next()?
        .ok()?;
    first["systemMessage"].as_str().map(str::to_string)
}

/// The slash commands in a list from the CLI. `None` when it is not a list.
/// Entries without a usable name are left out, and so are the CLI's internal
/// ones (`__name`).
pub(super) fn commands(list: &Value) -> Option<Vec<ChatCommand>> {
    let cut = |text: &str, limit: usize| -> String {
        // One line: a description can be several paragraphs.
        let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
        line.chars().take(limit).collect()
    };
    let usable_name = |value: &Value| -> Option<String> {
        let name = value.as_str()?.trim().trim_start_matches('/');
        let usable = !name.is_empty()
            && !name.starts_with("__")
            && name.chars().count() <= MAX_COMMAND_NAME_CHARS
            && !name.chars().any(|ch| ch.is_whitespace() || ch.is_control());
        usable.then(|| name.to_string())
    };
    let mut commands: Vec<ChatCommand> = Vec::new();
    for entry in list.as_array()?.iter().take(MAX_COMMANDS) {
        let Some(name) = usable_name(&entry["name"]) else {
            continue;
        };
        if commands.iter().any(|known| known.name == name) {
            continue;
        }
        commands.push(ChatCommand {
            name,
            description: cut(
                entry["description"].as_str().unwrap_or(""),
                MAX_COMMAND_DESCRIPTION_CHARS,
            ),
            argument_hint: entry["argumentHint"]
                .as_str()
                .map(|hint| cut(hint, MAX_COMMAND_HINT_CHARS))
                .filter(|hint| !hint.is_empty()),
            aliases: entry["aliases"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(usable_name)
                .collect(),
        });
    }
    Some(commands)
}

pub(super) fn bounded_target(text: &str) -> String {
    text.chars().take(MAX_TARGET_CHARS).collect()
}

/// A sub-agent's task or words, cut at [`MAX_SUBAGENT_TEXT_CHARS`].
pub(super) fn bounded_text(text: &str) -> String {
    text.chars().take(MAX_SUBAGENT_TEXT_CHARS).collect()
}

/// What is remembered of a tool call until its result arrives.
struct OpenTool {
    name: String,
    kind: ToolKind,
    /// What an edit or a write asked to change.
    change: Option<Change>,
}

/// A change to a file, cut to fit.
#[derive(Debug, Clone, PartialEq)]
struct Change {
    hunks: Vec<DiffHunk>,
    truncated: bool,
    /// Lines added and removed, counted before anything was cut. `removed`
    /// is `None` when it cannot be known (a file written whole).
    added: u32,
    removed: Option<u32>,
}

/// Collects the hunks of one diff within the limits.
#[derive(Default)]
struct Diff {
    /// Cut only at [`MAX_WHOLE_BYTES`].
    whole: bool,
    hunks: Vec<DiffHunk>,
    lines: usize,
    bytes: usize,
    truncated: bool,
}

impl Diff {
    fn hunk<'a>(&mut self, old_start: u32, new_start: u32, lines: impl Iterator<Item = &'a str>) {
        let (hunks, most_lines, bytes, chars) = if self.whole {
            (usize::MAX, usize::MAX, MAX_WHOLE_BYTES, usize::MAX)
        } else {
            (
                MAX_DIFF_HUNKS,
                MAX_DIFF_LINES,
                MAX_DIFF_BYTES,
                MAX_DIFF_LINE_CHARS,
            )
        };
        if self.hunks.len() >= hunks {
            self.truncated = true;
            return;
        }
        let mut kept = Vec::new();
        for line in lines {
            if self.lines >= most_lines || self.bytes >= bytes {
                self.truncated = true;
                break;
            }
            let short = cut(line, chars);
            self.truncated |= short.len() != line.len();
            self.lines += 1;
            self.bytes += short.len();
            kept.push(short);
        }
        if !kept.is_empty() {
            self.hunks.push(DiffHunk {
                old_start,
                new_start,
                lines: kept,
            });
        }
    }

    /// The change from `old` to `new`, with a few unchanged lines around it.
    /// Where it is in the file is not known. Returns the lines added and
    /// removed.
    fn replace(&mut self, old: &str, new: &str) -> (u32, u32) {
        let (old, new): (Vec<&str>, Vec<&str>) = (old.lines().collect(), new.lines().collect());
        let shared = old.len().min(new.len());
        let before = (0..shared).take_while(|&at| old[at] == new[at]).count();
        let after = (0..shared - before)
            .take_while(|&at| old[old.len() - 1 - at] == new[new.len() - 1 - at])
            .count();
        let (gone, come) = (
            &old[before..old.len() - after],
            &new[before..new.len() - after],
        );
        let lead = &old[before.saturating_sub(DIFF_CONTEXT_LINES)..before];
        let trail = &old[old.len() - after..][..after.min(DIFF_CONTEXT_LINES)];
        let signed = |sign: char, lines: &[&str]| -> Vec<String> {
            lines.iter().map(|line| format!("{sign}{line}")).collect()
        };
        let lines = [
            signed(' ', lead),
            signed('-', gone),
            signed('+', come),
            signed(' ', trail),
        ]
        .concat();
        self.hunk(0, 0, lines.iter().map(String::as_str));
        (come.len() as u32, gone.len() as u32)
    }

    fn done(self, added: u32, removed: Option<u32>) -> Option<Change> {
        (!self.hunks.is_empty()).then_some(Change {
            hunks: self.hunks,
            truncated: self.truncated,
            added,
            removed,
        })
    }
}

/// What a file tool asks to change, from its input alone: the text an edit
/// replaces and what it puts there, or the whole of a written file.
fn input_change(tool: &str, input: &Value, whole: bool) -> Option<Change> {
    let mut diff = Diff {
        whole,
        ..Diff::default()
    };
    match tool {
        "Edit" => {
            let (old, new) = (input["old_string"].as_str()?, input["new_string"].as_str()?);
            let (added, removed) = diff.replace(old, new);
            diff.done(added, Some(removed))
        }
        "MultiEdit" => {
            let (mut added, mut removed) = (0, 0);
            for edit in input["edits"].as_array()? {
                let (Some(old), Some(new)) =
                    (edit["old_string"].as_str(), edit["new_string"].as_str())
                else {
                    continue;
                };
                let (more, fewer) = diff.replace(old, new);
                added += more;
                removed += fewer;
            }
            diff.done(added, Some(removed))
        }
        "Write" => {
            let content = input["content"].as_str()?;
            let lines: Vec<String> = content.lines().map(|line| format!("+{line}")).collect();
            diff.hunk(0, 1, lines.iter().map(String::as_str));
            // Whether it replaced a file, and how long that was, is not said.
            diff.done(lines.len() as u32, None)
        }
        _ => None,
    }
}

/// The hunks of a file tool's structured result, cut to fit, and whether
/// anything was cut. `None` when the result has no patch.
fn patch_hunks(result: &Value) -> Option<(Vec<DiffHunk>, bool)> {
    let patch = result["structuredPatch"].as_array()?;
    let mut diff = Diff::default();
    if patch.is_empty() {
        // A new file has no patch: every line of it was added.
        let (Some("create"), Some(content)) = (result["type"].as_str(), result["content"].as_str())
        else {
            return None;
        };
        let lines: Vec<String> = content.lines().map(|line| format!("+{line}")).collect();
        diff.hunk(0, 1, lines.iter().map(String::as_str));
    }
    for hunk in patch {
        let start = |key: &str| hunk[key].as_u64().unwrap_or(0).min(u32::MAX as u64) as u32;
        let lines = hunk["lines"].as_array().into_iter().flatten();
        diff.hunk(
            start("oldStart"),
            start("newStart"),
            lines.filter_map(Value::as_str),
        );
    }
    (!diff.hunks.is_empty()).then_some((diff.hunks, diff.truncated))
}

/// True if what a finished call answered is worth keeping. A failed call's
/// answer says why. Otherwise: not a read's (the file itself), not an edit's
/// or a write's ("updated": the diff says more), and not that of a call
/// whose answer is shown another way.
fn keeps_output(tool: Option<&OpenTool>, failed: bool) -> bool {
    let Some(tool) = tool else { return true };
    if failed {
        return true;
    }
    !matches!(tool.kind, ToolKind::Read | ToolKind::Edit | ToolKind::Write)
        && !matches!(tool.name.as_str(), "ExitPlanMode" | "AskUserQuestion")
}

/// What a call printed or answered: a command's output and error output from
/// its structured result, else the text of the result block.
fn result_text(block: &Value, result: &Value) -> Option<String> {
    let printed = |key: &str| result[key].as_str().map(str::trim_end);
    let text = match (printed("stdout"), printed("stderr")) {
        (None, None) => match &block["content"] {
            Value::String(text) => text.clone(),
            Value::Array(parts) => parts
                .iter()
                .filter_map(|part| part["text"].as_str())
                .collect::<Vec<_>>()
                .join("\n"),
            _ => return None,
        },
        (out, err) => [out, err]
            .into_iter()
            .flatten()
            .filter(|text| !text.is_empty())
            .collect::<Vec<_>>()
            .join("\n"),
    };
    // What the CLI tells the agent when there was none.
    if text.trim() == "(Bash completed with no output)" {
        return None;
    }
    bounded_output(&text)
}

/// The hunks of a change, each with where it starts before and after, cut to
/// fit (with `whole` only at [`MAX_WHOLE_BYTES`]), and whether anything was
/// cut.
pub(super) fn bounded_hunks<'a>(
    hunks: impl IntoIterator<Item = (u32, u32, Vec<&'a str>)>,
    whole: bool,
) -> (Vec<DiffHunk>, bool) {
    let mut diff = Diff {
        whole,
        ..Diff::default()
    };
    for (old_start, new_start, lines) in hunks {
        diff.hunk(old_start, new_start, lines.into_iter());
    }
    (diff.hunks, diff.truncated)
}

/// Output as it is kept: all of a short one; of a long one the start and the
/// end, with a line between them that says how much is missing. `None` when
/// there is nothing but white space.
pub(super) fn bounded_output(text: &str) -> Option<String> {
    let text = text.trim_end();
    if text.trim().is_empty() {
        return None;
    }
    if text.len() <= MAX_OUTPUT_BYTES {
        return Some(text.to_string());
    }
    let half = MAX_OUTPUT_BYTES / 2;
    let mut head_end = half;
    while !text.is_char_boundary(head_end) {
        head_end -= 1;
    }
    let mut tail_start = text.len() - half;
    while !text.is_char_boundary(tail_start) {
        tail_start += 1;
    }
    // Whole lines, where that costs little.
    if let Some(at) = text[..head_end].rfind('\n').filter(|at| *at >= half / 2) {
        head_end = at;
    }
    if let Some(at) = text[tail_start..].find('\n').filter(|at| *at <= half / 2) {
        tail_start += at + 1;
    }
    let left_out = &text[head_end..tail_start];
    let lines = left_out.trim_matches('\n').lines().count();
    let gap = if lines > 1 {
        format!("[… {lines} lines not shown …]")
    } else {
        format!("[… {} bytes not shown …]", left_out.len())
    };
    Some(format!(
        "{}\n{gap}\n{}",
        &text[..head_end],
        &text[tail_start..]
    ))
}

/// The start of `text`, at most `limit` bytes, and whether anything was cut.
pub(super) fn head(text: &str, limit: usize) -> (String, bool) {
    if text.len() <= limit {
        return (text.to_string(), false);
    }
    let mut end = limit;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    (text[..end].to_string(), true)
}

/// `text` cut to `limit` characters.
fn cut(text: &str, limit: usize) -> String {
    text.chars().take(limit).collect()
}

/// `text` on one line, cut to `limit` characters with an ellipsis.
pub(super) fn one_line(text: &str, limit: usize) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= limit {
        return line;
    }
    let mut short: String = line.chars().take(limit.saturating_sub(1)).collect();
    short.push('…');
    short
}

/// Fields that most often say what a call is about, most telling first.
const GIST_FIELDS: [&str; 14] = [
    "description",
    "title",
    "subject",
    "name",
    "query",
    "prompt",
    "command",
    "url",
    "path",
    "file_path",
    "to",
    "message",
    "task_id",
    "id",
];

/// The gist of a tool's input, for a tool we know nothing about: one of the
/// fields that usually say it, else its first text field, else the input as
/// compact JSON. `None` for an empty input.
fn input_gist(input: &Value) -> Option<String> {
    let fields = input.as_object().filter(|fields| !fields.is_empty())?;
    let said = |value: &Value| {
        value
            .as_str()
            .filter(|text| !text.trim().is_empty())
            .map(str::to_string)
    };
    GIST_FIELDS
        .iter()
        .find_map(|key| fields.get(*key).and_then(said))
        .or_else(|| fields.values().find_map(said))
        .or_else(|| Some(input.to_string()))
}

/// What a call asks for that is not in what we show of its tool.
#[derive(Default)]
struct Extras {
    notes: Vec<PermissionNote>,
    /// A rule to not be asked again would cover more than it says.
    beyond_rules: bool,
}

/// The field of `Bash` that asks to run a command outside the sandbox.
const OUTSIDE_SANDBOX: &str = "dangerouslyDisableSandbox";

fn outside_sandbox(input: &Value) -> Option<PermissionNote> {
    // Whatever else the CLI may take for a yes.
    let asked = !matches!(input[OUTSIDE_SANDBOX], Value::Null | Value::Bool(false));
    asked.then(|| PermissionNote {
        text: "Runs outside the sandbox: its limits on files and the network do not apply.".into(),
        warning: true,
    })
}

/// Said when the CLI refused the rule to ask, or never answered about it.
fn no_rule() -> Update {
    Update::Notice {
        text: "This Claude Code did not take the app's rule to ask before a command leaves its \
               sandbox. Such a command may run without a request."
            .into(),
        level: NoticeLevel::Warning,
        once: true,
    }
}

/// Goes through every field of a call: one that is neither shown elsewhere
/// nor without consequence gets a note, also when we do not know it.
fn extras(tool: &str, input: &Value) -> Extras {
    // Shown as the target or the detail, or it changes nothing that is
    // allowed: which part of a file is read, what the agent says a command
    // does, where the plan came from.
    let known: &[&str] = match tool {
        "Bash" => &["command", "description"],
        "Edit" => &["file_path", "old_string", "new_string"],
        "MultiEdit" => &["file_path", "edits"],
        "Write" => &["file_path", "content"],
        "Read" => &["file_path", "offset", "limit", "pages", "allow_large"],
        "ExitPlanMode" => &["plan", "planFilePath"],
        // All of its input is shown.
        _ => {
            return Extras {
                notes: Vec::new(),
                beyond_rules: outside_sandbox(input).is_some(),
            }
        }
    };
    let mut extras = Extras::default();
    if let Some(note) = outside_sandbox(input) {
        extras.notes.push(note);
        extras.beyond_rules = true;
    }
    let mut add = |before: &str, fields: &Value, known: &[&str]| {
        for (name, value) in fields.as_object().into_iter().flatten() {
            if known.contains(&name.as_str()) || name == OUTSIDE_SANDBOX || value.is_null() {
                continue;
            }
            let (text, warning) = match (tool, name.as_str(), value) {
                ("Bash", "run_in_background", Value::Bool(false))
                | ("Edit" | "MultiEdit", "replace_all", Value::Bool(false)) => continue,
                ("Bash", "run_in_background", Value::Bool(true)) => (
                    "Runs in the background, while the agent goes on.".to_string(),
                    false,
                ),
                ("Bash", "timeout", Value::Number(ms)) => (
                    format!(
                        "May run for {} seconds.",
                        ms.as_f64().unwrap_or(0.0) / 1000.0
                    ),
                    false,
                ),
                ("Edit" | "MultiEdit", "replace_all", Value::Bool(true)) => (
                    "Changes every place in the file that has this text.".to_string(),
                    true,
                ),
                _ => {
                    extras.beyond_rules = true;
                    (format!("`{name}`: {value}"), true)
                }
            };
            extras.notes.push(PermissionNote {
                text: format!("{before}{text}"),
                warning,
            });
        }
    };
    add("", input, known);
    if tool == "MultiEdit" {
        for (at, edit) in input["edits"].as_array().into_iter().flatten().enumerate() {
            let before = format!("Change {}: ", at + 1);
            add(&before, edit, &["old_string", "new_string"]);
        }
    }
    extras
}

/// As many notes as fit, the warnings first, and whether any was cut.
fn fit_notes(mut notes: Vec<PermissionNote>, limit: usize) -> (Vec<PermissionNote>, bool) {
    notes.sort_by_key(|note| !note.warning);
    let mut left = limit;
    let mut any_cut = false;
    notes.retain_mut(|note| {
        let (text, cut) = head(&note.text, left);
        left -= text.len();
        any_cut |= cut;
        note.text = text;
        !note.text.is_empty()
    });
    (notes, any_cut)
}

/// Whether a diff can show all that an edit replaces.
fn edits_are_text(tool: &str, input: &Value) -> bool {
    let is_text = |edit: &Value| edit["old_string"].is_string() && edit["new_string"].is_string();
    match tool {
        "MultiEdit" => input["edits"]
            .as_array()
            .is_some_and(|edits| !edits.is_empty() && edits.iter().all(is_text)),
        _ => is_text(input),
    }
}

/// Whether a person who reads `label` on a button sees all of it: it is short,
/// has no empty lines that push the rest out of sight, and nothing in it is
/// invisible.
fn says_it_all(label: &str) -> bool {
    let lines: Vec<&str> = label.lines().collect();
    label.chars().count() <= MAX_SUGGESTION_LABEL_CHARS
        && lines.len() <= MAX_SUGGESTION_LABEL_LINES
        && lines.iter().all(|line| !line.trim().is_empty())
        && crate::unseen::find(label).is_none()
}

/// "Always allow `npm test *` in this chat" for the rules of an `addRules`
/// suggestion. `None` when it names no rule we can word.
fn rules_label(rules: &Value) -> Option<String> {
    let mut names = Vec::new();
    for rule in rules.as_array()? {
        let tool = rule["toolName"].as_str().filter(|tool| !tool.is_empty())?;
        let what = rule["ruleContent"]
            .as_str()
            .filter(|what| !what.trim().is_empty());
        names.push(match (tool, what) {
            ("Bash", Some(what)) => format!("`{what}`"),
            (tool, Some(what)) => format!("{tool} `{what}`"),
            (tool, None) => tool.to_string(),
        });
    }
    (!names.is_empty()).then(|| format!("Always allow {} in this chat", names.join(", ")))
}

/// Lines added and removed by a file tool, from its structured result.
fn line_counts(result: &Value) -> (Option<u32>, Option<u32>) {
    let Some(hunks) = result["structuredPatch"].as_array() else {
        return (None, None);
    };
    if hunks.is_empty() {
        // A new file has no patch: every line of it was added.
        return match (result["type"].as_str(), result["content"].as_str()) {
            (Some("create"), Some(content)) => (Some(content.lines().count() as u32), Some(0)),
            _ => (None, None),
        };
    }
    let (mut added, mut removed) = (0u32, 0u32);
    for line in hunks
        .iter()
        .filter_map(|hunk| hunk["lines"].as_array())
        .flatten()
        .filter_map(Value::as_str)
    {
        if line.starts_with('+') {
            added += 1;
        } else if line.starts_with('-') {
            removed += 1;
        }
    }
    (Some(added), Some(removed))
}

/// The fields of a JSON object that is cut off, up to the one it is cut in.
fn whole_fields(start: &str) -> serde_json::Map<String, Value> {
    struct Fields<'a>(&'a mut serde_json::Map<String, Value>);
    impl<'de> serde::de::Visitor<'de> for Fields<'_> {
        type Value = ();
        fn expecting(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            f.write_str("an object")
        }
        fn visit_map<A: serde::de::MapAccess<'de>>(
            self,
            mut map: A,
        ) -> std::result::Result<(), A::Error> {
            while let Some((name, value)) = map.next_entry()? {
                self.0.insert(name, value);
            }
            Ok(())
        }
    }
    let mut found = serde_json::Map::new();
    let mut json = serde_json::Deserializer::from_str(start);
    // It ends in an error, where the text does.
    let _ = serde::Deserializer::deserialize_map(&mut json, Fields(&mut found));
    found
}

#[cfg(test)]
mod tests {
    use super::*;

    fn codec() -> ClaudeCodec {
        ClaudeCodec::new(Path::new("/repo/wt"))
    }

    fn decode(codec: &mut ClaudeCodec, value: Value) -> Vec<Update> {
        codec.decode(&value.to_string())
    }

    /// As `decode`, less the running count of the turn's tokens.
    fn decode_words(codec: &mut ClaudeCodec, value: Value) -> Vec<Update> {
        let mut updates = decode(codec, value);
        updates.retain(|update| !matches!(update, Update::TurnTokens(_)));
        updates
    }

    #[test]
    fn starts_the_cli_in_streaming_mode_with_prompts_routed_to_us() {
        let args = ClaudeAdapter.args();
        assert_eq!(args[0], "-p");
        for pair in [
            ["--input-format", "stream-json"],
            ["--output-format", "stream-json"],
            ["--permission-prompt-tool", "stdio"],
        ] {
            assert!(args.windows(2).any(|window| window == pair), "{pair:?}");
        }
        assert!(args.contains(&"--verbose".to_string()));
        assert!(args.contains(&"--include-partial-messages".to_string()));
        // Nothing here may switch permission prompts off.
        assert!(!args.iter().any(|arg| arg.contains("skip-permissions")));
    }

    #[test]
    fn a_chat_starts_in_auto_mode_and_no_mode_skips_every_check() {
        assert_eq!(ClaudeAdapter.default_mode(), Some(ChatMode::Auto));
        assert_eq!(
            ClaudeAdapter.mode_args(ChatMode::Auto),
            ["--permission-mode", "auto"]
        );
        for mode in [
            ChatMode::Auto,
            ChatMode::Ask,
            ChatMode::AcceptEdits,
            ChatMode::Plan,
        ] {
            let name = mode_name(mode);
            assert!(!name.to_lowercase().contains("bypass"), "{name}");
            assert_eq!(mode_named(name), Some(mode));
        }
        assert_eq!(mode_named("bypassPermissions"), None);
    }

    #[test]
    fn pictures_go_before_the_words_as_blocks_of_their_own() {
        let content = |text: &str, images: &[ImageData]| -> Value {
            let line = codec().message_with_images(text, images);
            assert!(!line.contains('\n'));
            let message: Value = serde_json::from_str(&line).unwrap();
            message["message"]["content"].clone()
        };
        let picture = ImageData {
            media_type: "image/png",
            base64: "QUJD".into(),
        };
        let block = json!({ "type": "image",
            "source": { "type": "base64", "media_type": "image/png", "data": "QUJD" } });
        let words = json!({ "type": "text", "text": "What is it?" });
        assert_eq!(
            content("What is it?", std::slice::from_ref(&picture)),
            json!([block, words])
        );
        // Pictures alone: the API refuses an empty text block.
        assert_eq!(content("", &[picture]), json!([block]));
        assert_eq!(content("What is it?", &[]), json!([words]));
    }

    #[test]
    fn a_mode_change_is_asked_for_and_the_cli_has_the_last_word() {
        let mut codec = codec();
        let line: Value = serde_json::from_str(&codec.set_mode(ChatMode::Ask).unwrap()).unwrap();
        assert_eq!(line["type"], "control_request");
        assert_eq!(line["request_id"], "mode-1");
        assert_eq!(line["request"]["subtype"], "set_permission_mode");
        assert_eq!(line["request"]["mode"], "default");

        let status = json!({ "type": "system", "subtype": "status", "status": null,
            "permissionMode": "plan" });
        assert_eq!(
            decode(&mut codec, status),
            vec![Update::Mode(ChatMode::Plan)]
        );
        let init = json!({ "type": "system", "subtype": "init", "permissionMode": "acceptEdits" });
        assert_eq!(
            decode(&mut codec, init),
            vec![Update::Mode(ChatMode::AcceptEdits)]
        );
        // A status line about something else.
        let requesting = json!({ "type": "system", "subtype": "status", "status": "requesting" });
        assert_eq!(decode(&mut codec, requesting), vec![Update::TurnStart]);

        // Refused: the mode is still the one the CLI last named.
        let refused = json!({ "type": "control_response", "response": {
            "subtype": "error", "request_id": "mode-1", "error": "not available" } });
        assert_eq!(
            decode(&mut codec, refused.clone()),
            vec![Update::Mode(ChatMode::AcceptEdits)]
        );

        // A mode this app does not offer is named as the CLI names it, once,
        // and is what a refused change leaves the chat in.
        let other = json!({ "type": "system", "subtype": "status",
            "permissionMode": "bypassPermissions" });
        assert_eq!(
            decode(&mut codec, other.clone()),
            vec![Update::OtherMode("bypassPermissions".into())]
        );
        assert_eq!(decode(&mut codec, other), vec![]);
        assert_eq!(
            decode(&mut codec, refused),
            vec![Update::OtherMode("bypassPermissions".into())]
        );
        let odd = json!({ "type": "system", "subtype": "status",
            "permissionMode": "new mode <b>!" });
        assert_eq!(
            decode(&mut codec, odd),
            vec![Update::OtherMode("newmodeb".into())]
        );
        let back = json!({ "type": "system", "subtype": "status", "permissionMode": "default" });
        assert_eq!(decode(&mut codec, back), vec![Update::Mode(ChatMode::Ask)]);
        let fine = json!({ "type": "control_response", "response": {
            "subtype": "success", "request_id": "mode-1", "response": { "mode": "default" } } });
        assert_eq!(decode(&mut codec, fine), vec![]);
        let not_ours = json!({ "type": "control_response", "response": {
            "subtype": "error", "request_id": "interrupt-1", "error": "no turn" } });
        assert_eq!(decode(&mut codec, not_ours), vec![]);
    }

    #[test]
    fn each_message_of_the_conversation_says_where_it_is_now() {
        let mut codec = codec();
        let mut line = |kind: &str, parent: Value| {
            let updates = decode(
                &mut codec,
                json!({ "type": kind, "uuid": "u-1", "parent_tool_use_id": parent,
                    "message": { "content": [] } }),
            );
            updates == vec![Update::At("u-1".into())]
        };
        assert!(line("assistant", Value::Null) && line("user", Value::Null));
        assert!(!line("assistant", json!("a1")) && !line("user", json!("a1")));
        assert!(!line("rate_limit_event", Value::Null));

        let args = |at| ClaudeAdapter.fork_args("abc", at).unwrap().join(" ");
        assert_eq!(args(None), "--resume abc --fork-session");
        assert_eq!(
            args(Some("u-1")),
            "--resume abc --fork-session --resume-session-at u-1"
        );
    }

    #[test]
    fn the_conversation_id_is_reported_once_and_resumes_it() {
        let mut codec = codec();
        let init = json!({ "type": "system", "subtype": "init", "session_id": "abc-123",
            "model": "claude-test-1" });
        assert_eq!(
            decode(&mut codec, init.clone()),
            vec![
                Update::ProviderSession("abc-123".into()),
                Update::Model("claude-test-1".into())
            ]
        );
        // Printed again with every message: not news.
        assert_eq!(
            decode(&mut codec, init),
            vec![Update::Model("claude-test-1".into())]
        );
        let result = json!({ "type": "result", "subtype": "success", "is_error": false,
            "session_id": "def-456" });
        assert_eq!(
            decode(&mut codec, result)[0],
            Update::ProviderSession("def-456".into())
        );

        assert_eq!(
            ClaudeAdapter.resume_args("abc-123").unwrap(),
            vec!["--resume", "abc-123"]
        );
    }

    #[test]
    fn streamed_text_ends_with_its_full_text_under_the_same_key() {
        let mut codec = codec();
        let start = json!({ "type": "stream_event", "parent_tool_use_id": null,
            "event": { "type": "content_block_start", "content_block": { "type": "text" } } });
        let delta = |text: &str| {
            json!({ "type": "stream_event", "parent_tool_use_id": null,
            "event": { "type": "content_block_delta",
                       "delta": { "type": "text_delta", "text": text } } })
        };
        let full = json!({ "type": "assistant", "parent_tool_use_id": null,
            "message": { "content": [{ "type": "text", "text": "Hello" }] } });
        let stop = json!({ "type": "stream_event", "parent_tool_use_id": null,
            "event": { "type": "content_block_stop" } });

        assert_eq!(decode_words(&mut codec, start.clone()), vec![]);
        assert_eq!(
            decode_words(&mut codec, delta("Hel")),
            vec![Update::TextDelta {
                key: "text-1".into(),
                text: "Hel".into()
            }]
        );
        assert_eq!(
            decode_words(&mut codec, full.clone()),
            vec![Update::TextEnd {
                key: "text-1".into(),
                text: Some("Hello".into())
            }]
        );
        assert_eq!(decode_words(&mut codec, stop.clone()), vec![]);

        // The other order: the stream stops first, then the full text arrives.
        decode_words(&mut codec, start);
        decode_words(&mut codec, delta("Hel"));
        assert_eq!(
            decode_words(&mut codec, stop),
            vec![Update::TextEnd {
                key: "text-2".into(),
                text: None
            }]
        );
        assert_eq!(
            decode_words(&mut codec, full),
            vec![Update::TextEnd {
                key: "text-2".into(),
                text: Some("Hello".into())
            }]
        );
    }

    #[test]
    fn tools_are_classified_and_paths_made_relative_to_the_worktree() {
        let codec = codec();
        let call = codec.tool_call("Read", &json!({ "file_path": "/repo/wt/lib/auth.ts" }));
        assert_eq!(
            (call.kind, call.target.as_deref()),
            (ToolKind::Read, Some("lib/auth.ts"))
        );
        let call = codec.tool_call("Edit", &json!({ "file_path": "/elsewhere/x.rs" }));
        assert_eq!(
            (call.kind, call.target.as_deref()),
            (ToolKind::Edit, Some("/elsewhere/x.rs"))
        );
        let call = codec.tool_call("Bash", &json!({ "command": "npm test" }));
        assert_eq!(
            (call.kind, call.target.as_deref()),
            (ToolKind::Command, Some("npm test"))
        );
        assert_eq!(call.description, None);
        let call = codec.tool_call(
            "Bash",
            &json!({ "command": "cd /repo/wt && npm test", "description": "Run the tests" }),
        );
        assert_eq!(call.target.as_deref(), Some("cd /repo/wt && npm test"));
        assert_eq!(call.description.as_deref(), Some("Run the tests"));
        let call = codec.tool_call("Bash", &json!({ "command": "ls", "description": " " }));
        assert_eq!(call.description, None);
        let call = codec.tool_call("mcp__x__y", &json!({ "anything": 1, "description": "x" }));
        assert_eq!(call.description, None);
        assert_eq!((call.kind, call.target), (ToolKind::Other, None));
        assert_eq!(call.tool, "mcp__x__y");
    }

    #[test]
    fn a_call_says_in_one_line_what_its_target_does_not() {
        let codec = codec();
        let summary = |name: &str, input: Value| codec.tool_call(name, &input).summary;
        let said = |text: &str| Some(text.to_string());

        // The target of a read stays its path; the lines asked for are beside it.
        let read = codec.tool_call(
            "Read",
            &json!({ "file_path": "/repo/wt/a.rs", "offset": 10, "limit": 50 }),
        );
        assert_eq!(read.target.as_deref(), Some("a.rs"));
        assert_eq!(read.summary, said("lines 10-59"));
        assert_eq!(
            summary("Read", json!({ "file_path": "/repo/wt/a.rs" })),
            None
        );
        assert_eq!(
            summary("Read", json!({ "file_path": "a.rs", "offset": 7 })),
            said("from line 7")
        );
        assert_eq!(
            summary("Read", json!({ "file_path": "a.pdf", "pages": "1-5" })),
            said("pages 1-5")
        );
        let grep = codec.tool_call(
            "Grep",
            &json!({ "pattern": "fn main", "path": "/repo/wt/src", "glob": "*.rs" }),
        );
        assert_eq!(grep.target.as_deref(), Some("fn main"));
        assert_eq!(grep.summary, said("in src, *.rs"));
        assert_eq!(summary("Grep", json!({ "pattern": "x" })), None);
        assert_eq!(
            summary(
                "Glob",
                json!({ "pattern": "**/*.ts", "path": "/repo/wt/apps" })
            ),
            said("in apps")
        );
        // A command and an edit say it all already.
        assert_eq!(summary("Bash", json!({ "command": "ls" })), None);
        assert_eq!(summary("Edit", json!({ "file_path": "a.rs" })), None);

        // Tools with no target: the gist of the input. The names are those
        // Claude Code 2.1.352 lists.
        assert_eq!(
            summary("Skill", json!({ "skill": "review", "args": "--fix" })),
            said("review")
        );
        assert_eq!(
            summary("ToolSearch", json!({ "query": "select:ExitPlanMode" })),
            said("select:ExitPlanMode")
        );
        assert_eq!(
            summary(
                "AskUserQuestion",
                json!({ "questions": [{ "question": "Which colour?", "options": [] }] })
            ),
            said("Which colour?")
        );
        assert_eq!(
            summary(
                "TodoWrite",
                json!({ "todos": [{ "content": "a" }, { "content": "b" }] })
            ),
            said("2 tasks")
        );
        assert_eq!(summary("ExitPlanMode", json!({ "plan": "# Plan" })), None);
        // Any other tool, one from an MCP server included: a field that
        // usually says it, else the first text, else the input itself.
        assert_eq!(
            summary(
                "mcp__gh__create_issue",
                json!({ "body": "long", "title": "Fix  the\nbug" })
            ),
            said("Fix the bug")
        );
        assert_eq!(
            summary(
                "mcp__x__y",
                json!({ "zeta": "last", "alpha": "first", "n": 1 })
            ),
            said("first")
        );
        assert_eq!(
            summary("mcp__x__y", json!({ "n": 1, "deep": { "a": true } })),
            said(r#"{"deep":{"a":true},"n":1}"#)
        );
        assert_eq!(summary("mcp__x__y", json!({})), None);
        assert_eq!(summary("mcp__x__y", json!(null)), None);
        let long = summary("mcp__x__y", json!({ "query": "x".repeat(900) })).unwrap();
        assert_eq!(long.chars().count(), MAX_SUMMARY_CHARS);
        assert!(long.ends_with('…'));
    }

    /// A finished tool call as `(status, added, removed, output, diff, cut)`.
    type Ended = (
        ToolStatus,
        Option<u32>,
        Option<u32>,
        Option<String>,
        Option<Vec<DiffHunk>>,
        bool,
    );

    fn ended(updates: Vec<Update>) -> Ended {
        let [Update::ToolEnd {
            status,
            added,
            removed,
            output,
            diff,
            diff_truncated,
            ..
        }] = <[Update; 1]>::try_from(updates).expect("one update")
        else {
            panic!("expected the end of a tool call");
        };
        (status, added, removed, output, diff, diff_truncated)
    }

    fn uses(codec: &mut ClaudeCodec, id: &str, name: &str, input: Value, parent: Option<&str>) {
        decode(
            codec,
            json!({ "type": "assistant", "parent_tool_use_id": parent, "message": { "content": [
                { "type": "tool_use", "id": id, "name": name, "input": input }] } }),
        );
    }

    fn hunk(old_start: u32, new_start: u32, lines: &[&str]) -> DiffHunk {
        DiffHunk {
            old_start,
            new_start,
            lines: lines.iter().map(|line| line.to_string()).collect(),
        }
    }

    // The lines below are those Claude Code 2.1.352 printed, shortened.

    #[test]
    fn a_command_ends_with_what_it_printed_and_a_failed_one_with_why() {
        let mut codec = codec();
        uses(
            &mut codec,
            "t1",
            "Bash",
            json!({ "command": "echo hi" }),
            None,
        );
        let done = ended(decode(
            &mut codec,
            json!({ "type": "user", "message": { "role": "user", "content": [
                { "tool_use_id": "t1", "type": "tool_result", "content": "hi", "is_error": false }] },
              "parent_tool_use_id": null,
              "tool_use_result": { "stdout": "hi", "stderr": "warned\n", "interrupted": false,
                                   "isImage": false, "noOutputExpected": false } }),
        ));
        assert_eq!(
            done,
            (
                ToolStatus::Done,
                None,
                None,
                Some("hi\nwarned".into()),
                None,
                false
            )
        );

        // A failed command's structured result is only a string.
        uses(
            &mut codec,
            "t2",
            "Bash",
            json!({ "command": "cat nope.txt" }),
            None,
        );
        let failed = ended(decode(
            &mut codec,
            json!({ "type": "user", "message": { "role": "user", "content": [
                { "type": "tool_result", "is_error": true, "tool_use_id": "t2",
                  "content": "Exit code 1\ncat: nope.txt: No such file or directory" }] },
              "parent_tool_use_id": null,
              "tool_use_result": "Error: Exit code 1\ncat: nope.txt: No such file or directory" }),
        ));
        assert_eq!(failed.0, ToolStatus::Failed);
        assert_eq!(
            failed.3.as_deref(),
            Some("Exit code 1\ncat: nope.txt: No such file or directory")
        );

        // Nothing printed: nothing kept, not the CLI's words for it either.
        uses(
            &mut codec,
            "t3",
            "Bash",
            json!({ "command": "touch x1" }),
            None,
        );
        let quiet = ended(decode(
            &mut codec,
            json!({ "type": "user", "message": { "content": [
                { "tool_use_id": "t3", "type": "tool_result",
                  "content": "(Bash completed with no output)", "is_error": false }] },
              "tool_use_result": { "stdout": "", "stderr": "", "noOutputExpected": true } }),
        ));
        assert_eq!(quiet.3, None);
        // A sub-agent's command has no structured result at all.
        uses(
            &mut codec,
            "t4",
            "Bash",
            json!({ "command": "ls" }),
            Some("a1"),
        );
        let inner = ended(decode(
            &mut codec,
            json!({ "type": "user", "parent_tool_use_id": "a1", "message": { "content": [
                { "tool_use_id": "t4", "type": "tool_result", "content": "a.txt",
                  "is_error": false }] } }),
        ));
        assert_eq!(inner.3.as_deref(), Some("a.txt"));
        uses(
            &mut codec,
            "t5",
            "Bash",
            json!({ "command": "touch x2" }),
            Some("a1"),
        );
        let inner = ended(decode(
            &mut codec,
            json!({ "type": "user", "parent_tool_use_id": "a1", "message": { "content": [
                { "tool_use_id": "t5", "type": "tool_result",
                  "content": "(Bash completed with no output)", "is_error": false }] } }),
        ));
        assert_eq!(inner.3, None);
    }

    #[test]
    fn only_output_a_person_would_look_at_is_kept() {
        let mut codec = codec();
        let mut answered = |name: &str, content: Value, is_error: bool| {
            uses(
                &mut codec,
                "t",
                name,
                json!({ "file_path": "/repo/wt/a.txt" }),
                None,
            );
            ended(decode(
                &mut codec,
                json!({ "type": "user", "message": { "content": [
                    { "tool_use_id": "t", "type": "tool_result", "content": content,
                      "is_error": is_error }] } }),
            ))
            .3
        };
        // The file itself, and "updated": no.
        assert_eq!(answered("Read", json!("1\tfoo\n2\tline two"), false), None);
        assert_eq!(
            answered("Edit", json!("The file a.txt has been updated"), false),
            None
        );
        assert_eq!(
            answered("Write", json!("File created successfully"), false),
            None
        );
        assert_eq!(
            answered("ExitPlanMode", json!("User has approved your plan"), false),
            None
        );
        // Why it failed: always.
        assert_eq!(
            answered("Edit", json!("String to replace not found"), true).as_deref(),
            Some("String to replace not found")
        );
        // Text blocks are joined; blocks that are not text say nothing.
        assert_eq!(
            answered(
                "Skill",
                json!([{ "type": "text", "text": "Launching" }, { "type": "text", "text": "skill" }]),
                false
            )
            .as_deref(),
            Some("Launching\nskill")
        );
        assert_eq!(
            answered(
                "ToolSearch",
                json!([{ "type": "tool_reference", "tool_name": "CronList" }]),
                false
            ),
            None
        );
        assert_eq!(answered("Grep", json!("  \n"), false), None);
        assert_eq!(answered("Grep", json!(7), false), None);
    }

    #[test]
    fn long_output_keeps_its_start_and_its_end() {
        assert_eq!(bounded_output("short\n").as_deref(), Some("short"));
        assert_eq!(bounded_output(" \n\n"), None);
        let exact = "x".repeat(MAX_OUTPUT_BYTES);
        assert_eq!(bounded_output(&exact).as_deref(), Some(exact.as_str()));

        let lines: Vec<String> = (1..=2000).map(|n| format!("line {n}")).collect();
        let kept = bounded_output(&lines.join("\n")).unwrap();
        assert!(kept.len() <= MAX_OUTPUT_BYTES + 64, "{}", kept.len());
        assert!(kept.starts_with("line 1\nline 2\n"));
        assert!(kept.ends_with("line 1999\nline 2000"));
        let gap = kept
            .lines()
            .find(|line| line.starts_with("[… "))
            .expect("a line that says what is missing");
        assert!(gap.ends_with(" lines not shown …]"), "{gap}");
        // Only whole lines are shown, and none is lost or shown twice.
        let shown = kept
            .lines()
            .filter(|line| line.starts_with("line "))
            .count();
        let missing: usize = gap
            .trim_start_matches("[… ")
            .split(' ')
            .next()
            .unwrap()
            .parse()
            .unwrap();
        assert_eq!(shown + missing, 2000);
        assert!(kept
            .lines()
            .all(|line| line.starts_with("[… ") || lines.iter().any(|whole| whole == line)));

        // One endless line, and characters of several bytes at the cuts.
        let kept = bounded_output(&"é".repeat(MAX_OUTPUT_BYTES)).unwrap();
        assert!(kept.len() <= MAX_OUTPUT_BYTES + 64);
        assert!(kept.contains(" bytes not shown …]"));
        assert!(kept.starts_with('é') && kept.ends_with('é'));
    }

    #[test]
    fn an_edit_ends_with_the_hunks_it_changed() {
        let mut codec = codec();
        uses(
            &mut codec,
            "t1",
            "Edit",
            json!({ "file_path": "/repo/wt/a.txt",
            "old_string": "foo", "new_string": "blue", "replace_all": false }),
            None,
        );
        let edited = ended(decode(
            &mut codec,
            json!({ "type": "user", "message": { "role": "user", "content": [
                { "tool_use_id": "t1", "type": "tool_result",
                  "content": "The file /repo/wt/a.txt has been updated successfully." }] },
              "parent_tool_use_id": null,
              "tool_use_result": { "filePath": "/repo/wt/a.txt", "oldString": "foo",
                "newString": "blue", "originalFile": "foo\nline two\n",
                "structuredPatch": [{ "oldStart": 1, "oldLines": 2, "newStart": 1, "newLines": 2,
                                      "lines": ["-foo", "+blue", " line two"] }],
                "userModified": false, "replaceAll": false } }),
        ));
        assert_eq!(
            edited,
            (
                ToolStatus::Done,
                Some(1),
                Some(1),
                None,
                Some(vec![hunk(1, 1, &["-foo", "+blue", " line two"])]),
                false
            )
        );

        // A new file: all of it was added.
        uses(
            &mut codec,
            "t2",
            "Write",
            json!({ "file_path": "/repo/wt/new.txt",
            "content": "one\ntwo\n" }),
            None,
        );
        let created = ended(decode(
            &mut codec,
            json!({ "type": "user", "message": { "content": [
                { "tool_use_id": "t2", "type": "tool_result",
                  "content": "File created successfully at: /repo/wt/new.txt" }] },
              "tool_use_result": { "type": "create", "filePath": "/repo/wt/new.txt",
                "content": "one\ntwo\n", "structuredPatch": [], "originalFile": null } }),
        ));
        assert_eq!(
            created,
            (
                ToolStatus::Done,
                Some(2),
                Some(0),
                None,
                Some(vec![hunk(0, 1, &["+one", "+two"])]),
                false
            )
        );

        // A failed edit changed nothing.
        uses(
            &mut codec,
            "t3",
            "Edit",
            json!({ "file_path": "/repo/wt/a.txt",
            "old_string": "nope", "new_string": "x" }),
            None,
        );
        let failed = ended(decode(
            &mut codec,
            json!({ "type": "user", "message": { "content": [
                { "tool_use_id": "t3", "type": "tool_result", "is_error": true,
                  "content": "String to replace not found in file." }] },
              "tool_use_result": "Error: String to replace not found in file." }),
        ));
        assert_eq!(
            failed,
            (
                ToolStatus::Failed,
                None,
                None,
                Some("String to replace not found in file.".into()),
                None,
                false
            )
        );
    }

    #[test]
    fn a_sub_agents_edit_is_worked_out_from_what_it_asked_for() {
        let mut codec = codec();
        // No structured result comes with a sub-agent's own calls.
        let result = |id: &str| {
            json!({ "type": "user", "parent_tool_use_id": "a1", "message": { "content": [
                { "tool_use_id": id, "type": "tool_result", "content": "updated" }] } })
        };
        uses(
            &mut codec,
            "t1",
            "Edit",
            json!({ "file_path": "/repo/wt/a.rs",
            "old_string": "fn a() {\n    one();\n    two();\n}",
            "new_string": "fn a() {\n    one();\n    three();\n    four();\n}" }),
            Some("a1"),
        );
        assert_eq!(
            ended(decode(&mut codec, result("t1"))),
            (
                ToolStatus::Done,
                Some(2),
                Some(1),
                None,
                Some(vec![hunk(
                    0,
                    0,
                    &[
                        " fn a() {",
                        "     one();",
                        "-    two();",
                        "+    three();",
                        "+    four();",
                        " }"
                    ]
                )]),
                false
            )
        );
        uses(
            &mut codec,
            "t2",
            "Write",
            json!({ "file_path": "/repo/wt/b.rs",
            "content": "one\ntwo\nthree\n" }),
            Some("a1"),
        );
        // Whether it replaced a file is not said: nothing is known removed.
        assert_eq!(
            ended(decode(&mut codec, result("t2"))),
            (
                ToolStatus::Done,
                Some(3),
                None,
                None,
                Some(vec![hunk(0, 1, &["+one", "+two", "+three"])]),
                false
            )
        );
        uses(
            &mut codec,
            "t3",
            "MultiEdit",
            json!({ "file_path": "/repo/wt/b.rs", "edits": [
            { "old_string": "a", "new_string": "b" },
            { "old_string": "c\nd", "new_string": "c" },
            { "old_string": 7 }] }),
            Some("a1"),
        );
        assert_eq!(
            ended(decode(&mut codec, result("t3"))),
            (
                ToolStatus::Done,
                Some(1),
                Some(2),
                None,
                Some(vec![hunk(0, 0, &["-a", "+b"]), hunk(0, 0, &[" c", "-d"])]),
                false
            )
        );
        // Nothing is left of a call once it has ended, and a result nobody
        // asked for is still the end of something.
        assert!(codec.open_tools.is_empty());
        assert_eq!(
            ended(decode(&mut codec, result("t9"))),
            (
                ToolStatus::Done,
                None,
                None,
                Some("updated".into()),
                None,
                false
            )
        );
    }

    #[test]
    fn a_diff_is_cut_to_fit_and_says_so() {
        let lines: Vec<String> = (0..MAX_DIFF_LINES * 2).map(|n| format!("+{n}")).collect();
        let hunks: Vec<Value> = lines
            .chunks(10)
            .map(|chunk| json!({ "oldStart": 1, "newStart": 1, "lines": chunk }))
            .collect();
        // Every line counts, shown or not.
        let patch = json!({ "structuredPatch": hunks });
        assert_eq!(
            line_counts(&patch),
            (Some((MAX_DIFF_LINES * 2) as u32), Some(0))
        );
        let (kept, truncated) = patch_hunks(&patch).unwrap();
        assert!(truncated);
        assert_eq!(kept.len(), MAX_DIFF_HUNKS);
        assert_eq!(
            kept.iter().map(|hunk| hunk.lines.len()).sum::<usize>(),
            MAX_DIFF_LINES
        );

        let wide = json!({ "structuredPatch": [{ "oldStart": 3, "newStart": 4,
            "lines": [format!("+{}", "w".repeat(MAX_DIFF_LINE_CHARS * 2)), " ok"] }] });
        let (kept, truncated) = patch_hunks(&wide).unwrap();
        assert!(truncated);
        assert_eq!(kept[0].lines[0].chars().count(), MAX_DIFF_LINE_CHARS);
        assert_eq!((kept[0].old_start, kept[0].new_start), (3, 4));

        let big = "x".repeat(MAX_DIFF_LINE_CHARS - 1);
        let many: Vec<String> = (0..MAX_DIFF_LINES).map(|_| format!("+{big}")).collect();
        let change = input_change("Write", &json!({ "content": many.join("\n") }), false).unwrap();
        assert!(change.truncated);
        assert_eq!(change.added, MAX_DIFF_LINES as u32);
        let bytes: usize = change
            .hunks
            .iter()
            .flat_map(|hunk| &hunk.lines)
            .map(String::len)
            .sum();
        assert!(bytes <= MAX_DIFF_BYTES + MAX_DIFF_LINE_CHARS, "{bytes}");

        // Whole and small: not cut.
        let small =
            json!({ "structuredPatch": [{ "oldStart": 1, "newStart": 1, "lines": ["+a"] }] });
        assert_eq!(
            patch_hunks(&small),
            Some((vec![hunk(1, 1, &["+a"])], false))
        );
        assert_eq!(patch_hunks(&json!({ "stdout": "hi" })), None);
        assert_eq!(patch_hunks(&json!({ "structuredPatch": [] })), None);
        assert_eq!(patch_hunks(&json!("Error: no")), None);
    }

    fn asks(codec: &mut ClaudeCodec, request_id: &str, request: Value) -> Update {
        let mut request = request;
        request["subtype"] = json!("can_use_tool");
        let mut updates = decode(
            codec,
            json!({ "type": "control_request", "request_id": request_id, "request": request }),
        );
        assert_eq!(updates.len(), 1, "{updates:?}");
        updates.remove(0)
    }

    #[test]
    fn a_permission_request_carries_what_is_asked() {
        let mut codec = codec();
        // An edit: the change, and the CLI's own word for it.
        let Update::Permission {
            call,
            description,
            detail,
            suggestions,
            ..
        } = asks(
            &mut codec,
            "r1",
            json!({ "tool_name": "Edit", "display_name": "Edit",
                "input": { "file_path": "/repo/wt/a.txt", "old_string": "foo",
                           "new_string": "blue", "replace_all": false },
                "description": "a.txt",
                "permission_suggestions": [
                    { "type": "setMode", "mode": "acceptEdits", "destination": "session" }],
                "tool_use_id": "toolu_01" }),
        )
        else {
            panic!("expected a permission request");
        };
        assert_eq!(call.target.as_deref(), Some("a.txt"));
        assert_eq!(description.as_deref(), Some("a.txt"));
        assert_eq!(
            detail,
            Some(PermissionDetail::Diff {
                path: "a.txt".into(),
                hunks: vec![hunk(0, 0, &["-foo", "+blue"])],
                truncated: false,
                notes: vec![],
            })
        );
        assert_eq!(
            suggestions,
            vec![PermissionSuggestion {
                id: "s0".into(),
                label: "Always allow edits in this chat".into()
            }]
        );

        let detail_of = |codec: &mut ClaudeCodec, tool: &str, input: Value| {
            let Update::Permission { detail, .. } =
                asks(codec, "r", json!({ "tool_name": tool, "input": input }))
            else {
                panic!("expected a permission request");
            };
            detail
        };
        assert_eq!(
            detail_of(
                &mut codec,
                "Write",
                json!({ "file_path": "/repo/wt/new.txt",
                "content": "one\ntwo\n" })
            ),
            Some(PermissionDetail::Content {
                path: "new.txt".into(),
                text: "one\ntwo\n".into(),
                truncated: false,
                notes: vec![],
            })
        );
        // A plan, as Markdown.
        assert_eq!(
            detail_of(
                &mut codec,
                "ExitPlanMode",
                json!({ "plan": "# Plan\n\n1. Do it\n",
                "planFilePath": "/home/me/.claude/plans/plan.md" })
            ),
            Some(PermissionDetail::Plan {
                text: "# Plan\n\n1. Do it\n".into(),
                truncated: false,
                notes: vec![],
            })
        );
        // A command is its own target, unless it is too long for one.
        assert_eq!(
            detail_of(&mut codec, "Bash", json!({ "command": "touch x1" })),
            None
        );
        let script = "echo line\n".repeat(MAX_TARGET_CHARS);
        let Some(PermissionDetail::Command {
            text, truncated, ..
        }) = detail_of(&mut codec, "Bash", json!({ "command": script }))
        else {
            panic!("expected the whole command");
        };
        assert!(truncated);
        assert_eq!(text.len(), MAX_COMMAND_BYTES);
        assert_eq!(
            detail_of(&mut codec, "Read", json!({ "file_path": "/etc/hosts" })),
            None
        );
        // Anything else: its input, readable.
        assert_eq!(
            detail_of(
                &mut codec,
                "mcp__gh__create_issue",
                json!({ "title": "Bug", "n": 1 })
            ),
            Some(PermissionDetail::Json {
                text: "{\n  \"n\": 1,\n  \"title\": \"Bug\"\n}".into(),
                truncated: false,
                notes: vec![],
            })
        );
        assert_eq!(detail_of(&mut codec, "EnterPlanMode", json!({})), None);

        // Each is cut to fit.
        let Some(PermissionDetail::Content {
            text, truncated, ..
        }) = detail_of(
            &mut codec,
            "Write",
            json!({ "file_path": "big", "content": "é".repeat(MAX_WRITE_BYTES) }),
        )
        else {
            panic!("expected the file's text");
        };
        assert!(truncated && text.len() <= MAX_WRITE_BYTES && text.ends_with('é'));
        let Some(PermissionDetail::Plan {
            text, truncated, ..
        }) = detail_of(
            &mut codec,
            "ExitPlanMode",
            json!({ "plan": "p".repeat(MAX_PLAN_BYTES + 1) }),
        )
        else {
            panic!("expected the plan");
        };
        assert!(truncated && text.len() == MAX_PLAN_BYTES);
        let Some(PermissionDetail::Json {
            text, truncated, ..
        }) = detail_of(
            &mut codec,
            "mcp__x__y",
            json!({ "blob": "j".repeat(MAX_JSON_BYTES) }),
        )
        else {
            panic!("expected the input");
        };
        assert!(truncated && text.len() == MAX_JSON_BYTES);
    }

    #[test]
    fn all_of_a_request_that_was_cut_can_be_had_until_it_is_answered() {
        let mut codec = codec();
        let mut all_of = |tool: &str, input: Value| {
            let cut = match asks(
                &mut codec,
                "r",
                json!({ "tool_name": tool, "input": input }),
            ) {
                Update::Permission { detail, .. } => detail.expect("a detail"),
                other => panic!("expected a permission request, not {other:?}"),
            };
            assert!(cut.truncated(), "{tool} was not cut");
            codec.whole_request("r", tool).expect("all of it")
        };
        let long = format!("{}rm -rf build", "echo line\n".repeat(4000));
        assert_eq!(
            all_of("Bash", json!({ "command": long })),
            PermissionDetail::Command {
                text: long.clone(),
                truncated: false,
                notes: vec![],
            }
        );
        assert_eq!(
            all_of("Write", json!({ "file_path": "big", "content": long })),
            PermissionDetail::Content {
                path: "big".into(),
                text: long.clone(),
                truncated: false,
                notes: vec![],
            }
        );
        assert_eq!(
            all_of("ExitPlanMode", json!({ "plan": long })),
            PermissionDetail::Plan {
                text: long.clone(),
                truncated: false,
                notes: vec![],
            }
        );
        let PermissionDetail::Json {
            text, truncated, ..
        } = all_of("mcp__x__y", json!({ "a": long }))
        else {
            panic!("expected the input");
        };
        assert!(!truncated && text.contains("rm -rf build"));
        // More hunks, more lines and longer lines than the transcript keeps.
        let edits: Vec<Value> = (0..MAX_DIFF_HUNKS + 5)
            .map(|at| {
                json!({ "old_string": format!("old {at}"),
                        "new_string": format!("{}{at}", "n".repeat(MAX_DIFF_LINE_CHARS)) })
            })
            .collect();
        let PermissionDetail::Diff {
            hunks, truncated, ..
        } = all_of("MultiEdit", json!({ "file_path": "a", "edits": edits }))
        else {
            panic!("expected a diff");
        };
        assert!(!truncated);
        assert_eq!(hunks.len(), MAX_DIFF_HUNKS + 5);
        assert!(hunks
            .iter()
            .enumerate()
            .all(|(at, hunk)| hunk.lines[1].ends_with(&format!("n{at}"))));
        // Too much to read at all still says so.
        assert!(all_of(
            "Bash",
            json!({ "command": "x".repeat(MAX_WHOLE_BYTES + 1) })
        )
        .truncated());

        codec.answer("r", PermissionDecision::Deny, None, None);
        assert_eq!(codec.whole_request("r", "Bash"), None);
    }

    #[test]
    fn always_allow_is_offered_for_this_chat_only_and_sent_back_that_way() {
        let mut codec = codec();
        // What the CLI proposed for `touch x1`.
        let request = json!({ "tool_name": "Bash", "display_name": "Bash",
            "input": { "command": "touch x1", "description": "Create file x1" },
            "description": "Create file x1",
            "permission_suggestions": [
                { "type": "addRules", "rules": [{ "toolName": "Bash", "ruleContent": "touch x1 *" }],
                  "behavior": "allow", "destination": "localSettings" },
                { "type": "addDirectories", "directories": ["/repo/wt"], "destination": "session" },
                { "type": "setMode", "mode": "acceptEdits", "destination": "session" },
                { "type": "setMode", "mode": "bypassPermissions", "destination": "session" },
                { "type": "setMode", "mode": "dontAsk", "destination": "session" },
                { "type": "setMode", "mode": "plan", "destination": "session" },
                { "type": "addRules", "rules": [{ "toolName": "Bash" }], "behavior": "deny",
                  "destination": "session" },
                { "type": "something_new" }],
            "blocked_path": "/repo/wt/x1", "tool_use_id": "toolu_01" });
        let Update::Permission {
            description,
            suggestions,
            ..
        } = asks(&mut codec, "r1", request.clone())
        else {
            panic!("expected a permission request");
        };
        assert_eq!(description.as_deref(), Some("Create file x1"));
        let offered: Vec<(&str, &str)> = suggestions
            .iter()
            .map(|one| (one.id.as_str(), one.label.as_str()))
            .collect();
        assert_eq!(
            offered,
            vec![
                ("s0", "Always allow `touch x1 *` in this chat"),
                ("s1", "Always allow access to `/repo/wt` in this chat"),
                ("s2", "Always allow edits in this chat"),
            ]
        );

        let answer = |codec: &mut ClaudeCodec, id: &str, suggestion: Option<&str>| -> Value {
            let line = codec
                .answer(id, PermissionDecision::Allow, None, suggestion)
                .unwrap();
            serde_json::from_str::<Value>(&line).unwrap()["response"]["response"].clone()
        };
        // The rule goes back as the CLI gave it, but for this conversation:
        // nothing is written to a settings file.
        assert_eq!(
            answer(&mut codec, "r1", Some("s0")),
            json!({ "behavior": "allow",
                "updatedInput": { "command": "touch x1", "description": "Create file x1" },
                "updatedPermissions": [{ "type": "addRules", "behavior": "allow",
                    "rules": [{ "toolName": "Bash", "ruleContent": "touch x1 *" }],
                    "destination": "session" }] })
        );
        asks(&mut codec, "r2", request.clone());
        assert_eq!(
            answer(&mut codec, "r2", Some("s2"))["updatedPermissions"],
            json!([{ "type": "setMode", "mode": "acceptEdits", "destination": "session" }])
        );
        // Without one, and with one that was never offered: allowed once.
        asks(&mut codec, "r3", request.clone());
        assert!(answer(&mut codec, "r3", None)
            .get("updatedPermissions")
            .is_none());
        asks(&mut codec, "r4", request.clone());
        assert!(answer(&mut codec, "r4", Some("s3"))
            .get("updatedPermissions")
            .is_none());
        // A denial never carries one.
        asks(&mut codec, "r5", request.clone());
        let deny = codec
            .answer("r5", PermissionDecision::Deny, None, Some("s0"))
            .unwrap();
        assert!(!deny.contains("updatedPermissions"), "{deny}");
        // Nothing is kept of a request once it is answered or withdrawn.
        asks(&mut codec, "r6", request);
        decode(
            &mut codec,
            json!({ "type": "control_cancel_request", "request_id": "r6" }),
        );
        assert!(codec.permission_inputs.is_empty());
        assert!(codec.permission_suggestions.is_empty());
    }

    #[test]
    fn rules_are_worded_by_tool() {
        let label = |rules: Value| rules_label(&rules);
        assert_eq!(
            label(json!([{ "toolName": "WebFetch", "ruleContent": "domain:example.com" }]))
                .as_deref(),
            Some("Always allow WebFetch `domain:example.com` in this chat")
        );
        assert_eq!(
            label(json!([{ "toolName": "Edit" }, { "toolName": "Bash", "ruleContent": "ls *" }]))
                .as_deref(),
            Some("Always allow Edit, `ls *` in this chat")
        );
        assert_eq!(label(json!([])), None);
        assert_eq!(label(json!([{ "ruleContent": "ls" }])), None);
        assert_eq!(label(json!("Bash")), None);
    }

    #[test]
    fn edits_report_added_and_removed_lines() {
        let patch = json!({ "structuredPatch": [
            { "lines": [" one", "-two", "+three", "+four"] },
            { "lines": ["-five"] },
        ] });
        assert_eq!(line_counts(&patch), (Some(2), Some(2)));
        let created = json!({ "type": "create", "content": "a\nb\n", "structuredPatch": [] });
        assert_eq!(line_counts(&created), (Some(2), Some(0)));
        assert_eq!(line_counts(&json!({ "stdout": "hi" })), (None, None));
        assert_eq!(line_counts(&json!("Error: no")), (None, None));
    }

    #[test]
    fn a_refused_tool_is_denied_and_a_broken_one_failed() {
        let mut codec = codec();
        let result = |meta: Value| {
            json!({ "type": "user", "parent_tool_use_id": null,
                "message": { "content": [{ "type": "tool_result", "tool_use_id": "t1",
                                           "is_error": true, "content": "no" }] },
                "tool_result_meta": meta })
        };
        let denied = decode(
            &mut codec,
            result(json!([{ "id": "t1", "permission_decision": { "decision": "reject" } }])),
        );
        assert!(matches!(
            denied[0],
            Update::ToolEnd {
                status: ToolStatus::Denied,
                ..
            }
        ));
        // Interrupted while it was running: it ran, in part at least.
        let stopped = decode(
            &mut codec,
            result(json!([{ "id": "t1", "non_execution_kind": "user-rejected",
                            "call_ended": "stopped_during_run" }])),
        );
        assert!(matches!(
            stopped[0],
            Update::ToolEnd {
                status: ToolStatus::Failed,
                ..
            }
        ));
        let failed = decode(&mut codec, result(Value::Null));
        assert!(matches!(
            failed[0],
            Update::ToolEnd {
                status: ToolStatus::Failed,
                ..
            }
        ));
    }

    #[test]
    fn a_permission_request_is_answered_with_its_own_input() {
        let mut codec = codec();
        let updates = decode(
            &mut codec,
            json!({ "type": "control_request", "request_id": "r1", "request": {
                "subtype": "can_use_tool", "tool_name": "Bash",
                "input": { "command": "npm install", "description": "Install" } } }),
        );
        assert_eq!(
            updates,
            vec![Update::Permission {
                request_id: "r1".into(),
                call: ToolCall {
                    tool: "Bash".into(),
                    kind: ToolKind::Command,
                    target: Some("npm install".into()),
                    description: Some("Install".into()),
                    summary: None,
                },
                description: None,
                detail: None,
                suggestions: vec![],
            }]
        );
        let allow: Value = serde_json::from_str(
            &codec
                .answer("r1", PermissionDecision::Allow, None, None)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(allow["type"], "control_response");
        assert_eq!(allow["response"]["request_id"], "r1");
        assert_eq!(allow["response"]["response"]["behavior"], "allow");
        assert_eq!(
            allow["response"]["response"]["updatedInput"]["command"],
            "npm install"
        );
        // It can be answered once.
        assert_eq!(
            codec.answer("r1", PermissionDecision::Deny, None, None),
            None
        );
    }

    #[test]
    fn a_denial_carries_a_reason() {
        let mut codec = codec();
        decode(
            &mut codec,
            json!({ "type": "control_request", "request_id": "r2", "request": {
                "subtype": "can_use_tool", "tool_name": "Write", "input": {} } }),
        );
        let deny: Value = serde_json::from_str(
            &codec
                .answer("r2", PermissionDecision::Deny, Some("not now"), None)
                .unwrap(),
        )
        .unwrap();
        assert_eq!(deny["response"]["response"]["behavior"], "deny");
        assert_eq!(deny["response"]["response"]["message"], "not now");
    }

    #[test]
    fn other_requests_from_the_cli_are_refused_not_left_hanging() {
        let mut codec = codec();
        let updates = decode(
            &mut codec,
            json!({ "type": "control_request", "request_id": "r9",
                    "request": { "subtype": "something_new" } }),
        );
        let [Update::Send(line), told] = updates.as_slice() else {
            panic!("expected a reply and a notice, got {updates:?}");
        };
        let reply: Value = serde_json::from_str(line).unwrap();
        assert_eq!(reply["response"]["subtype"], "error");
        assert_eq!(reply["response"]["request_id"], "r9");
        // The person is told, once for each kind of request (`once`).
        assert_eq!(
            *told,
            notice(
                "The agent asked the app for something it cannot do here \
                 (`something_new`). The request was refused.",
                NoticeLevel::Warning,
                true
            )
        );
        // Whatever the request calls itself, only a plain name is repeated.
        let updates = decode(
            &mut codec,
            json!({ "type": "control_request", "request_id": "r10",
                    "request": { "subtype": "<script>\nalert(1)" } }),
        );
        assert!(
            matches!(&updates[..], [Update::Send(_), Update::Notice { text, .. }]
                if text.contains("(`scriptalert1`)")),
            "{updates:?}"
        );
    }

    #[test]
    fn the_cli_is_asked_for_its_slash_commands_and_only_they_are_kept() {
        let mut codec = codec();
        let [hello, _] = codec.hello().try_into().unwrap();
        let hello: Value = serde_json::from_str(&hello).unwrap();
        assert_eq!(hello["type"], "control_request");
        assert_eq!(hello["request"]["subtype"], "initialize");

        let answer = json!({ "type": "control_response", "response": {
            "subtype": "success", "request_id": hello["request_id"], "response": {
                "account": { "email": "must never be kept" },
                "commands": [
                    { "name": "compact", "description": "Free up context\n\nby  summarizing",
                      "argumentHint": "<optional instructions>", "builtin": true },
                    { "name": "clear", "description": "Start over", "argumentHint": "",
                      "aliases": ["reset", "new", 7] },
                    { "name": "__remote-workflow", "description": "internal" },
                    { "name": "two words", "description": "not a name" },
                    { "name": "compact", "description": "said twice" },
                    { "description": "no name" },
                    "not an object",
                ] } } });
        assert_eq!(
            decode(&mut codec, answer),
            vec![Update::Commands(vec![
                ChatCommand {
                    name: "compact".into(),
                    description: "Free up context by summarizing".into(),
                    argument_hint: Some("<optional instructions>".into()),
                    aliases: vec![],
                },
                ChatCommand {
                    name: "clear".into(),
                    description: "Start over".into(),
                    argument_hint: None,
                    aliases: vec!["reset".into(), "new".into()],
                },
            ])]
        );

        // The whole list again, when it changes.
        let changed = json!({ "type": "system", "subtype": "commands_changed",
            "commands": [{ "name": "ship", "description": "Ship it" }] });
        let [Update::Commands(list)] = &decode(&mut codec, changed)[..] else {
            panic!("expected the new list");
        };
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "ship");

        // An answer without a list, and one that refuses, change nothing.
        let empty = json!({ "type": "control_response", "response": {
            "subtype": "success", "request_id": "hello-1", "response": {} } });
        assert_eq!(decode(&mut codec, empty), vec![]);
        let refused = json!({ "type": "control_response", "response": {
            "subtype": "error", "request_id": "hello-1", "error": "no" } });
        assert_eq!(decode(&mut codec, refused), vec![]);
    }

    /// What a `result` line decodes to, without the question about the
    /// context that follows every one.
    fn turn_ended(codec: &mut ClaudeCodec, value: Value) -> Vec<Update> {
        let mut updates = decode(codec, value);
        let Some(Update::Send(asked)) = updates.pop() else {
            panic!("expected a request after the turn's end, got {updates:?}");
        };
        let asked: Value = serde_json::from_str(&asked).unwrap();
        assert_eq!(asked["type"], "control_request");
        assert_eq!(asked["request"], json!({ "subtype": "get_context_usage" }));
        assert!(asked["request_id"]
            .as_str()
            .unwrap()
            .starts_with("context-"));
        updates
    }

    #[test]
    fn a_result_ends_the_turn_with_cost_and_any_error() {
        let mut codec = codec();
        assert_eq!(
            turn_ended(
                &mut codec,
                json!({ "type": "result", "subtype": "success", "is_error": false,
                        "result": "Done", "duration_ms": 1200, "total_cost_usd": 0.25,
                        "credential_expires_at": "never read" }),
            ),
            vec![Update::TurnEnd {
                ok: true,
                error: None,
                duration_ms: Some(1200),
                cost_usd: Some(0.25),
                origin: None,
                num_turns: None,
                output_tokens: None,
                turn_cost_usd: None,
            }]
        );
        assert_eq!(
            turn_ended(
                &mut codec,
                json!({ "type": "result", "subtype": "error_during_execution",
                        "is_error": true }),
            ),
            vec![Update::TurnEnd {
                ok: false,
                error: Some("error_during_execution".into()),
                duration_ms: None,
                cost_usd: None,
                origin: None,
                num_turns: None,
                output_tokens: None,
                turn_cost_usd: None,
            }]
        );
        // A turn the CLI started by itself says what woke it.
        let woken = turn_ended(
            &mut codec,
            json!({ "type": "result", "subtype": "success", "is_error": false,
                    "origin": { "kind": "task-notification", "producer": "session-task",
                                "runId": "r1" } }),
        );
        assert!(
            matches!(&woken[..], [Update::TurnEnd { origin: Some(origin), .. }]
                if origin == "task-notification"),
            "{woken:?}"
        );
        let user = turn_ended(
            &mut codec,
            json!({ "type": "result", "subtype": "success", "is_error": false, "origin": null }),
        );
        assert!(
            matches!(&user[..], [Update::TurnEnd { origin: None, .. }]),
            "{user:?}"
        );
    }

    #[test]
    fn a_request_to_the_model_says_a_turn_is_running() {
        let mut codec = codec();
        assert_eq!(
            decode(
                &mut codec,
                json!({ "type": "system", "subtype": "status", "status": "requesting",
                        "session_id": "s1" }),
            ),
            vec![Update::TurnStart]
        );
        // Not the other status lines, and not `init`: it can come with no turn.
        let quiet = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "status", "status": null,
                    "permissionMode": "plan" }),
        );
        assert_eq!(quiet, vec![Update::Mode(ChatMode::Plan)]);
        let init = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "init", "session_id": "s1", "model": "m" }),
        );
        assert!(!init.contains(&Update::TurnStart), "{init:?}");
    }

    /// A worktree is for a sub-agent to work in when a sub-agent is given
    /// one of its own, and when a sub-agent makes one itself.
    #[test]
    fn a_worktree_call_says_whether_it_is_for_a_sub_agent() {
        let mut codec = codec();
        let mut for_subagent = |parent: Value, name: &str, input: Value| {
            let updates = decode(
                &mut codec,
                json!({ "type": "assistant", "parent_tool_use_id": parent, "message": { "content": [
                    { "type": "tool_use", "id": uuid::Uuid::new_v4().to_string(),
                      "name": name, "input": input }] } }),
            );
            match &updates[0] {
                Update::MakesWorktree { for_subagent, .. } => *for_subagent,
                other => panic!("{other:?}"),
            }
        };
        let add = json!({ "command": "git worktree add ../fix -b fix" });
        assert!(!for_subagent(Value::Null, "Bash", add.clone()));
        assert!(!for_subagent(
            Value::Null,
            "EnterWorktree",
            json!({ "name": "fix" })
        ));
        assert!(for_subagent(
            Value::Null,
            "Agent",
            json!({ "isolation": "worktree" })
        ));
        assert!(for_subagent(
            Value::Null,
            "Task",
            json!({ "isolation": "worktree" })
        ));
        assert!(for_subagent(json!("a1"), "Bash", add));
    }

    #[test]
    fn calls_that_create_a_worktree_say_so() {
        let mut codec = codec();
        let mut call = |name: &str, input: Value| {
            let updates = decode(
                &mut codec,
                json!({ "type": "assistant", "parent_tool_use_id": null, "message": { "content": [
                    { "type": "tool_use", "id": uuid::Uuid::new_v4().to_string(),
                      "name": name, "input": input }] } }),
            );
            // Said before the call itself, which is still reported as usual.
            // With it: where the worktree's name is to be found, if anywhere.
            match &updates[0] {
                Update::MakesWorktree { names, .. } => {
                    assert_eq!(updates.len(), 2);
                    Some(names.clone())
                }
                _ => {
                    assert_eq!(updates.len(), 1);
                    None
                }
            }
        };
        let named = |text: &str| Some(Some(text.to_string()));

        assert_eq!(
            call("EnterWorktree", json!({ "name": "fix" })),
            named("fix")
        );
        assert_eq!(call("EnterWorktree", json!({})), Some(None));
        assert_eq!(
            call(
                "Agent",
                json!({ "subagent_type": "general-purpose", "isolation": "worktree" })
            ),
            Some(None)
        );
        let command = "git worktree add ../fix -b fix";
        assert_eq!(call("Bash", json!({ "command": command })), named(command));
        let command = "cd .. &&  /usr/bin/git -C repo worktree  add ../fix";
        assert_eq!(call("Bash", json!({ "command": command })), named(command));

        assert_eq!(call("Agent", json!({ "subagent_type": "Explore" })), None);
        assert_eq!(
            call("Bash", json!({ "command": "git worktree list" })),
            None
        );
        assert_eq!(
            call("Bash", json!({ "command": "echo worktree add" })),
            None
        );
        assert_eq!(
            call("Read", json!({ "file_path": "/w/git worktree add" })),
            None
        );
    }

    #[test]
    fn sub_agents_and_their_tool_calls_are_told_apart() {
        let mut codec = codec();
        let started = decode(
            &mut codec,
            json!({ "type": "assistant", "parent_tool_use_id": null, "message": { "content": [
                { "type": "tool_use", "id": "a1", "name": "Agent",
                  "input": { "subagent_type": "Explore", "description": "List files",
                             "prompt": "List every file under src" } }] } }),
        );
        assert_eq!(
            started,
            vec![Update::Subagent {
                key: "a1".into(),
                name: "Explore".into(),
                description: Some("List files".into()),
                prompt: Some("List every file under src".into()),
                background: false,
                parent: None,
            }]
        );
        let inner = decode(
            &mut codec,
            json!({ "type": "assistant", "parent_tool_use_id": "a1", "message": { "content": [
                { "type": "text", "text": "the sub-agent thinking aloud" },
                { "type": "tool_use", "id": "t7", "name": "Bash",
                  "input": { "command": "ls" } }] } }),
        );
        assert!(matches!(
            inner.as_slice(),
            [Update::SubagentText { parent: said_by, text }, Update::Tool { parent: Some(parent), .. }]
                if said_by == "a1" && text == "the sub-agent thinking aloud" && parent == "a1"
        ));
        // Text under a call that is not a sub-agent is nobody's.
        let stray = decode(
            &mut codec,
            json!({ "type": "assistant", "parent_tool_use_id": "t7", "message": { "content": [
                { "type": "text", "text": "not a sub-agent" }] } }),
        );
        assert_eq!(stray, vec![]);
        // Sent to the background: not finished until the notification.
        let launched = decode(
            &mut codec,
            json!({ "type": "user", "parent_tool_use_id": null,
                "message": { "content": [{ "type": "tool_result", "tool_use_id": "a1" }] },
                "tool_use_result": { "status": "async_launched" } }),
        );
        assert_eq!(
            launched,
            vec![Update::SubagentProgress {
                key: "a1".into(),
                progress: SubagentProgress {
                    background: Some(true),
                    ..SubagentProgress::default()
                },
            }]
        );
        let finished = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "task_notification",
                    "tool_use_id": "a1", "status": "completed" }),
        );
        assert!(
            matches!(
                &finished[..],
                [
                    Update::SubagentProgress { .. },
                    Update::ToolEnd {
                        status: ToolStatus::Done,
                        ..
                    }
                ]
            ),
            "{finished:?}"
        );
    }

    fn notice(text: &str, level: NoticeLevel, once: bool) -> Update {
        Update::Notice {
            text: text.to_string(),
            level,
            once,
        }
    }

    #[test]
    fn what_the_harness_tells_the_person_becomes_a_notice() {
        let mut codec = codec();
        let said = json!({ "type": "system", "subtype": "informational",
            "content": "Stop says: All tests pass.\n", "level": "notice" });
        assert_eq!(
            decode(&mut codec, said),
            vec![notice(
                "Stop says: All tests pass.",
                NoticeLevel::Info,
                false
            )]
        );
        // A prompt that a hook blocked.
        let blocked = json!({ "type": "system", "subtype": "informational",
            "content": "UserPromptSubmit operation blocked by hook:\nNot today",
            "level": "warning", "prevent_continuation": true });
        assert_eq!(
            decode(&mut codec, blocked),
            vec![notice(
                "UserPromptSubmit operation blocked by hook:\nNot today",
                NoticeLevel::Warning,
                false
            )]
        );
        let compacted = json!({ "type": "system", "subtype": "compact_boundary",
            "compact_metadata": { "trigger": "auto" } });
        assert!(matches!(
            decode(&mut codec, compacted)[..],
            [Update::Notice { once: false, .. }]
        ));
        // Nothing to say, or not text: no notice.
        for content in [json!(""), json!("  \n"), json!(null), json!({ "a": 1 })] {
            let line = json!({ "type": "system", "subtype": "informational", "content": content });
            assert_eq!(decode(&mut codec, line), vec![]);
        }
        let long = json!({ "type": "system", "subtype": "informational",
            "content": "x".repeat(MAX_NOTICE_CHARS * 2) });
        let Update::Notice { text, .. } = &decode(&mut codec, long)[0] else {
            panic!("a long notice is still a notice");
        };
        assert_eq!(text.chars().count(), MAX_NOTICE_CHARS);
    }

    #[test]
    fn only_a_start_hooks_message_for_the_person_is_read() {
        let mut codec = codec();
        let hook = |output: &str| {
            json!({ "type": "system", "subtype": "hook_response", "hook_event": "SessionStart",
                "output": output, "stdout": output, "stderr": "", "exit_code": 0 })
        };
        // The JSON object first, then context for the agent, as SageOx prints it.
        let line = hook("{\"systemMessage\":\"Recorded.\\nShared with your team.\"}\n<prime>\nsecret context\n</prime>");
        assert_eq!(
            decode(&mut codec, line),
            vec![notice(
                "Recorded.\nShared with your team.",
                NoticeLevel::Info,
                true
            )]
        );
        // The same message again through the CLI's own line is not a second notice.
        let echo = json!({ "type": "system", "subtype": "informational",
            "content": "SessionStart says: Recorded.\nShared with your team.", "level": "notice" });
        assert_eq!(decode(&mut codec, echo), vec![]);

        // Context only, plain text, other fields, broken JSON: nothing is shown.
        for output in [
            "{\"hookSpecificOutput\":{\"additionalContext\":\"secret\"}}",
            "plain text for the agent",
            "{\"systemMessage\":7}",
            "{\"systemMessage\":\"cut off",
            "[\"systemMessage\"]",
            "",
        ] {
            assert_eq!(decode(&mut codec, hook(output)), vec![], "{output}");
        }
        assert_eq!(
            decode(
                &mut codec,
                json!({ "type": "system", "subtype": "hook_started" })
            ),
            vec![]
        );
    }

    #[test]
    fn lines_that_are_not_messages_are_malformed_and_unknown_ones_ignored() {
        let mut codec = codec();
        assert_eq!(codec.decode("not json"), vec![Update::Malformed]);
        assert_eq!(codec.decode("{\"type\":\"assist"), vec![Update::Malformed]);
        assert_eq!(codec.decode("[1, 2]"), vec![Update::Malformed]);
        assert_eq!(codec.decode("{\"no_type\": 1}"), vec![Update::Malformed]);
        assert_eq!(codec.decode(""), vec![]);
        assert_eq!(codec.decode("{\"type\":\"mystery\"}"), vec![]);
        // Known types with the wrong shape inside do nothing.
        assert_eq!(codec.decode("{\"type\":\"assistant\"}"), vec![]);
        assert_eq!(
            codec.decode("{\"type\":\"user\",\"message\":{\"content\":\"hi\"}}"),
            vec![]
        );
        assert_eq!(
            codec.decode("{\"type\":\"stream_event\",\"event\":7}"),
            vec![]
        );
    }

    // The lines below are as Claude Code 2.1.352 printed them, cut short.

    #[test]
    fn the_agent_may_ask_questions_unless_the_tool_is_switched_off() {
        let off = chat_args(false);
        let at = off.iter().position(|arg| arg == "--disallowed-tools");
        assert_eq!(off[at.unwrap() + 1], "AskUserQuestion");
        assert!(!chat_args(true).iter().any(|arg| arg.contains("AskUser")));
        // The chat view has a card that answers them.
        assert_eq!(ClaudeAdapter.args(), chat_args(true));
    }

    #[test]
    fn a_question_is_read_and_answered_by_its_text() {
        let mut codec = codec();
        let asked = json!({ "type": "control_request",
            "request_id": "556d9b10", "request": { "subtype": "can_use_tool",
            "tool_name": "AskUserQuestion", "display_name": "AskUserQuestion",
            "input": { "questions": [
                { "question": "Which colour should I use when replacing 'foo' in a.txt?",
                  "header": "Colour", "options": [
                    { "label": "red", "description": "Replace foo with red" },
                    { "label": "blue", "description": "Replace foo with blue" }],
                  "multiSelect": false },
                { "question": "Which toppings?", "header": "", "options": [
                    { "label": "ham" }, { "description": "no label" }, { "label": "cheese" }],
                  "multiSelect": true },
                { "question": "Which toppings?", "options": [] },
                { "header": "no text" }] },
            "tool_use_id": "toolu_01", "requires_user_interaction": true } });
        let updates = decode(&mut codec, asked);
        let [Update::Question {
            request_id,
            questions,
        }] = &updates[..]
        else {
            panic!("expected a question, got {updates:?}");
        };
        assert_eq!(request_id, "556d9b10");
        assert_eq!(
            *questions,
            vec![
                ChatQuestion {
                    question: "Which colour should I use when replacing 'foo' in a.txt?".into(),
                    header: Some("Colour".into()),
                    options: vec![
                        QuestionOption {
                            label: "red".into(),
                            description: Some("Replace foo with red".into()),
                        },
                        QuestionOption {
                            label: "blue".into(),
                            description: Some("Replace foo with blue".into()),
                        },
                    ],
                    multi_select: false,
                },
                ChatQuestion {
                    question: "Which toppings?".into(),
                    header: None,
                    options: vec![
                        QuestionOption {
                            label: "ham".into(),
                            description: None,
                        },
                        QuestionOption {
                            label: "cheese".into(),
                            description: None,
                        },
                    ],
                    multi_select: true,
                },
            ]
        );

        // It is no permission request.
        assert_eq!(
            codec.answer("556d9b10", PermissionDecision::Allow, None, None),
            None
        );
        // Nor a tool row: the question is what is shown.
        let call = json!({ "type": "assistant", "parent_tool_use_id": null,
            "message": { "content": [{ "type": "tool_use", "id": "toolu_01",
                "name": "AskUserQuestion", "input": { "questions": [
                    { "question": "Which toppings?", "options": [] }] } }] } });
        assert_eq!(decode(&mut codec, call), vec![]);
        let given = [vec!["blue".to_string()], vec!["ham".to_string()]];
        let line = codec.answer_question("556d9b10", Some(&given)).unwrap();
        let line: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(line["response"]["request_id"], "556d9b10");
        let response = &line["response"]["response"];
        assert_eq!(response["behavior"], "allow");
        // The call's own input goes back whole, with the answers added: one
        // label as a string, and a list where several may be chosen.
        assert_eq!(
            response["updatedInput"]["questions"]
                .as_array()
                .unwrap()
                .len(),
            4
        );
        assert_eq!(
            response["updatedInput"]["answers"],
            json!({ "Which colour should I use when replacing 'foo' in a.txt?": "blue",
                    "Which toppings?": ["ham"] })
        );
        // Answered once.
        assert_eq!(codec.answer_question("556d9b10", Some(&given)), None);
    }

    #[test]
    fn a_dismissed_or_withdrawn_question_is_not_answered() {
        let mut codec = codec();
        let ask = |id: &str| {
            json!({ "type": "control_request", "request_id": id,
            "request": { "subtype": "can_use_tool", "tool_name": "AskUserQuestion",
                "input": { "questions": [{ "question": "Go on?", "options": [] }] } } })
        };
        decode(&mut codec, ask("q1"));
        let line: Value =
            serde_json::from_str(&codec.answer_question("q1", None).unwrap()).unwrap();
        assert_eq!(line["response"]["response"]["behavior"], "deny");
        assert!(line["response"]["response"]["message"].is_string());

        decode(&mut codec, ask("q2"));
        let withdrawn = json!({ "type": "control_cancel_request", "request_id": "q2" });
        assert_eq!(
            decode(&mut codec, withdrawn),
            vec![Update::PermissionCancelled {
                request_id: "q2".into()
            }]
        );
        assert_eq!(codec.answer_question("q2", None), None);

        // A call of that name with nothing to ask is a request like any other.
        let empty = json!({ "type": "control_request", "request_id": "q3",
            "request": { "subtype": "can_use_tool", "tool_name": "AskUserQuestion",
                "input": { "questions": [] } } });
        assert!(matches!(
            &decode(&mut codec, empty)[..],
            [Update::Permission { .. }]
        ));
    }

    #[test]
    fn a_sub_agents_progress_and_report_are_read_from_its_task_lines() {
        let mut codec = codec();
        decode(
            &mut codec,
            json!({ "type": "assistant", "parent_tool_use_id": null, "message": { "content": [
                { "type": "tool_use", "id": "toolu_0169", "name": "Agent", "input": {
                    "subagent_type": "Explore", "description": "List files",
                    "prompt": "List the files" } }] } }),
        );
        let started = json!({ "type": "system", "subtype": "task_started",
            "task_id": "a52f", "run_id": "0myb", "tool_use_id": "toolu_0169",
            "description": "List files in working directory", "subagent_type": "Explore",
            "is_backgrounded": false, "spawn_depth": 1, "task_type": "local_agent",
            "prompt": "List the files", "accepts_messages": true });
        assert_eq!(
            decode(&mut codec, started),
            vec![Update::SubagentProgress {
                key: "toolu_0169".into(),
                progress: SubagentProgress {
                    background: Some(false),
                    started: true,
                    ..SubagentProgress::default()
                },
            }]
        );
        let progress = json!({ "type": "system", "subtype": "task_progress",
            "task_id": "a52f", "tool_use_id": "toolu_0169",
            "description": "Running List directory contents non-recursively",
            "subagent_type": "Explore",
            "usage": { "total_tokens": 10250, "tool_uses": 1, "duration_ms": 982 },
            "last_tool_name": "Bash" });
        assert_eq!(
            decode(&mut codec, progress),
            vec![Update::SubagentProgress {
                key: "toolu_0169".into(),
                progress: SubagentProgress {
                    activity: Some("Running List directory contents non-recursively".into()),
                    tool_uses: Some(1),
                    tokens: Some(10250),
                    duration_ms: Some(982),
                    ..SubagentProgress::default()
                },
            }]
        );
        // Says nothing we show.
        let updated = json!({ "type": "system", "subtype": "task_updated", "task_id": "a52f",
            "patch": { "status": "completed", "end_time": 1798699945004u64 } });
        assert_eq!(decode(&mut codec, updated), vec![]);

        let notified = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "task_notification", "task_id": "a52f",
                "tool_use_id": "toolu_0169", "status": "completed",
                "output_file": "/never/read",
                "summary": "The directory contains one entry:\n\n- `a.txt` (file)",
                "usage": { "total_tokens": 10593, "tool_uses": 1, "duration_ms": 2169 } }),
        );
        assert!(
            matches!(&notified[..], [
                Update::SubagentProgress { progress, .. },
                Update::ToolEnd { status: ToolStatus::Done, .. },
            ] if progress.result.as_deref()
                    == Some("The directory contains one entry:\n\n- `a.txt` (file)")
                && progress.tokens == Some(10593)),
            "{notified:?}"
        );
        // The call's result has the report again, and wrapped in a note to
        // the agent in its text block: the plain one is taken.
        let result = decode(
            &mut codec,
            json!({ "type": "user", "parent_tool_use_id": null, "message": { "content": [
                { "tool_use_id": "toolu_0169", "type": "tool_result", "content": [
                    { "type": "text", "text": "[Subagent hand-back] The text below is…" }] }] },
                "tool_use_result": { "status": "completed", "agentId": "a52f",
                    "agentType": "Explore", "content": [{ "type": "text",
                        "text": "The directory contains one entry:\n\n- `a.txt` (file)" }],
                    "totalDurationMs": 2170, "totalTokens": 10593, "totalToolUseCount": 1 } }),
        );
        assert!(
            matches!(&result[..], [
                Update::SubagentProgress { progress, .. },
                Update::ToolEnd { status: ToolStatus::Done, output: None, .. },
            ] if progress.result.as_deref()
                    == Some("The directory contains one entry:\n\n- `a.txt` (file)")
                && progress.duration_ms == Some(2170)
                && progress.tool_uses == Some(1)),
            "{result:?}"
        );
        // A task that is neither a sub-agent nor a command we know.
        let stray = json!({ "type": "system", "subtype": "task_notification",
            "tool_use_id": "toolu_other", "status": "completed", "summary": "x" });
        assert_eq!(decode(&mut codec, stray), vec![]);
    }

    /// Lines recorded from Claude Code 2.1.352, shortened.
    #[test]
    fn a_report_that_was_handed_back_is_read_and_not_the_note_about_it() {
        const NOTE: &str = "This agent's report was delivered to you as a message from \"ab8e\" \
                            (its SubagentHandback call). Read it there; it is not repeated here.\n";
        let mut codec = codec();
        for id in ["toolu_b", "toolu_f", "toolu_s"] {
            uses(
                &mut codec,
                id,
                "Agent",
                json!({ "description": "Read b", "prompt": "Read b.txt" }),
                None,
            );
        }
        // Its last words, and no "Used SubagentHandback".
        let said = decode(
            &mut codec,
            json!({ "type": "assistant", "parent_tool_use_id": "toolu_b", "message": { "content": [
                { "type": "tool_use", "id": "toolu_h", "name": "SubagentHandback",
                  "input": { "message": "It says:\n\nbeta\n" } }] } }),
        );
        assert_eq!(
            said,
            vec![Update::SubagentText {
                parent: "toolu_b".into(),
                text: "It says:\n\nbeta".into(),
            }]
        );
        let report = |updates: Vec<Update>| {
            updates.into_iter().find_map(|update| match update {
                Update::SubagentProgress { progress, .. } => progress.result,
                _ => None,
            })
        };
        // In the background: with the notification.
        let ended = json!({ "type": "system", "subtype": "task_notification", "task_id": "ab8e",
            "description": "Read b", "tool_use_id": "toolu_b", "status": "completed",
            "summary": NOTE, "handback": "send",
            "handback_report": { "text": "It says:\n\nbeta\n", "toolUseId": "toolu_h" } });
        assert_eq!(
            report(decode(&mut codec, ended)).as_deref(),
            Some("It says:\n\nbeta")
        );
        // One the agent waits for: with the result of its call too.
        let result = json!({ "type": "user", "parent_tool_use_id": null, "message": { "content": [
                { "tool_use_id": "toolu_f", "type": "tool_result",
                  "content": [{ "type": "text", "text": NOTE }] }] },
            "tool_use_result": { "status": "completed", "agentId": "a94e", "handback": "send",
                "handbackReport": { "text": "ok", "toolUseId": "toolu_i" } } });
        assert_eq!(report(decode(&mut codec, result)).as_deref(), Some("ok"));
        // Stopped: the summary is what it was for, which is no report.
        let stopped = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "task_notification", "task_id": "a265",
                "tool_use_id": "toolu_s", "status": "stopped", "summary": "Read b" }),
        );
        assert!(matches!(
            stopped.last(),
            Some(Update::ToolEnd {
                status: ToolStatus::Stopped,
                ..
            })
        ));
        assert_eq!(report(stopped), None);
    }

    #[test]
    fn a_command_left_in_the_background_ends_with_its_notification() {
        let mut codec = codec();
        decode(
            &mut codec,
            json!({ "type": "assistant", "parent_tool_use_id": null, "message": { "content": [
                { "type": "tool_use", "id": "toolu_01EY", "name": "Bash", "input": {
                    "command": "sleep 3; echo later", "run_in_background": true } }] } }),
        );
        let started = json!({ "type": "system", "subtype": "task_started", "task_id": "btpj",
            "tool_use_id": "toolu_01EY", "description": "Run delayed echo in background",
            "is_backgrounded": true, "task_type": "local_bash" });
        let background = vec![Update::ToolBackground {
            key: "toolu_01EY".into(),
        }];
        assert_eq!(decode(&mut codec, started), background);
        // The agent's answer says no more than that it runs: the call goes on.
        let launched = json!({ "type": "user", "parent_tool_use_id": null,
            "message": { "role": "user", "content": [{ "tool_use_id": "toolu_01EY",
                "type": "tool_result", "is_error": false,
                "content": "Command running in background with ID: btpj." }] },
            "tool_use_result": { "stdout": "", "stderr": "", "interrupted": false,
                "backgroundTaskId": "btpj", "backgroundOutputPath": "/never/read" } });
        assert_eq!(decode(&mut codec, launched.clone()), vec![]);
        let ended = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "task_notification", "task_id": "btpj",
                "tool_use_id": "toolu_01EY", "status": "completed",
                "output_file": "/never/read", "duration_ms": 3021,
                "summary": "Background command \"Run delayed echo in background\" completed (exit code 0)" }),
        );
        assert!(
            matches!(&ended[..], [Update::ToolEnd {
                key, status: ToolStatus::Done, output: Some(output), ..
            }] if key == "toolu_01EY" && output
                == "Background command \"Run delayed echo in background\" completed (exit code 0)"),
            "{ended:?}"
        );
        // Told once.
        let again = json!({ "type": "system", "subtype": "task_notification",
            "tool_use_id": "toolu_01EY", "status": "completed" });
        assert_eq!(decode(&mut codec, again), vec![]);

        // Without the line that says it started, the answer alone tells.
        let mut codec = self::codec();
        assert_eq!(decode(&mut codec, launched), background);
        let failed = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "task_notification",
                "tool_use_id": "toolu_01EY", "status": "failed" }),
        );
        assert!(matches!(
            &failed[..],
            [Update::ToolEnd {
                status: ToolStatus::Failed,
                output: None,
                ..
            }]
        ));
        // A command a sub-agent runs in the foreground is a task too.
        let foreground = json!({ "type": "system", "subtype": "task_started",
            "owned_by_subagent": true, "tool_use_id": "toolu_01La", "is_backgrounded": false,
            "parent_task_id": "a4ff", "task_type": "local_bash" });
        assert_eq!(decode(&mut codec, foreground), vec![]);
    }

    fn stream(event: Value) -> Value {
        json!({ "type": "stream_event", "parent_tool_use_id": null, "event": event })
    }

    #[test]
    fn thinking_and_compacting_are_told_while_they_last() {
        let mut codec = codec();
        let activity = |kind, tokens| Update::Activity(Some(ChatActivity { kind, tokens }));
        let count = |tokens: u64| {
            json!({ "type": "system", "subtype": "thinking_tokens",
            "estimated_tokens": tokens, "estimated_tokens_delta": 50 })
        };
        // A count outside a thinking block of the agent's own is not its.
        assert_eq!(decode(&mut codec, count(7)), vec![]);

        let block = stream(json!({ "type": "content_block_start", "index": 0,
            "content_block": { "type": "thinking", "thinking": "", "signature": "" } }));
        assert_eq!(
            decode(&mut codec, block),
            vec![activity(ActivityKind::Thinking, None)]
        );
        assert_eq!(
            decode(&mut codec, count(50)),
            vec![
                activity(ActivityKind::Thinking, Some(50)),
                Update::TurnTokens(50)
            ]
        );
        let delta = stream(json!({ "type": "content_block_delta", "index": 0,
            "delta": { "type": "thinking_delta", "thinking": "" } }));
        assert_eq!(decode(&mut codec, delta), vec![]);
        assert_eq!(
            decode(&mut codec, count(269)),
            vec![
                activity(ActivityKind::Thinking, Some(269)),
                Update::TurnTokens(269)
            ]
        );
        let stop = stream(json!({ "type": "content_block_stop", "index": 0 }));
        assert_eq!(decode(&mut codec, stop), vec![Update::Activity(None)]);
        assert_eq!(decode(&mut codec, count(300)), vec![]);

        // A sub-agent's thinking is not the chat's.
        let theirs = json!({ "type": "stream_event", "parent_tool_use_id": "a1", "event": {
            "type": "content_block_start", "content_block": { "type": "thinking" } } });
        assert_eq!(decode(&mut codec, theirs), vec![]);

        let compacting = json!({ "type": "system", "subtype": "status", "status": "compacting" });
        assert_eq!(
            decode(&mut codec, compacting.clone()),
            vec![activity(ActivityKind::Compacting, None)]
        );
        assert_eq!(decode(&mut codec, compacting), vec![]);
        // A line that only names the mode says nothing about it.
        let mode = json!({ "type": "system", "subtype": "status", "permissionMode": "plan" });
        assert_eq!(decode(&mut codec, mode), vec![Update::Mode(ChatMode::Plan)]);
        let done = json!({ "type": "system", "subtype": "status", "status": null,
            "compact_result": "success" });
        assert_eq!(decode(&mut codec, done), vec![Update::Activity(None)]);

        let boundary = |metadata: Value| {
            json!({ "type": "system",
            "subtype": "compact_boundary", "compact_metadata": metadata })
        };
        let said =
            |codec: &mut ClaudeCodec, metadata: Value| match &decode(codec, boundary(metadata))[..]
            {
                [Update::Notice {
                    text,
                    level: NoticeLevel::Info,
                    once: false,
                }] => text.clone(),
                other => panic!("expected a notice, got {other:?}"),
            };
        assert_eq!(
            said(
                &mut codec,
                json!({ "trigger": "manual", "pre_tokens": 22229,
                "post_tokens": 4139, "cumulative_dropped_tokens": 18090, "duration_ms": 3668 })
            ),
            "The conversation was compacted, as asked: from 22,229 tokens to 4,139."
        );
        assert_eq!(
            said(
                &mut codec,
                json!({ "trigger": "auto", "pre_tokens": 1234567 })
            ),
            "The conversation was compacted to make room: it was 1,234,567 tokens long."
        );
        assert_eq!(
            said(&mut codec, Value::Null),
            "The conversation was compacted to make room."
        );

        // A turn that ends while something was going on ends that too.
        let block = stream(json!({ "type": "content_block_start", "index": 0,
            "content_block": { "type": "thinking" } }));
        decode(&mut codec, block);
        let end = decode(
            &mut codec,
            json!({ "type": "result", "subtype": "error_during_execution", "is_error": true }),
        );
        assert_eq!(end[0], Update::Activity(None));
    }

    /// The lines of a turn with two answers, as Claude Code 2.1.352 printed
    /// them: a thought and a call, then a thought and the words.
    #[test]
    fn what_a_turn_wrote_is_counted_as_it_comes_and_as_the_cli_counts_it() {
        let mut codec = codec();
        let tokens = |codec: &mut ClaudeCodec, value: Value| {
            decode(codec, value)
                .into_iter()
                .filter_map(|update| match update {
                    Update::TurnTokens(tokens) => Some(tokens),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let none: Vec<u64> = Vec::new();
        let begins = || {
            stream(json!({ "type": "message_start",
            "message": { "usage": { "input_tokens": 2, "output_tokens": 3 } } }))
        };
        let block = |kind: &str| {
            stream(json!({ "type": "content_block_start", "index": 0,
            "content_block": { "type": kind } }))
        };
        let thought = |tokens: u64| json!({ "type": "system", "subtype": "thinking_tokens", "estimated_tokens": tokens });
        let delta = |delta: Value| stream(json!({ "type": "content_block_delta", "delta": delta }));
        let stop = || stream(json!({ "type": "content_block_stop", "index": 0 }));
        let counted = |tokens: u64| {
            stream(
                json!({ "type": "message_delta", "delta": { "stop_reason": "tool_use" },
            "usage": { "input_tokens": 2, "output_tokens": tokens } }),
            )
        };
        let ends = || stream(json!({ "type": "message_stop" }));

        // The placeholder of a message's start is no count.
        assert_eq!(tokens(&mut codec, begins()), none);
        assert_eq!(tokens(&mut codec, block("thinking")), none);
        assert_eq!(tokens(&mut codec, thought(50)), [50]);
        assert_eq!(tokens(&mut codec, thought(232)), [232]);
        assert_eq!(tokens(&mut codec, stop()), none);
        // A call's input counts as it is written: three characters a token.
        assert_eq!(tokens(&mut codec, block("tool_use")), none);
        let input = delta(json!({ "type": "input_json_delta", "partial_json": "" }));
        assert_eq!(tokens(&mut codec, input), none);
        let input = delta(json!({ "type": "input_json_delta",
            "partial_json": "{\"command\": \"echo" }));
        assert_eq!(tokens(&mut codec, input), [238]);
        assert_eq!(tokens(&mut codec, stop()), none);
        // The answer is complete: the CLI's own count takes the place of ours.
        assert_eq!(tokens(&mut codec, counted(171)), [171]);
        assert_eq!(tokens(&mut codec, ends()), none);

        // The next answer of the turn adds to it.
        assert_eq!(tokens(&mut codec, begins()), none);
        assert_eq!(tokens(&mut codec, block("thinking")), none);
        assert_eq!(tokens(&mut codec, thought(543)), [714]);
        assert_eq!(tokens(&mut codec, stop()), none);
        assert_eq!(tokens(&mut codec, block("text")), none);
        let words = delta(json!({ "type": "text_delta", "text": "The sky is blue." }));
        assert_eq!(tokens(&mut codec, words), [720]);
        // A sub-agent's words are not the chat's.
        let theirs = json!({ "type": "stream_event", "parent_tool_use_id": "a1", "event": {
            "type": "content_block_delta",
            "delta": { "type": "text_delta", "text": "Looking into it." } } });
        assert_eq!(tokens(&mut codec, theirs), none);
        assert_eq!(tokens(&mut codec, stop()), none);
        assert_eq!(tokens(&mut codec, counted(579)), [750]);
        assert_eq!(tokens(&mut codec, ends()), none);

        // The turn's end has the same count, and the next turn starts at nothing.
        let result = json!({ "type": "result", "subtype": "success", "is_error": false,
            "usage": { "output_tokens": 750 } });
        let end = decode(&mut codec, result);
        assert!(
            matches!(
                end.as_slice(),
                [
                    Update::TurnEnd {
                        output_tokens: Some(750),
                        ..
                    },
                    ..
                ]
            ),
            "{end:?}"
        );
        assert_eq!(tokens(&mut codec, begins()), none);
        assert_eq!(tokens(&mut codec, block("text")), none);
        let words = delta(json!({ "type": "text_delta", "text": "Hello" }));
        assert_eq!(tokens(&mut codec, words), [2]);
        // An answer that was cut off has no count, and is not in the turn's.
        assert_eq!(tokens(&mut codec, begins()), [0]);
    }

    #[test]
    fn what_is_being_written_is_counted_at_the_rate_the_chat_has_shown() {
        let mut codec = codec();
        let tokens = |codec: &mut ClaudeCodec, value: Value| {
            decode(codec, value)
                .into_iter()
                .filter_map(|update| match update {
                    Update::TurnTokens(tokens) => Some(tokens),
                    _ => None,
                })
                .collect::<Vec<_>>()
        };
        let words = |chars: usize| {
            stream(json!({ "type": "content_block_delta",
            "delta": { "type": "text_delta", "text": "a".repeat(chars) } }))
        };
        let counted = |tokens: u64, thinking: Option<u64>| {
            let mut usage = json!({ "output_tokens": tokens });
            if let Some(thinking) = thinking {
                usage["output_tokens_details"] = json!({ "thinking_tokens": thinking });
            }
            stream(json!({ "type": "message_delta", "usage": usage }))
        };
        let ends = || stream(json!({ "type": "message_stop" }));
        let result = || json!({ "type": "result", "subtype": "success", "is_error": false });

        // Nothing is known of this chat yet: three characters a token.
        assert_eq!(tokens(&mut codec, words(600)), [200]);
        // They were 300 tokens: two characters a token, here.
        assert_eq!(tokens(&mut codec, counted(300, None)), [300]);
        decode(&mut codec, ends());
        assert_eq!(tokens(&mut codec, words(100)), [350]);
        // The thinking the CLI counted in an answer is not its text: 800 more
        // characters were 200 more tokens, so 1,400 were 500 by now.
        let thinks = stream(json!({ "type": "content_block_start",
            "content_block": { "type": "thinking" } }));
        decode(&mut codec, thinks);
        let thought = json!({ "type": "system", "subtype": "thinking_tokens",
            "estimated_tokens": 90 });
        assert_eq!(tokens(&mut codec, thought), [440]);
        decode(&mut codec, stream(json!({ "type": "content_block_stop" })));
        assert_eq!(tokens(&mut codec, words(700)), [790]);
        assert_eq!(tokens(&mut codec, counted(300, Some(100))), [600]);
        decode(&mut codec, ends());
        // The next turn counts from nothing, at that rate.
        decode(&mut codec, result());
        assert_eq!(tokens(&mut codec, words(300)), [108]);
        // An answer that thought, and whose count does not say how much, is not learnt from.
        decode(
            &mut codec,
            stream(json!({ "type": "content_block_start",
            "content_block": { "type": "thinking" } })),
        );
        decode(
            &mut codec,
            json!({ "type": "system", "subtype": "thinking_tokens",
            "estimated_tokens": 50 }),
        );
        decode(&mut codec, counted(1000, None));
        decode(&mut codec, ends());
        decode(&mut codec, result());
        assert_eq!(tokens(&mut codec, words(300)), [108]);
    }

    #[test]
    fn a_turn_says_what_it_alone_cost() {
        let mut codec = codec();
        let turn = |codec: &mut ClaudeCodec, line: Value| match &turn_ended(codec, line)[..] {
            [Update::TurnEnd {
                cost_usd,
                turn_cost_usd,
                output_tokens,
                num_turns,
                ..
            }] => (*cost_usd, *turn_cost_usd, *output_tokens, *num_turns),
            other => panic!("expected the turn's end, got {other:?}"),
        };
        // The line's own figure for the turn, over all its models.
        let first = json!({ "type": "result", "subtype": "success", "is_error": false,
            "duration_ms": 4383, "num_turns": 2, "total_cost_usd": 0.00738605,
            "usage": { "input_tokens": 8, "output_tokens": 364, "service_tier": "standard" },
            "modelUsage": { "claude-haiku-5-5": { "costUSD": 0.00738605,
                "contextWindow": 1000000 } },
            "model_usage_since_last_result": {
                "claude-haiku-5-5": { "outputTokens": 364, "costUSD": 0.00243925 },
                "claude-other": { "costUSD": 0.001 } } });
        let (total, own, written, steps) = turn(&mut codec, first);
        assert_eq!(total, Some(0.00738605));
        assert!((own.unwrap() - 0.00343925).abs() < 1e-12);
        assert_eq!((written, steps), (Some(364), Some(2)));
        // Without it, what the total grew by.
        let second = json!({ "type": "result", "subtype": "success", "is_error": false,
            "total_cost_usd": 0.01038605 });
        let (_, own, written, steps) = turn(&mut codec, second);
        assert!((own.unwrap() - 0.003).abs() < 1e-12);
        assert_eq!((written, steps), (None, None));
        // A total that went down says nothing about this turn.
        let odd = json!({ "type": "result", "subtype": "success", "is_error": false,
            "total_cost_usd": 0.001 });
        assert_eq!(turn(&mut codec, odd).1, None);
        // And a first line without a figure of its own has nothing to compare.
        let mut fresh = self::codec();
        let only = json!({ "type": "result", "subtype": "success", "is_error": false,
            "total_cost_usd": 0.5 });
        assert_eq!(turn(&mut fresh, only).1, None);
    }

    #[test]
    fn a_change_of_effort_goes_to_the_running_process_and_only_the_level_is_read_back() {
        let mut codec = codec();
        let line = codec.set_effort(Some("low")).unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            request["request"],
            json!({ "subtype": "apply_flag_settings", "settings": { "effortLevel": "low" } })
        );
        let answer = |id: &Value, subtype: &str, response: Value| {
            json!({ "type": "control_response",
            "response": { "subtype": subtype, "request_id": id, "response": response } })
        };
        let updates = decode(
            &mut codec,
            answer(&request["request_id"], "success", Value::Null),
        );
        let [Update::EffortChange {
            effort,
            accepted: true,
        }, Update::Send(asked)] = &updates[..]
        else {
            panic!("expected the change and a question, got {updates:?}");
        };
        assert_eq!(effort.as_deref(), Some("low"));
        let asked: Value = serde_json::from_str(asked).unwrap();
        assert_eq!(asked["request"], json!({ "subtype": "get_settings" }));
        for (applied, level) in [
            (json!({ "effort": "low", "model": "m" }), Some("low")),
            (json!({ "effort": null }), None),
            (json!({ "effort": "not a level" }), None),
            (Value::Null, None),
        ] {
            let settings = json!({ "applied": applied,
                "effective": { "env": { "TOKEN": "must never be kept" } } });
            assert_eq!(
                decode(
                    &mut codec,
                    answer(&asked["request_id"], "success", settings)
                ),
                vec![Update::EffortInUse(level.map(str::to_string))]
            );
        }

        // Null, not a missing field: back to the default.
        let line = codec.set_effort(None).unwrap();
        let request: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(
            request["request"]["settings"],
            json!({ "effortLevel": null })
        );
        let updates = decode(
            &mut codec,
            answer(&request["request_id"], "error", Value::Null),
        );
        assert!(matches!(
            updates[0],
            Update::EffortChange {
                effort: None,
                accepted: false
            }
        ));
    }

    #[test]
    fn the_context_and_the_limits_are_read_and_nothing_else_of_those_lines() {
        let mut codec = codec();
        codec.effort_asked = true;
        let asked = decode(
            &mut codec,
            json!({ "type": "result", "subtype": "success", "is_error": false }),
        );
        let Some(Update::Send(request)) = asked.last() else {
            panic!("expected a request, got {asked:?}");
        };
        let request: Value = serde_json::from_str(request).unwrap();
        let answer = |id: &Value, response: Value| {
            json!({ "type": "control_response",
            "response": { "subtype": "success", "request_id": id, "response": response } })
        };
        assert_eq!(
            decode(
                &mut codec,
                answer(
                    &request["request_id"],
                    json!({ "totalTokens": 21778,
                    "maxTokens": 400000, "rawMaxTokens": 400000, "percentage": 5,
                    "categories": [{ "name": "Messages", "tokens": 5 }],
                    "apiUsage": { "anything": "else" } })
                )
            ),
            vec![Update::Context(ContextUsage {
                used_tokens: 21778,
                max_tokens: 400000,
                percent: 5,
            })]
        );
        // Without a percentage it is worked out; without the numbers, nothing.
        assert_eq!(
            decode(
                &mut codec,
                answer(
                    &json!("context-7"),
                    json!({ "totalTokens": 50, "maxTokens": 200 })
                )
            ),
            vec![Update::Context(ContextUsage {
                used_tokens: 50,
                max_tokens: 200,
                percent: 25,
            })]
        );
        assert_eq!(
            decode(
                &mut codec,
                answer(&json!("context-8"), json!({ "percentage": 5 }))
            ),
            vec![]
        );
        let refused = json!({ "type": "control_response", "response": {
            "subtype": "error", "request_id": "context-9", "error": "no" } });
        assert_eq!(decode(&mut codec, refused), vec![]);

        let limits = json!({ "type": "rate_limit_event", "rate_limit_info": {
            "status": "allowed", "resetsAt": 1798740000, "rateLimitType": "seven_day",
            "overageStatus": "rejected", "overageDisabledReason": "org_level_disabled",
            "isUsingOverage": false,
            "unifiedWindows": { "seven_day": { "utilization": 0.39, "resetsAt": 1798740000,
                "status": "allowed" } },
            "usageScopes": { "others": { "264d05e766ec": { "utilization": 0.77 } } } },
            "written_at": "2026-12-31T06:52:11.754Z" });
        let seven_day = RateLimit {
            window: "seven_day".into(),
            utilization: Some(0.39),
            resets_at_ms: Some(1_798_740_000_000),
            status: "allowed".into(),
        };
        assert_eq!(
            decode(&mut codec, limits),
            vec![Update::Limits(vec![seven_day])]
        );
        // One window named beside its numbers, as older versions say it.
        let older = json!({ "type": "rate_limit_event", "rate_limit_info": {
            "status": "allowed_warning", "resetsAt": 1798710000, "rateLimitType": "five_hour",
            "utilization": 0.92 } });
        assert_eq!(
            decode(&mut codec, older),
            vec![Update::Limits(vec![RateLimit {
                window: "five_hour".into(),
                utilization: Some(0.92),
                resets_at_ms: Some(1_798_710_000_000),
                status: "allowed_warning".into(),
            }])]
        );
        let nothing = json!({ "type": "rate_limit_event", "rate_limit_info": {} });
        assert_eq!(decode(&mut codec, nothing), vec![]);
    }

    #[test]
    fn a_sub_agent_started_by_a_sub_agent_names_it() {
        let mut codec = codec();
        let agent = |id: &str, parent: Value, background: bool| {
            json!({ "type": "assistant",
            "parent_tool_use_id": parent, "message": { "content": [{ "type": "tool_use",
                "id": id, "name": "Agent", "input": { "subagent_type": "Explore",
                    "description": "Look", "prompt": "Look around",
                    "run_in_background": background } }] } })
        };
        let started = decode(&mut codec, agent("a1", Value::Null, true));
        assert!(
            matches!(
                &started[..],
                [Update::Subagent {
                    parent: None,
                    background: true,
                    ..
                }]
            ),
            "{started:?}"
        );
        let nested = decode(&mut codec, agent("a2", json!("a1"), false));
        assert!(
            matches!(&nested[..], [Update::Subagent { key, parent: Some(parent), background: false, .. }]
                if key == "a2" && parent == "a1"),
            "{nested:?}"
        );
    }

    #[test]
    fn a_late_answer_about_a_message_taken_back_is_not_about_the_same_one_held_again() {
        let mut codec = ClaudeCodec::new(Path::new("/tmp/w"));
        let init =
            json!({ "type": "system", "subtype": "init", "capabilities": ["msg_lifecycle_v1"] });
        assert!(codec.decode(&init.to_string()).contains(&Update::Holds));
        let line = codec.user_message("and the tests");
        let uuid_of = |line: &str| {
            let sent: Value = serde_json::from_str(line).unwrap();
            sent["uuid"].as_str().unwrap().to_string()
        };
        let first = uuid_of(&codec.hold(&line, "q1").unwrap());
        let asked: Value = serde_json::from_str(&codec.withdraw("q1").unwrap()).unwrap();
        assert_eq!(asked["request"]["message_uuid"], first.as_str());
        let cancelled =
            json!({ "type": "command_lifecycle", "command_uuid": first, "state": "cancelled" });
        assert_eq!(
            codec.decode(&cancelled.to_string()),
            vec![Update::Withdrawn {
                id: "q1".into(),
                done: true
            }]
        );
        // Held again before the answer to the request comes.
        let second = uuid_of(&codec.hold(&line, "q1").unwrap());
        assert_ne!(first, second);
        let answer = json!({ "type": "control_response", "response": {
            "subtype": "success", "request_id": asked["request_id"],
            "response": { "cancelled": true, "message_uuid": first } } });
        assert_eq!(codec.decode(&answer.to_string()), vec![]);
        let started =
            json!({ "type": "command_lifecycle", "command_uuid": second, "state": "started" });
        assert_eq!(
            codec.decode(&started.to_string()),
            vec![Update::Taken {
                id: "q1".into(),
                into_turn: false
            }]
        );
    }
}
