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
//!   (checked by sending both, without a turn).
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
//!
//! Only the fields named here are read. A line is never logged or stored
//! whole: some carry account details.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use workspace_protocol::agents::{
    ChatCommand, ChatMode, DiffHunk, NoticeLevel, PermissionDecision, PermissionDetail,
    PermissionSuggestion, ToolKind, ToolStatus,
};

use super::{ChatAdapter, ChatCodec, ToolCall, Update};

/// Longest tool target kept, in characters. A command can be a whole script.
const MAX_TARGET_CHARS: usize = 2000;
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
const MAX_SUMMARY_CHARS: usize = 200;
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
const MAX_WRITE_BYTES: usize = 8 * 1024;
const MAX_PLAN_BYTES: usize = 24 * 1024;
const MAX_COMMAND_BYTES: usize = 16 * 1024;
const MAX_JSON_BYTES: usize = 4 * 1024;
const MAX_PERMISSION_DESCRIPTION_CHARS: usize = 500;
/// Ways to "always allow" kept from one request, and how big one may be.
const MAX_SUGGESTIONS: usize = 8;
const MAX_SUGGESTION_BYTES: usize = 4 * 1024;
const MAX_SUGGESTION_LABEL_CHARS: usize = 200;
/// Tool calls remembered until their result arrives.
const MAX_OPEN_TOOLS: usize = 2000;
/// Longest name kept for what started a turn.
const MAX_ORIGIN_CHARS: usize = 64;
/// Id of the request [`ChatCodec::hello`] sends.
const HELLO_REQUEST: &str = "hello-1";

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
        [
            "-p",
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--verbose",
            "--include-partial-messages",
            "--permission-prompt-tool",
            "stdio",
            // Its questions need an answer form this API does not have; without
            // the tool the agent asks in plain text instead.
            "--disallowed-tools",
            "AskUserQuestion",
        ]
        .iter()
        .map(|arg| arg.to_string())
        .collect()
    }

    fn resume_args(&self, session_id: &str) -> Option<Vec<String>> {
        Some(vec!["--resume".to_string(), session_id.to_string()])
    }

    fn default_mode(&self) -> Option<ChatMode> {
        Some(ChatMode::Auto)
    }

    fn mode_args(&self, mode: ChatMode) -> Vec<String> {
        vec!["--permission-mode".to_string(), mode_name(mode).to_string()]
    }

    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        Box::new(ClaudeCodec::new(worktree))
    }
}

pub struct ClaudeCodec {
    /// The worktree as given and as the file system names it, to shorten paths.
    roots: Vec<PathBuf>,
    next_key: u64,
    /// The text block being streamed.
    open_text: Option<String>,
    /// The text block whose stream just ended, until its full text arrives.
    closed_text: Option<String>,
    /// Tool-use ids that are sub-agents.
    subagents: HashSet<String>,
    /// Input of each unanswered permission request: allowing one echoes it.
    permission_inputs: HashMap<String, Value>,
    /// The ways to "always allow" each unanswered request, by the id we gave
    /// them, as they are sent back: scoped to this conversation.
    permission_suggestions: HashMap<String, Vec<(String, Value)>>,
    /// What is remembered of each tool call until its result arrives.
    open_tools: HashMap<String, OpenTool>,
    interrupts: u64,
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
}

impl ClaudeCodec {
    pub fn new(worktree: &Path) -> Self {
        let mut roots = vec![worktree.to_path_buf()];
        if let Ok(real) = worktree.canonicalize() {
            if real != worktree {
                roots.push(real);
            }
        }
        Self {
            roots,
            next_key: 0,
            open_text: None,
            closed_text: None,
            subagents: HashSet::new(),
            permission_inputs: HashMap::new(),
            permission_suggestions: HashMap::new(),
            open_tools: HashMap::new(),
            interrupts: 0,
            session: None,
            mode_requests: 0,
            mode: None,
            hook_messages: Vec::new(),
            model_requests: 0,
            model_changes: HashMap::new(),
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
        let Some(mode) = message["permissionMode"].as_str().and_then(mode_named) else {
            return;
        };
        self.mode = Some(mode);
        updates.push(Update::Mode(mode));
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
        if request_id.starts_with("mode-") && refused {
            if let Some(mode) = self.mode {
                updates.push(Update::Mode(mode));
            }
        }
        if let Some(model) = self.model_changes.remove(request_id) {
            updates.push(Update::ModelChange {
                model,
                accepted: !refused,
            });
            if let (false, Some(now)) = (refused, response["response"]["model"].as_str()) {
                updates.push(Update::Model(now.to_string()));
            }
        }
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
            ("TodoWrite", _) => input["todos"].as_array().map(|todos| match todos.len() {
                1 => "1 task".to_string(),
                count => format!("{count} tasks"),
            }),
            (_, ToolKind::Other) => input_gist(input),
            _ => None,
        };
        said.map(|text| one_line(&text, MAX_SUMMARY_CHARS))
            .filter(|text| !text.is_empty())
    }

    /// What a permission request asks for, in full. `None` when the target
    /// already says all of it.
    fn permission_detail(&self, tool: &str, input: &Value) -> Option<PermissionDetail> {
        let path = |key: &str| {
            let path = input[key].as_str().unwrap_or("");
            bounded_target(&self.relative(path))
        };
        match tool {
            "Edit" | "MultiEdit" => {
                let change = input_change(tool, input)?;
                Some(PermissionDetail::Diff {
                    path: path("file_path"),
                    hunks: change.hunks,
                    truncated: change.truncated,
                })
            }
            "Write" => {
                let (text, truncated) = head(input["content"].as_str()?, MAX_WRITE_BYTES);
                Some(PermissionDetail::Content {
                    path: path("file_path"),
                    text,
                    truncated,
                })
            }
            "ExitPlanMode" if input["plan"].is_string() => {
                let (text, truncated) = head(input["plan"].as_str()?, MAX_PLAN_BYTES);
                Some(PermissionDetail::Plan { text, truncated })
            }
            "Bash" => {
                let command = input["command"].as_str()?;
                if command.chars().count() <= MAX_TARGET_CHARS {
                    return None;
                }
                let (text, truncated) = head(command, MAX_COMMAND_BYTES);
                Some(PermissionDetail::Command { text, truncated })
            }
            "Read" => None,
            _ => {
                if input.as_object().is_none_or(|fields| fields.is_empty()) {
                    return None;
                }
                let pretty = serde_json::to_string_pretty(input).ok()?;
                let (text, truncated) = head(&pretty, MAX_JSON_BYTES);
                Some(PermissionDetail::Json { text, truncated })
            }
        }
    }

    /// The ways the CLI proposes to not be asked again, as we offer them:
    /// each with an id, a label in our words and the entry to send back.
    ///
    /// Only what stays inside this conversation is offered. Where the CLI
    /// would write a rule to a settings file (`localSettings` and the like),
    /// the entry is sent back with `session` as its destination, so a click
    /// in the app never changes the user's files. A change to a mode the app
    /// does not have is not offered at all.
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
                    let folders: Vec<String> = entry["directories"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(|folder| format!("`{folder}`"))
                        .collect();
                    (!folders.is_empty()).then(|| {
                        format!("Always allow access to {} in this chat", folders.join(", "))
                    })
                }
                _ => None,
            };
            let Some(label) = label else { continue };
            let mut entry = entry.clone();
            entry["destination"] = json!("session");
            if entry.to_string().len() > MAX_SUGGESTION_BYTES {
                continue;
            }
            offered.push((
                PermissionSuggestion {
                    id: format!("s{index}"),
                    label: cut(&label, MAX_SUGGESTION_LABEL_CHARS),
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
                        });
                    } else {
                        let call = self.tool_call(name, input);
                        if self.open_tools.len() < MAX_OPEN_TOOLS {
                            let open = OpenTool {
                                name: name.to_string(),
                                kind: call.kind,
                                change: input_change(name, input),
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
            if self.subagents.contains(id) && !failed {
                // A sub-agent sent to the background answers at once with a
                // status other than "completed"; its end comes later as a
                // `task_notification`.
                if let Some(status) = result["status"].as_str() {
                    if status != "completed" {
                        continue;
                    }
                }
            }
            let open = self.open_tools.remove(id);
            let is_subagent = self.subagents.contains(id);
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
            }
            Some("status") => {
                self.note_mode(message, updates);
                // Said before each request to the model, so at least once in
                // every turn, also one the CLI starts by itself. (`init` is
                // not the sign: a CLI may print it before any turn.)
                if message["status"] == "requesting" {
                    updates.push(Update::TurnStart);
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
                text: "The conversation was compacted to make room.".to_string(),
                level: NoticeLevel::Info,
                once: false,
            }),
            Some("commands_changed") => {
                if let Some(commands) = commands(&message["commands"]) {
                    updates.push(Update::Commands(commands));
                }
            }
            Some("task_notification") => {
                let Some(id) = message["tool_use_id"].as_str() else {
                    return;
                };
                if self.subagents.contains(id) {
                    updates.push(Update::ToolEnd {
                        key: id.to_string(),
                        status: if message["status"] == "completed" {
                            ToolStatus::Done
                        } else {
                            ToolStatus::Failed
                        },
                        added: None,
                        removed: None,
                        output: None,
                        diff: None,
                        diff_truncated: false,
                    });
                }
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
                let call = self.tool_call(tool, &input);
                let detail = self.permission_detail(tool, &input);
                let (suggestions, entries): (Vec<_>, Vec<_>) = self
                    .suggestions(&request["permission_suggestions"])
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
            // does not wait for an answer that will never come.
            _ => updates.push(Update::Send(
                json!({
                    "type": "control_response",
                    "response": {
                        "subtype": "error",
                        "request_id": request_id,
                        "error": "not supported by this host",
                    },
                })
                .to_string(),
            )),
        }
    }

    fn on_result(&mut self, message: &Value, updates: &mut Vec<Update>) {
        self.note_session(message, updates);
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
        updates.push(Update::TurnEnd {
            ok,
            error,
            duration_ms: message["duration_ms"].as_u64(),
            cost_usd: message["total_cost_usd"].as_f64(),
            origin: turn_origin(&message["origin"]),
        });
    }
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
            "assistant" => self.on_assistant(&message, &mut updates),
            "user" => self.on_user(&message, &mut updates),
            "system" => self.on_system(&message, &mut updates),
            "control_request" => self.on_control_request(&message, &mut updates),
            "control_response" => self.on_control_response(&message, &mut updates),
            "control_cancel_request" => {
                if let Some(request_id) = message["request_id"].as_str() {
                    self.permission_inputs.remove(request_id);
                    self.permission_suggestions.remove(request_id);
                    updates.push(Update::PermissionCancelled {
                        request_id: request_id.to_string(),
                    });
                }
            }
            "result" => self.on_result(&message, &mut updates),
            // Answers to our own requests, rate-limit notices and whatever a
            // later version adds.
            _ => {}
        }
        updates
    }

    fn hello(&mut self) -> Vec<String> {
        vec![json!({
            "type": "control_request",
            "request_id": HELLO_REQUEST,
            "request": { "subtype": "initialize" },
        })
        .to_string()]
    }

    fn user_message(&mut self, text: &str) -> String {
        json!({
            "type": "user",
            "message": { "role": "user", "content": [{ "type": "text", "text": text }] },
        })
        .to_string()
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

    fn answer(
        &mut self,
        request_id: &str,
        decision: PermissionDecision,
        message: Option<&str>,
        suggestion: Option<&str>,
    ) -> Option<String> {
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
fn adds_worktree(command: &str) -> bool {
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
fn commands(list: &Value) -> Option<Vec<ChatCommand>> {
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

fn bounded_target(text: &str) -> String {
    text.chars().take(MAX_TARGET_CHARS).collect()
}

/// A sub-agent's task or words, cut at [`MAX_SUBAGENT_TEXT_CHARS`].
fn bounded_text(text: &str) -> String {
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
    hunks: Vec<DiffHunk>,
    lines: usize,
    bytes: usize,
    truncated: bool,
}

impl Diff {
    fn hunk<'a>(&mut self, old_start: u32, new_start: u32, lines: impl Iterator<Item = &'a str>) {
        if self.hunks.len() >= MAX_DIFF_HUNKS {
            self.truncated = true;
            return;
        }
        let mut kept = Vec::new();
        for line in lines {
            if self.lines >= MAX_DIFF_LINES || self.bytes >= MAX_DIFF_BYTES {
                self.truncated = true;
                break;
            }
            let short = cut(line, MAX_DIFF_LINE_CHARS);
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
fn input_change(tool: &str, input: &Value) -> Option<Change> {
    let mut diff = Diff::default();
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

/// Output as it is kept: all of a short one; of a long one the start and the
/// end, with a line between them that says how much is missing. `None` when
/// there is nothing but white space.
fn bounded_output(text: &str) -> Option<String> {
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
fn head(text: &str, limit: usize) -> (String, bool) {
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
fn one_line(text: &str, limit: usize) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    fn codec() -> ClaudeCodec {
        ClaudeCodec::new(Path::new("/repo/wt"))
    }

    fn decode(codec: &mut ClaudeCodec, value: Value) -> Vec<Update> {
        codec.decode(&value.to_string())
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
        // A mode this app does not offer, and a status line about something else.
        let other = json!({ "type": "system", "subtype": "status",
            "permissionMode": "bypassPermissions" });
        assert_eq!(decode(&mut codec, other), vec![]);
        let compacting = json!({ "type": "system", "subtype": "status", "status": "compacting" });
        assert_eq!(decode(&mut codec, compacting), vec![]);

        // Refused: the mode is still the one the CLI last named.
        let refused = json!({ "type": "control_response", "response": {
            "subtype": "error", "request_id": "mode-1", "error": "not available" } });
        assert_eq!(
            decode(&mut codec, refused),
            vec![Update::Mode(ChatMode::AcceptEdits)]
        );
        let fine = json!({ "type": "control_response", "response": {
            "subtype": "success", "request_id": "mode-1", "response": { "mode": "default" } } });
        assert_eq!(decode(&mut codec, fine), vec![]);
        let not_ours = json!({ "type": "control_response", "response": {
            "subtype": "error", "request_id": "interrupt-1", "error": "no turn" } });
        assert_eq!(decode(&mut codec, not_ours), vec![]);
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

        assert_eq!(decode(&mut codec, start.clone()), vec![]);
        assert_eq!(
            decode(&mut codec, delta("Hel")),
            vec![Update::TextDelta {
                key: "text-1".into(),
                text: "Hel".into()
            }]
        );
        assert_eq!(
            decode(&mut codec, full.clone()),
            vec![Update::TextEnd {
                key: "text-1".into(),
                text: Some("Hello".into())
            }]
        );
        assert_eq!(decode(&mut codec, stop.clone()), vec![]);

        // The other order: the stream stops first, then the full text arrives.
        decode(&mut codec, start);
        decode(&mut codec, delta("Hel"));
        assert_eq!(
            decode(&mut codec, stop),
            vec![Update::TextEnd {
                key: "text-2".into(),
                text: None
            }]
        );
        assert_eq!(
            decode(&mut codec, full),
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
        let change = input_change("Write", &json!({ "content": many.join("\n") })).unwrap();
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
            })
        );
        // A command is its own target, unless it is too long for one.
        assert_eq!(
            detail_of(&mut codec, "Bash", json!({ "command": "touch x1" })),
            None
        );
        let script = "echo line\n".repeat(MAX_TARGET_CHARS);
        let Some(PermissionDetail::Command { text, truncated }) =
            detail_of(&mut codec, "Bash", json!({ "command": script }))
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
        let Some(PermissionDetail::Plan { text, truncated }) = detail_of(
            &mut codec,
            "ExitPlanMode",
            json!({ "plan": "p".repeat(MAX_PLAN_BYTES + 1) }),
        ) else {
            panic!("expected the plan");
        };
        assert!(truncated && text.len() == MAX_PLAN_BYTES);
        let Some(PermissionDetail::Json { text, truncated }) = detail_of(
            &mut codec,
            "mcp__x__y",
            json!({ "blob": "j".repeat(MAX_JSON_BYTES) }),
        ) else {
            panic!("expected the input");
        };
        assert!(truncated && text.len() == MAX_JSON_BYTES);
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
        let [Update::Send(line)] = updates.as_slice() else {
            panic!("expected one reply, got {updates:?}");
        };
        let reply: Value = serde_json::from_str(line).unwrap();
        assert_eq!(reply["response"]["subtype"], "error");
        assert_eq!(reply["response"]["request_id"], "r9");
    }

    #[test]
    fn the_cli_is_asked_for_its_slash_commands_and_only_they_are_kept() {
        let mut codec = codec();
        let [hello] = codec.hello().try_into().unwrap();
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

    #[test]
    fn a_result_ends_the_turn_with_cost_and_any_error() {
        let mut codec = codec();
        assert_eq!(
            decode(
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
            }]
        );
        assert_eq!(
            decode(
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
            }]
        );
        // A turn the CLI started by itself says what woke it.
        let woken = decode(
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
        let user = decode(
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
        assert_eq!(launched, vec![]);
        let finished = decode(
            &mut codec,
            json!({ "type": "system", "subtype": "task_notification",
                    "tool_use_id": "a1", "status": "completed" }),
        );
        assert!(matches!(
            finished[0],
            Update::ToolEnd {
                status: ToolStatus::Done,
                ..
            }
        ));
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
}
