//! Codex as a chat: `codex app-server`, JSON-RPC over standard input and
//! output, one message a line and without the `"jsonrpc"` field.
//!
//! Recorded from Codex 0.179.0. The protocol differs from Claude Code's in
//! what shapes this file:
//!
//! - A message can only be sent once the conversation (a "thread") is open,
//!   which takes two answers from Codex. Until then messages wait here.
//! - A message sent during a turn would join that turn. The chat counts a
//!   turn for each message, so one that comes too early waits here too.
//! - Interrupting a turn leaves its commands running. They are ended with a
//!   request of their own.
//!
//! Everything about permissions is said for this conversation alone: Codex
//! is told to ask, whatever the person's own settings say, and nothing is
//! written to those settings.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::claude::{adds_worktree, bounded_hunks, bounded_output, bounded_target};
use super::{ChatAdapter, ChatCodec, NoticeLevel, ToolCall, Update};
use workspace_protocol::agents::{PermissionDecision, ToolKind, ToolStatus};

const MAX_ERROR_CHARS: usize = 2000;
/// The error a peer gives for a request it does not know.
const METHOD_NOT_FOUND: i64 = -32601;

pub struct CodexAdapter;

impl ChatAdapter for CodexAdapter {
    fn args(&self) -> Vec<String> {
        vec!["app-server".into()]
    }

    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        Box::new(CodexCodec::new(worktree))
    }
}

/// A request of ours that Codex has not answered yet.
enum Asked {
    Initialize,
    /// To open the conversation.
    Open,
    Turn,
    /// To end the commands a turn left behind.
    Clean,
    Interrupt,
}

/// An item that has started and not ended.
struct OpenItem {
    /// The keys of its rows: one, or one for each file of a change.
    keys: Vec<String>,
    /// It is a command, which can go on after its turn.
    command: bool,
}

struct CodexCodec {
    /// The worktree as given and as the file system names it.
    roots: Vec<PathBuf>,
    cwd: String,
    next_id: u64,
    asked: HashMap<u64, Asked>,
    /// Codex has answered `initialize`.
    ready: bool,
    /// The conversation is being opened.
    opening: bool,
    thread: Option<String>,
    /// Messages that wait for the conversation to open or the turn to end.
    waiting: VecDeque<String>,
    /// A turn was asked for or runs.
    busy: bool,
    /// The turn that runs was started by a message of ours.
    ours: bool,
    turn: Option<String>,
    /// The turn is to be interrupted as soon as it has an id.
    interrupt_wanted: bool,
    items: HashMap<String, OpenItem>,
    /// The conversations of sub-agents, each with the turn that runs in it.
    subagents: HashMap<String, Option<String>>,
    /// The last turn was cut short and nothing new was started: a sub-agent
    /// that starts now is a late one of that turn.
    cut_short: bool,
}

impl CodexCodec {
    fn new(worktree: &Path) -> Self {
        let mut roots = vec![worktree.to_path_buf()];
        roots.extend(worktree.canonicalize().ok());
        Self {
            roots,
            cwd: worktree.to_string_lossy().into_owned(),
            next_id: 0,
            asked: HashMap::new(),
            ready: false,
            opening: false,
            thread: None,
            waiting: VecDeque::new(),
            busy: false,
            ours: false,
            turn: None,
            interrupt_wanted: false,
            items: HashMap::new(),
            subagents: HashMap::new(),
            cut_short: false,
        }
    }

    fn request(&mut self, asked: Asked, method: &str, params: Value) -> String {
        self.next_id += 1;
        self.asked.insert(self.next_id, asked);
        json!({ "id": self.next_id, "method": method, "params": params }).to_string()
    }

    /// The next line towards an open conversation.
    fn open(&mut self) -> String {
        self.opening = true;
        if !self.ready {
            let params = json!({
                "clientInfo": {
                    "name": "workspace",
                    "title": "Workspace",
                    "version": env!("CARGO_PKG_VERSION"),
                },
                // Needed to end commands (`backgroundTerminals`). It also has
                // Codex say when a command asks for more than the sandbox
                // gives, which must not be kept from the person.
                "capabilities": { "experimentalApi": true },
            });
            return self.request(Asked::Initialize, "initialize", params);
        }
        let params = json!({
            "cwd": self.cwd,
            // The strictest there is: asks before every command and change,
            // unless a rule in the person's settings allows it.
            "approvalPolicy": "untrusted",
            // The person, not a model that reviews on their behalf.
            "approvalsReviewer": "user",
            // Opened with a sandbox that can write, Codex notes down in the
            // person's settings that it trusts the folder, for good. So the
            // sandbox that can write comes with each turn instead.
            "sandbox": "read-only",
        });
        self.request(Asked::Open, "thread/start", params)
    }

    /// The line that starts a turn with the next waiting message, if one can
    /// start now.
    fn next_turn(&mut self) -> Option<String> {
        if self.busy {
            return None;
        }
        let thread = self.thread.clone()?;
        let text = self.waiting.pop_front()?;
        self.busy = true;
        self.ours = true;
        self.cut_short = false;
        let params = json!({
            "threadId": thread,
            "input": [{ "type": "text", "text": text }],
            "approvalPolicy": "untrusted",
            "approvalsReviewer": "user",
            // Files of the worktree and the temporary folders, no network.
            "sandboxPolicy": {
                "type": "workspaceWrite",
                "writableRoots": [],
                "networkAccess": false,
                "excludeTmpdirEnvVar": false,
                "excludeSlashTmp": false,
            },
        });
        Some(self.request(Asked::Turn, "turn/start", params))
    }

    fn interrupt_turn(&mut self, turn: &str) -> String {
        self.interrupt_wanted = false;
        let params = json!({ "threadId": self.thread, "turnId": turn });
        self.request(Asked::Interrupt, "turn/interrupt", params)
    }

    /// Ends the commands a conversation has left running.
    fn clean(&mut self, thread: &str) -> Update {
        let params = json!({ "threadId": thread });
        Update::Send(self.request(Asked::Clean, "thread/backgroundTerminals/clean", params))
    }

    /// Ends what a sub-agent does: its turn, whose end then ends its
    /// commands, or only the commands if it has no turn.
    fn end_subagent(&mut self, thread: &str, turn: Option<&str>) -> Update {
        let Some(turn) = turn else {
            return self.clean(thread);
        };
        let params = json!({ "threadId": thread, "turnId": turn });
        Update::Send(self.request(Asked::Interrupt, "turn/interrupt", params))
    }

    /// Codex says something about the conversation of a sub-agent. What it
    /// writes and does is not shown, but it must end with the turn.
    fn subagent_told(&mut self, method: &str, params: &Value) -> Vec<Update> {
        let Some(thread) = params["threadId"].as_str() else {
            return Vec::new();
        };
        let turn = params["turn"]["id"].as_str();
        match method {
            "turn/started" => {
                self.subagents
                    .insert(thread.into(), turn.map(str::to_string));
                if self.cut_short {
                    return vec![self.end_subagent(thread, turn)];
                }
            }
            "turn/completed" => {
                let known = self.subagents.insert(thread.into(), None).is_some();
                if known && params["turn"]["status"].as_str() != Some("completed") {
                    return vec![self.clean(thread)];
                }
            }
            _ => {}
        }
        Vec::new()
    }

    /// An answer to a request of ours.
    fn answered(&mut self, asked: Asked, message: &Value) -> Vec<Update> {
        let error = message
            .get("error")
            .map(|error| error_text(error).unwrap_or_else(|| "Codex refused".into()));
        match (asked, error) {
            (Asked::Initialize, None) => {
                self.ready = true;
                vec![
                    Update::Send(json!({ "method": "initialized" }).to_string()),
                    Update::Send(self.open()),
                ]
            }
            (Asked::Open, None) => {
                self.opening = false;
                let result = &message["result"];
                let Some(id) = result["thread"]["id"].as_str() else {
                    return self.cannot_open("Codex did not name the conversation".into());
                };
                self.thread = Some(id.to_string());
                let mut updates = vec![Update::ProviderSession(id.to_string())];
                if let Some(model) = result["model"].as_str() {
                    updates.push(Update::Model(model.to_string()));
                }
                // Interrupted before it could begin.
                if std::mem::take(&mut self.interrupt_wanted) && self.waiting.pop_front().is_some()
                {
                    updates.push(turn_end(false, None));
                }
                updates.extend(self.next_turn().map(Update::Send));
                updates
            }
            (Asked::Initialize | Asked::Open, Some(error)) => self.cannot_open(error),
            (Asked::Turn, None) => {
                let turn = message["result"]["turn"]["id"].as_str();
                self.turn_is(turn).into_iter().collect()
            }
            (Asked::Turn, Some(error)) => {
                self.busy = false;
                self.interrupt_wanted = false;
                let mut updates = vec![turn_end(false, Some(error))];
                updates.extend(self.next_turn().map(Update::Send));
                updates
            }
            (Asked::Clean, Some(_)) => vec![Update::Notice {
                text: "Codex did not say that it ended the commands of this turn. \
                       Stop the agent to end them."
                    .into(),
                level: NoticeLevel::Warning,
                once: false,
            }],
            // The turn was over already: its end is on its way or was read.
            (Asked::Interrupt, _) | (Asked::Clean, None) => Vec::new(),
        }
    }

    /// Every message that waits fails with the reason. The next one tries to
    /// open the conversation again.
    fn cannot_open(&mut self, error: String) -> Vec<Update> {
        self.opening = false;
        self.interrupt_wanted = false;
        self.waiting
            .drain(..)
            .map(|_| turn_end(false, Some(error.clone())))
            .collect()
    }

    /// The running turn is this one. A line to write if it is to be
    /// interrupted.
    fn turn_is(&mut self, turn: Option<&str>) -> Option<Update> {
        // Answered after its end was read.
        if !self.busy {
            return None;
        }
        self.turn = Some(turn?.to_string());
        self.interrupt_wanted
            .then(|| Update::Send(self.interrupt_turn(turn.unwrap_or_default())))
    }

    /// Something Codex says without asking for an answer.
    fn told(&mut self, method: &str, params: &Value) -> Vec<Update> {
        if params["threadId"].as_str() != self.thread.as_deref() {
            return self.subagent_told(method, params);
        }
        match method {
            "turn/started" => {
                if !self.busy {
                    self.busy = true;
                    self.ours = false;
                    self.cut_short = false;
                }
                let mut updates = vec![Update::TurnStart];
                updates.extend(self.turn_is(params["turn"]["id"].as_str()));
                updates
            }
            "turn/completed" => self.turn_over(&params["turn"]),
            "item/agentMessage/delta" => {
                match (params["itemId"].as_str(), params["delta"].as_str()) {
                    (Some(key), Some(text)) => vec![Update::TextDelta {
                        key: key.into(),
                        text: text.into(),
                    }],
                    _ => Vec::new(),
                }
            }
            "item/started" => self.item_started(&params["item"]),
            "item/completed" => self.item_ended(&params["item"]),
            "warning" => params["message"]
                .as_str()
                .map(|text| Update::Notice {
                    text: text.chars().take(MAX_ERROR_CHARS).collect(),
                    level: NoticeLevel::Warning,
                    once: true,
                })
                .into_iter()
                .collect(),
            _ => Vec::new(),
        }
    }

    fn turn_over(&mut self, turn: &Value) -> Vec<Update> {
        let ok = turn["status"].as_str() == Some("completed");
        let mut updates = Vec::new();
        if ok {
            // What still runs was left running on purpose.
            self.items.retain(|_, item| item.command);
            for item in self.items.values() {
                updates.extend(
                    item.keys
                        .iter()
                        .map(|key| Update::ToolBackground { key: key.clone() }),
                );
            }
        } else {
            self.items.clear();
            // Before anything new is started, so that it ends nothing else.
            let thread = self.thread.clone().unwrap_or_default();
            updates.push(self.clean(&thread));
            // Codex lets sub-agents go on.
            self.cut_short = true;
            for (thread, turn) in self.subagents.clone() {
                updates.push(self.end_subagent(&thread, turn.as_deref()));
            }
        }
        updates.push(Update::TurnEnd {
            ok,
            error: error_text(&turn["error"]),
            duration_ms: turn["durationMs"].as_u64(),
            cost_usd: None,
            origin: (!self.ours).then(|| "codex".to_string()),
            turn_cost_usd: None,
            output_tokens: None,
            num_turns: None,
        });
        self.busy = false;
        self.turn = None;
        self.interrupt_wanted = false;
        updates.extend(self.next_turn().map(Update::Send));
        updates
    }

    fn item_started(&mut self, item: &Value) -> Vec<Update> {
        let Some(id) = item["id"].as_str() else {
            return Vec::new();
        };
        let mut updates = Vec::new();
        let mut keys = Vec::new();
        let command = item["type"].as_str() == Some("commandExecution");
        if item["type"].as_str() == Some("fileChange") {
            for (index, change) in item["changes"].as_array().into_iter().flatten().enumerate() {
                let key = format!("{id}#{index}");
                keys.push(key.clone());
                updates.push(tool(key, self.file_call(change)));
            }
        } else if let Some(call) = self.call(item) {
            if command {
                let line = item["command"].as_str().unwrap_or_default();
                if adds_worktree(unwrapped(line)) {
                    updates.push(Update::MakesWorktree {
                        key: id.into(),
                        names: Some(bounded_target(unwrapped(line))),
                        for_subagent: false,
                    });
                }
            }
            keys.push(id.to_string());
            updates.push(tool(id.into(), call));
        }
        if !keys.is_empty() {
            self.items.insert(id.into(), OpenItem { keys, command });
        }
        updates
    }

    fn item_ended(&mut self, item: &Value) -> Vec<Update> {
        let Some(id) = item["id"].as_str() else {
            return Vec::new();
        };
        if item["type"].as_str() == Some("agentMessage") {
            return vec![Update::TextEnd {
                key: id.into(),
                text: item["text"].as_str().map(str::to_string),
            }];
        }
        // Not known: it was settled when its turn was interrupted.
        let Some(open) = self.items.remove(id) else {
            return Vec::new();
        };
        let status = match item["status"].as_str() {
            Some("failed") => ToolStatus::Failed,
            Some("declined") => ToolStatus::Denied,
            _ => ToolStatus::Done,
        };
        let changes = item["changes"].as_array();
        open.keys
            .into_iter()
            .enumerate()
            .map(|(index, key)| {
                // A change that was not made is not shown as one.
                let change = changes
                    .and_then(|changes| changes.get(index))
                    .filter(|_| status == ToolStatus::Done)
                    .and_then(file_change);
                let (diff, diff_truncated) = match &change {
                    Some(change) => bounded_hunks(change.hunks.iter().map(|(old, new, lines)| {
                        (*old, *new, lines.iter().map(|line| &**line).collect())
                    })),
                    None => (Vec::new(), false),
                };
                Update::ToolEnd {
                    key,
                    status,
                    added: change.as_ref().map(|change| change.added),
                    removed: change.as_ref().map(|change| change.removed),
                    output: output(item),
                    diff: (!diff.is_empty()).then_some(diff),
                    diff_truncated,
                }
            })
            .collect()
    }

    /// The row of an item that is a call. `None`: it is something else, or
    /// something Codex has learned since this was written.
    fn call(&self, item: &Value) -> Option<ToolCall> {
        let text = |key: &str| item[key].as_str().map(bounded_target);
        let (tool, kind, target) = match item["type"].as_str()? {
            "commandExecution" => (
                "Shell".to_string(),
                ToolKind::Command,
                item["command"]
                    .as_str()
                    .map(|command| bounded_target(unwrapped(command))),
            ),
            "mcpToolCall" => (
                format!("mcp__{}__{}", text("server")?, text("tool")?),
                ToolKind::Other,
                None,
            ),
            "webSearch" => ("WebSearch".into(), ToolKind::Search, text("query")),
            "imageView" => (
                "ViewImage".into(),
                ToolKind::Read,
                item["path"].as_str().map(|path| self.relative(path)),
            ),
            "dynamicToolCall" | "collabAgentToolCall" => (text("tool")?, ToolKind::Other, None),
            _ => return None,
        };
        Some(ToolCall {
            tool,
            kind,
            target,
            description: None,
            summary: None,
        })
    }

    fn file_call(&self, change: &Value) -> ToolCall {
        let (tool, kind) = match change["kind"]["type"].as_str() {
            Some("add") => ("Write", ToolKind::Write),
            Some("delete") => ("Delete", ToolKind::Edit),
            _ => ("Edit", ToolKind::Edit),
        };
        let moved = change["kind"]["move_path"].as_str();
        ToolCall {
            tool: tool.into(),
            kind,
            target: change["path"].as_str().map(|path| self.relative(path)),
            description: None,
            summary: moved.map(|to| format!("Moved to {}", self.relative(to))),
        }
    }

    fn relative(&self, path: &str) -> String {
        let inside = self
            .roots
            .iter()
            .find_map(|root| Path::new(path).strip_prefix(root).ok())
            .filter(|inside| !inside.as_os_str().is_empty());
        bounded_target(&inside.map_or(path.into(), |inside| inside.to_string_lossy()))
    }

    /// The answer that allows nothing, to anything Codex can ask.
    fn refusal(&self, id: &Value, method: &str) -> String {
        let result = match method {
            "item/commandExecution/requestApproval" | "item/fileChange/requestApproval" => {
                json!({ "decision": "decline" })
            }
            // The names these two had before.
            "execCommandApproval" | "applyPatchApproval" => json!({ "decision": "denied" }),
            "item/permissions/requestApproval" => json!({ "permissions": {}, "scope": "turn" }),
            "mcpServer/elicitation/request" => {
                json!({ "action": "decline", "content": null, "_meta": null })
            }
            _ => {
                let error = json!({ "code": METHOD_NOT_FOUND, "message": "not supported" });
                return json!({ "id": id, "error": error }).to_string();
            }
        };
        json!({ "id": id, "result": result }).to_string()
    }
}

impl ChatCodec for CodexCodec {
    fn hello(&mut self) -> Vec<String> {
        vec![self.open()]
    }

    fn decode(&mut self, line: &str) -> Vec<Update> {
        if line.trim().is_empty() {
            return Vec::new();
        }
        let Ok(message) = serde_json::from_str::<Value>(line) else {
            return vec![Update::Malformed];
        };
        match (message["method"].as_str(), message.get("id")) {
            (Some(method), Some(id)) => vec![Update::Send(self.refusal(id, method))],
            (Some(method), None) => self.told(method, &message["params"]),
            (None, Some(id)) => match id.as_u64().and_then(|id| self.asked.remove(&id)) {
                Some(asked) => self.answered(asked, &message),
                None => Vec::new(),
            },
            (None, None) => vec![Update::Malformed],
        }
    }

    fn user_message(&mut self, text: &str) -> String {
        self.waiting.push_back(text.to_string());
        if self.thread.is_none() && !self.opening {
            return self.open();
        }
        self.next_turn().unwrap_or_default()
    }

    fn interrupt(&mut self) -> Option<String> {
        Some(match self.turn.clone() {
            Some(turn) => self.interrupt_turn(&turn),
            None => {
                self.interrupt_wanted = true;
                String::new()
            }
        })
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

    fn has_work(&self) -> bool {
        self.items.values().any(|item| item.command) || self.subagents.values().any(Option::is_some)
    }
}

fn tool(key: String, call: ToolCall) -> Update {
    Update::Tool {
        key,
        call,
        parent: None,
    }
}

fn turn_end(ok: bool, error: Option<String>) -> Update {
    Update::TurnEnd {
        ok,
        error,
        duration_ms: None,
        cost_usd: None,
        origin: None,
        turn_cost_usd: None,
        output_tokens: None,
        num_turns: None,
    }
}

fn error_text(error: &Value) -> Option<String> {
    let text = error["message"].as_str()?.trim();
    (!text.is_empty()).then(|| text.chars().take(MAX_ERROR_CHARS).collect())
}

/// The command itself, of one that Codex runs as `/bin/zsh -lc '<command>'`.
/// Only for a row that says what ran: where quotes make it unclear, it stays
/// as it is.
fn unwrapped(command: &str) -> &str {
    let inner = command.split_once(" -lc ").and_then(|(shell, rest)| {
        if !["zsh", "bash", "sh"].contains(&shell.rsplit('/').next()?) {
            return None;
        }
        let (quote, special): (char, &[char]) = match rest.chars().next()? {
            '\'' => ('\'', &['\'']),
            '"' => ('"', &['"', '\\', '$', '`']),
            _ => return (!rest.contains(['\'', '"', '\\', '$', '`', ' '])).then_some(rest),
        };
        let inner = rest.strip_prefix(quote)?.strip_suffix(quote)?;
        (!inner.contains(special)).then_some(inner)
    });
    inner.unwrap_or(command)
}

/// What a finished call printed or answered.
fn output(item: &Value) -> Option<String> {
    if let Some(text) = item["aggregatedOutput"].as_str() {
        return bounded_output(text);
    }
    if let Some(code) = item["exitCode"].as_i64().filter(|code| *code != 0) {
        return Some(format!("Exit code {code}"));
    }
    if let Some(error) = error_text(&item["error"]) {
        return Some(error);
    }
    let parts = item["result"]["content"].as_array()?;
    let texts: Vec<&str> = parts
        .iter()
        .filter_map(|part| part["text"].as_str())
        .collect();
    bounded_output(&texts.join("\n"))
}

/// The change to one file.
struct Change<'a> {
    /// Where each hunk starts before and after, and its lines, signed.
    hunks: Vec<(u32, u32, Vec<Cow<'a, str>>)>,
    added: u32,
    removed: u32,
}

/// One file of a `fileChange`. A new or deleted file comes as its text, any
/// other as the hunks of a unified diff.
fn file_change(change: &Value) -> Option<Change<'_>> {
    let text = change["diff"].as_str()?;
    let signed = |sign: char| text.lines().map(move |line| format!("{sign}{line}").into());
    let hunks = match change["kind"]["type"].as_str()? {
        "add" => vec![(0, 1, signed('+').collect())],
        "delete" => vec![(1, 0, signed('-').collect())],
        _ => {
            let mut hunks: Vec<(u32, u32, Vec<Cow<str>>)> = Vec::new();
            for line in text.lines() {
                if let Some(header) = line.strip_prefix("@@ ") {
                    let (old, new) = hunk_starts(header);
                    hunks.push((old, new, Vec::new()));
                } else if line.starts_with('\\') {
                    // "\ No newline at end of file"
                } else if let Some((_, _, lines)) = hunks.last_mut() {
                    lines.push(line.into());
                }
            }
            hunks
        }
    };
    let count = |sign: char| {
        let lines = hunks.iter().flat_map(|(_, _, lines)| lines);
        lines.filter(|line| line.starts_with(sign)).count() as u32
    };
    let (added, removed) = (count('+'), count('-'));
    Some(Change {
        hunks,
        added,
        removed,
    })
}

/// Where a hunk starts before and after, from `-1,3 +1,3 @@`.
fn hunk_starts(header: &str) -> (u32, u32) {
    let start = |sign: char| {
        header
            .split_whitespace()
            .find_map(|part| part.strip_prefix(sign))
            .and_then(|range| range.split(',').next())
            .and_then(|line| line.parse().ok())
            .unwrap_or(0)
    };
    (start('-'), start('+'))
}

#[cfg(test)]
#[path = "codex_tests.rs"]
mod tests;
