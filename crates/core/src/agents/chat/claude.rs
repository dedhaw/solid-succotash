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
//! Only the fields named here are read. A line is never logged or stored
//! whole: some carry account details.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use workspace_protocol::agents::{
    ChatCommand, ChatMode, NoticeLevel, PermissionDecision, ToolKind, ToolStatus,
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
        }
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
                        updates.push(Update::Tool {
                            key: id.to_string(),
                            call: self.tool_call(name, input),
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
            let (added, removed) = if failed {
                (None, None)
            } else {
                line_counts(result)
            };
            updates.push(Update::ToolEnd {
                key: id.to_string(),
                status: if failed && did_not_run {
                    ToolStatus::Denied
                } else if failed {
                    ToolStatus::Failed
                } else {
                    ToolStatus::Done
                },
                added,
                removed,
            });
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
                self.permission_inputs.insert(request_id.to_string(), input);
                updates.push(Update::Permission {
                    request_id: request_id.to_string(),
                    call,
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
    ) -> Option<String> {
        let input = self.permission_inputs.remove(request_id)?;
        let response = match decision {
            PermissionDecision::Allow => json!({ "behavior": "allow", "updatedInput": input }),
            PermissionDecision::Deny => json!({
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
                },
            }]
        );
        let allow: Value =
            serde_json::from_str(&codec.answer("r1", PermissionDecision::Allow, None).unwrap())
                .unwrap();
        assert_eq!(allow["type"], "control_response");
        assert_eq!(allow["response"]["request_id"], "r1");
        assert_eq!(allow["response"]["response"]["behavior"], "allow");
        assert_eq!(
            allow["response"]["response"]["updatedInput"]["command"],
            "npm install"
        );
        // It can be answered once.
        assert_eq!(codec.answer("r1", PermissionDecision::Deny, None), None);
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
                .answer("r2", PermissionDecision::Deny, Some("not now"))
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
