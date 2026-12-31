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
//! A request for permission is put to the person only if they can be shown
//! all that it allows. Any other is refused, and the chat says so.
//!
//! Everything about permissions is said for this conversation alone: Codex
//! is told to ask, whatever the person's own settings say, and nothing is
//! written to those settings.

use std::borrow::Cow;
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};

use serde_json::{json, Map, Value};

use super::claude::{
    adds_worktree, bounded_hunks, bounded_output, bounded_target, head, MAX_COMMAND_BYTES,
    MAX_JSON_BYTES, MAX_PERMISSION_DESCRIPTION_CHARS, MAX_TARGET_CHARS, MAX_WHOLE_BYTES,
    MAX_WRITE_BYTES,
};
use super::{Beginning, ChatAdapter, ChatCodec, NoticeLevel, ToolCall, Update};
use workspace_protocol::agents::{
    DiffHunk, PermissionDecision, PermissionDetail, ToolKind, ToolStatus,
};

const MAX_ERROR_CHARS: usize = 2000;
/// The error a peer gives for a request it does not know.
const METHOD_NOT_FOUND: i64 = -32601;

pub struct CodexAdapter;

impl ChatAdapter for CodexAdapter {
    fn args(&self) -> Vec<String> {
        vec!["app-server".into()]
    }

    /// The process is the same: it is told which conversation to open.
    fn resume_args(&self, _session_id: &str) -> Option<Vec<String>> {
        Some(Vec::new())
    }

    /// `thread/resume` finds a conversation by its id alone, and is told the
    /// directory to go on in.
    fn resumes_anywhere(&self) -> bool {
        true
    }

    /// Those of the models `codex debug models` lists (0.179.0).
    fn effort_levels(&self) -> &'static [&'static str] {
        &["low", "medium", "high", "xhigh", "max"]
    }

    fn told_in_conversation(&self) -> bool {
        true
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
    /// To add the reason of a "no" to the turn.
    Reason,
    /// For the model and effort in the person's settings.
    Config,
    /// For the models, which say what is the default.
    Models,
    /// To change a setting, and what it is changed to.
    Change(Setting, String),
}

/// A setting of the conversation. `None`: back to the default.
#[derive(Clone)]
enum Setting {
    Model(Option<String>),
    Effort(Option<String>),
}

impl Setting {
    fn update(self, accepted: bool) -> Update {
        match self {
            Setting::Model(model) => Update::ModelChange { model, accepted },
            Setting::Effort(effort) => Update::EffortChange { effort, accepted },
        }
    }
}

/// What Codex uses when it is told nothing.
struct Defaults {
    /// `config/read`.
    config: Value,
    /// `model/list`.
    models: Value,
}

impl Defaults {
    fn model(&self) -> Option<String> {
        let chosen = self.config["model"].as_str();
        let listed = || self.listed(|model| model["isDefault"] == true)?["model"].as_str();
        chosen.or_else(listed).map(str::to_string)
    }

    fn effort(&self, model: Option<&str>) -> Option<String> {
        let chosen = self.config["model_reasoning_effort"].as_str();
        let listed = || {
            self.listed(|one| one["model"].as_str() == model)?["defaultReasoningEffort"].as_str()
        };
        chosen.or_else(listed).map(str::to_string)
    }

    fn listed(&self, wanted: impl Fn(&Value) -> bool) -> Option<&Value> {
        self.models.as_array()?.iter().find(|model| wanted(model))
    }
}

/// A permission request that waits for the person.
struct Waiting {
    /// Codex's id for it, given back with the answer.
    id: Value,
    ask: Ask,
    /// Why Codex asks, in its words.
    why: Option<String>,
    from: Asker,
}

/// The conversation and the turn a request comes from: the chat's own, or
/// those of a sub-agent.
#[derive(Clone)]
struct Asker {
    thread: Option<String>,
    turn: Option<String>,
}

/// What a permission request is about.
enum Ask {
    /// A command: every field of the request that says something about it.
    Command(Map<String, Value>),
    /// Changes to files, and the item they belong to.
    Files { item: String, changes: Vec<Value> },
    /// A tool of an MCP server, and what it is given.
    Tool { name: String, input: Value },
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
    /// What the open `fileChange` items change, also those of sub-agents:
    /// a request to allow one names only the item.
    changes: HashMap<String, Vec<Value>>,
    /// By the id the chat knows them by.
    requests: HashMap<String, Waiting>,
    /// Why the person said no, by Codex's id for the request, until Codex
    /// has taken the answer, and who is to be told.
    reasons: HashMap<String, (Asker, String)>,
    beginning: Beginning,
    /// The model Codex says it uses.
    model: Option<String>,
    /// Settings to change once the conversation is open and the defaults
    /// are known.
    changes_wanted: Vec<Setting>,
    /// The person's settings, while the models are asked for.
    config: Option<Value>,
    defaults: Option<Defaults>,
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
            changes: HashMap::new(),
            requests: HashMap::new(),
            reasons: HashMap::new(),
            beginning: Beginning::default(),
            model: None,
            changes_wanted: Vec::new(),
            config: None,
            defaults: None,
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
        let mut params = json!({
            "cwd": self.cwd,
            "model": self.beginning.model,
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
        let method = match &self.beginning.session {
            Some(session) => {
                params["threadId"] = json!(session);
                // What was said is in the transcript here already.
                params["excludeTurns"] = json!(true);
                "thread/resume"
            }
            None => "thread/start",
        };
        self.request(Asked::Open, method, params)
    }

    /// Changes a setting from the next turn on.
    fn change(&mut self, setting: Setting) -> String {
        self.changes_wanted.push(setting);
        self.next_change().unwrap_or_default()
    }

    /// The line towards the first setting that waits to be changed, unless
    /// one is on its way.
    fn next_change(&mut self) -> Option<String> {
        let thread = self.thread.clone()?;
        let on_its_way =
            |asked: &Asked| matches!(asked, Asked::Config | Asked::Models | Asked::Change(..));
        if self.asked.values().any(on_its_way) {
            return None;
        }
        let setting = self.changes_wanted.first()?.clone();
        // A null leaves it as it is: the default has to be named.
        let (field, value) = match (&setting, &self.defaults) {
            (Setting::Model(Some(model)), _) => ("model", model.clone()),
            (Setting::Effort(Some(effort)), _) => ("effort", effort.clone()),
            (Setting::Model(None), Some(defaults)) => ("model", defaults.model()?),
            (Setting::Effort(None), Some(defaults)) => {
                ("effort", defaults.effort(self.model.as_deref())?)
            }
            (_, None) => {
                let params = json!({ "cwd": self.cwd, "includeLayers": false });
                return Some(self.request(Asked::Config, "config/read", params));
            }
        };
        self.changes_wanted.remove(0);
        let mut params = json!({ "threadId": thread });
        params[field] = json!(value);
        let asked = Asked::Change(setting, value);
        Some(self.request(asked, "thread/settings/update", params))
    }

    /// Goes on with the settings that wait. One whose default Codex did not
    /// tell is given up.
    fn more_changes(&mut self) -> Vec<Update> {
        if let Some(line) = self.next_change() {
            return vec![Update::Send(line)];
        }
        if self.defaults.is_some() && !self.changes_wanted.is_empty() {
            return self.no_changes();
        }
        Vec::new()
    }

    fn no_changes(&mut self) -> Vec<Update> {
        self.changes_wanted
            .drain(..)
            .map(|setting| setting.update(false))
            .collect()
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
            // Of this turn and those after it. Null leaves it as it is.
            "effort": self.beginning.effort.take(),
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
                    self.model = Some(model.to_string());
                    updates.push(Update::Model(model.to_string()));
                }
                updates.extend(self.more_changes());
                // Interrupted before it could begin.
                if std::mem::take(&mut self.interrupt_wanted) && self.waiting.pop_front().is_some()
                {
                    updates.push(turn_end(false, None));
                }
                updates.extend(self.next_turn().map(Update::Send));
                updates
            }
            (Asked::Initialize | Asked::Open, Some(error)) => {
                self.cannot_open(match &self.beginning.session {
                    Some(_) => format!("Codex could not go on with this conversation: {error}"),
                    None => error,
                })
            }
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
            (Asked::Config, None) => {
                self.config = Some(message["result"]["config"].clone());
                vec![Update::Send(self.request(
                    Asked::Models,
                    "model/list",
                    json!({}),
                ))]
            }
            (Asked::Models, None) => {
                self.defaults = Some(Defaults {
                    config: self.config.take().unwrap_or_default(),
                    models: message["result"]["data"].clone(),
                });
                self.more_changes()
            }
            (Asked::Config | Asked::Models, Some(_)) => self.no_changes(),
            (Asked::Change(setting, value), error) => {
                let accepted = error.is_none();
                let mut updates = Vec::new();
                if accepted {
                    updates.push(match &setting {
                        Setting::Model(_) => {
                            self.model = Some(value.clone());
                            Update::Model(value)
                        }
                        Setting::Effort(_) => Update::EffortInUse(Some(value)),
                    });
                }
                updates.push(setting.update(accepted));
                updates.extend(self.more_changes());
                updates
            }
            (Asked::Reason, Some(_)) => vec![Update::Notice {
                text: "Codex was told no, but did not take the reason.".into(),
                level: NoticeLevel::Warning,
                once: false,
            }],
            // The turn was over already: its end is on its way or was read.
            (Asked::Interrupt, _) | (Asked::Clean | Asked::Reason, None) => Vec::new(),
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
        let item = &params["item"];
        match method {
            "item/started" if item["type"].as_str() == Some("fileChange") => {
                self.note_changes(&item["id"], &item["changes"]);
            }
            "item/fileChange/patchUpdated" => {
                return self.changed_meanwhile(&params["itemId"], &params["changes"]);
            }
            "item/completed" => {
                self.changes.remove(item["id"].as_str().unwrap_or_default());
            }
            "serverRequest/resolved" => return self.settled(&params["requestId"]),
            _ => {}
        }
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
        // The end of a turn closes every request in the chat. A sub-agent
        // that goes on still waits for its answer, so it asks anew.
        let (thread, waiting) = (self.thread.clone(), std::mem::take(&mut self.requests));
        for waiting in waiting.into_values() {
            if ok && waiting.from.thread != thread {
                updates.push(self.put_to_person(waiting));
            }
        }
        self.reasons
            .retain(|_, (from, _)| ok && from.thread != thread);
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
                let (diff, diff_truncated) = change
                    .as_ref()
                    .map(|change| change.bounded(false))
                    .unwrap_or_default();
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
        bounded_target(&self.inside(path))
    }

    /// A path as seen from the worktree, whole.
    fn inside(&self, path: &str) -> String {
        let inside = self
            .roots
            .iter()
            .find_map(|root| Path::new(path).strip_prefix(root).ok())
            .filter(|inside| !inside.as_os_str().is_empty());
        inside.map_or(path.into(), |inside| inside.to_string_lossy().into_owned())
    }

    fn note_changes(&mut self, item: &Value, changes: &Value) {
        if let (Some(item), Some(changes)) = (item.as_str(), changes.as_array()) {
            self.changes.insert(item.into(), changes.clone());
        }
    }

    /// A change is not what it was. A request for the old one is refused: the
    /// person saw something else than what would be done.
    fn changed_meanwhile(&mut self, item: &Value, changes: &Value) -> Vec<Update> {
        self.note_changes(item, changes);
        let stale: Vec<String> = self
            .requests
            .iter()
            .filter(|(_, waiting)| {
                matches!(&waiting.ask, Ask::Files { item: of, changes: old }
                    if item.as_str() == Some(of) && changes.as_array() != Some(old))
            })
            .map(|(request, _)| request.clone())
            .collect();
        let mut updates = Vec::new();
        for request_id in stale {
            if let Some(line) = self.answer(&request_id, PermissionDecision::Deny, None, None) {
                updates.push(Update::Send(line));
            }
            updates.push(Update::PermissionCancelled { request_id });
        }
        updates
    }

    /// Codex has an answer to a request, or takes the request back.
    fn settled(&mut self, id: &Value) -> Vec<Update> {
        if let Some((from, reason)) = self.reasons.remove(&id.to_string()) {
            let Some(turn) = from.turn else {
                return Vec::new();
            };
            let params = json!({
                "threadId": from.thread,
                "expectedTurnId": turn,
                "input": [{ "type": "text", "text": reason }],
            });
            return vec![Update::Send(self.request(
                Asked::Reason,
                "turn/steer",
                params,
            ))];
        }
        let known = self.requests.iter().find(|(_, waiting)| waiting.id == *id);
        let Some(request_id) = known.map(|(request, _)| request.clone()) else {
            return Vec::new();
        };
        self.requests.remove(&request_id);
        vec![Update::PermissionCancelled { request_id }]
    }

    /// Something Codex asks. What the person can be shown whole is put to
    /// them, and anything else is refused.
    fn asked_of_person(&mut self, id: &Value, method: &str, params: &Value) -> Vec<Update> {
        let ask = match method {
            "item/commandExecution/requestApproval" => command_asked(params, &self.roots),
            "item/fileChange/requestApproval" => self.change_asked(params),
            "mcpServer/elicitation/request" => tool_asked(params),
            _ => None,
        };
        let Some(ask) = ask else {
            let what = match method {
                "item/commandExecution/requestApproval" | "execCommandApproval" => "run a command",
                "item/fileChange/requestApproval" | "applyPatchApproval" => "change files",
                "item/permissions/requestApproval" => "get more permissions",
                "mcpServer/elicitation/request" => "have a form of an MCP server filled in",
                "item/tool/requestUserInput" => "ask you something",
                _ => return vec![Update::Send(refusal(id, method))],
            };
            return vec![
                Update::Send(refusal(id, method)),
                Update::Notice {
                    text: format!(
                        "Codex wanted to {what} in a way that this chat cannot show in full, \
                         so it was refused. Run Codex in a terminal to answer it there."
                    ),
                    level: NoticeLevel::Warning,
                    once: false,
                },
            ];
        };
        let text = |key: &str| params[key].as_str().map(str::to_string);
        vec![self.put_to_person(Waiting {
            id: id.clone(),
            ask,
            why: params["reason"]
                .as_str()
                .map(|why| why.chars().take(MAX_PERMISSION_DESCRIPTION_CHARS).collect()),
            from: Asker {
                thread: text("threadId"),
                turn: text("turnId"),
            },
        })]
    }

    fn put_to_person(&mut self, waiting: Waiting) -> Update {
        let request_id = uuid::Uuid::new_v4().to_string();
        let update = Update::Permission {
            request_id: request_id.clone(),
            call: self.asked_call(&waiting.ask),
            description: waiting.why.clone(),
            detail: self.detail(&waiting.ask, false),
            // What Codex offers as "always" is a rule that reaches further
            // than this chat.
            suggestions: Vec::new(),
        };
        self.requests.insert(request_id, waiting);
        update
    }

    fn change_asked(&self, params: &Value) -> Option<Ask> {
        // Not only this change, but a whole folder from now on.
        if !params["grantRoot"].is_null() {
            return None;
        }
        let item = params["itemId"].as_str()?;
        let changes = self.changes.get(item)?;
        let known = |change: &Value| {
            change["path"].is_string()
                && change["diff"].is_string()
                && matches!(
                    change["kind"]["type"].as_str(),
                    Some("add" | "delete" | "update")
                )
        };
        (!changes.is_empty() && changes.iter().all(known)).then(|| Ask::Files {
            item: item.into(),
            changes: changes.clone(),
        })
    }

    fn asked_call(&self, ask: &Ask) -> ToolCall {
        let call = |tool: &str, kind, target| ToolCall {
            tool: tool.into(),
            kind,
            target,
            description: None,
            summary: None,
        };
        match ask {
            Ask::Command(asked) => match asked.get("networkApprovalContext") {
                Some(to) => {
                    let part = |key: &str| to[key].as_str().unwrap_or("?").to_string();
                    let url = format!("{}://{}", part("protocol"), part("host"));
                    call("Network", ToolKind::Fetch, Some(bounded_target(&url)))
                }
                None => {
                    let command = asked.get("command").and_then(Value::as_str);
                    call("Shell", ToolKind::Command, command.map(bounded_target))
                }
            },
            Ask::Files { changes, .. } => match changes.as_slice() {
                [change] => self.file_call(change),
                many => {
                    let target = format!("{} files", many.len());
                    call("Edit", ToolKind::Edit, Some(target))
                }
            },
            Ask::Tool { name, .. } => call(name, ToolKind::Other, None),
        }
    }

    /// All that is asked for, cut to fit (with `whole` only at
    /// [`MAX_WHOLE_BYTES`]) and then marked so. `None`: the target says it.
    fn detail(&self, ask: &Ask, whole: bool) -> Option<PermissionDetail> {
        let cut =
            |text: &str, limit: usize| head(text, if whole { MAX_WHOLE_BYTES } else { limit });
        let json = |text: &str| {
            let (text, truncated) = cut(text, MAX_JSON_BYTES);
            Some(PermissionDetail::Json { text, truncated })
        };
        match ask {
            Ask::Command(asked) => {
                let command = asked.get("command").and_then(Value::as_str);
                let Some(command) = command.filter(|_| asked.len() == 1) else {
                    return json(&serde_json::to_string_pretty(asked).unwrap_or_default());
                };
                if command.chars().count() <= MAX_TARGET_CHARS {
                    return None;
                }
                let (text, truncated) = cut(command, MAX_COMMAND_BYTES);
                Some(PermissionDetail::Command { text, truncated })
            }
            Ask::Files { changes, .. } => {
                if let [change] = changes.as_slice() {
                    let path = self.inside(change["path"].as_str().unwrap_or_default());
                    if change["kind"]["type"].as_str() == Some("add") {
                        let text = change["diff"].as_str().unwrap_or_default();
                        let (text, truncated) = cut(text, MAX_WRITE_BYTES);
                        return Some(PermissionDetail::Content {
                            path,
                            text,
                            truncated,
                        });
                    }
                    if let Some(all) = file_change(change).filter(|_| only_hunks(change)) {
                        let (hunks, truncated) = all.bounded(whole);
                        return Some(PermissionDetail::Diff {
                            path,
                            hunks,
                            truncated,
                        });
                    }
                }
                json(&self.patch(changes))
            }
            Ask::Tool { input, .. } => {
                json(&serde_json::to_string_pretty(input).unwrap_or_default())
            }
        }
    }

    /// Changes as one text. Every line of a file has its sign first, so none
    /// can look like the name of another file.
    fn patch(&self, changes: &[Value]) -> String {
        let mut text = String::new();
        for change in changes {
            let name = |path: &str| self.inside(path).replace('\n', "\\n");
            let path = name(change["path"].as_str().unwrap_or_default());
            let kind = &change["kind"];
            let (title, sign) = match kind["type"].as_str() {
                Some("add") => (format!("New file {path}"), "+"),
                Some("delete") => (format!("Delete {path}"), "-"),
                _ => match kind["move_path"].as_str() {
                    Some(to) => (format!("Move {path} to {}", name(to)), ""),
                    None => (format!("Change {path}"), ""),
                },
            };
            text.push_str(&title);
            text.push('\n');
            let lines = change["diff"].as_str().unwrap_or_default();
            for line in lines.split_terminator('\n') {
                let unsigned = sign.is_empty() && !line.starts_with(SIGNS);
                text.push_str(if unsigned { "?" } else { sign });
                text.push_str(line);
                text.push('\n');
            }
            text.push('\n');
        }
        text.trim_end_matches('\n').to_string()
    }
}

impl ChatCodec for CodexCodec {
    fn begin(&mut self, how: Beginning) {
        self.beginning = how;
    }

    fn set_model(&mut self, model: Option<&str>) -> Option<String> {
        Some(self.change(Setting::Model(model.map(str::to_string))))
    }

    fn set_effort(&mut self, effort: Option<&str>) -> Option<String> {
        // Else the first turn would set the old one again.
        self.beginning.effort = None;
        Some(self.change(Setting::Effort(effort.map(str::to_string))))
    }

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
            (Some(method), Some(id)) => self.asked_of_person(id, method, &message["params"]),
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
        request_id: &str,
        decision: PermissionDecision,
        message: Option<&str>,
        _suggestion: Option<&str>,
    ) -> Option<String> {
        let Waiting { id, ask, from, .. } = self.requests.remove(request_id)?;
        let allow = decision == PermissionDecision::Allow;
        let result = match (ask, allow) {
            (Ask::Tool { .. }, true) => json!({ "action": "accept", "content": {}, "_meta": null }),
            (Ask::Tool { .. }, false) => {
                json!({ "action": "decline", "content": null, "_meta": null })
            }
            (_, true) => json!({ "decision": "accept" }),
            (_, false) => json!({ "decision": "decline" }),
        };
        // The answer has no room for a reason: it is added to the turn when
        // Codex has read the answer.
        if let Some(message) = message.filter(|_| !allow) {
            self.reasons
                .insert(id.to_string(), (from, message.to_string()));
        }
        Some(json!({ "id": id, "result": result }).to_string())
    }

    fn whole_request(&self, request_id: &str, _tool: &str) -> Option<PermissionDetail> {
        self.detail(&self.requests.get(request_id)?.ask, true)
    }

    fn has_work(&self) -> bool {
        self.items.values().any(|item| item.command) || self.subagents.values().any(Option::is_some)
    }
}

/// The answer that allows nothing, to anything Codex can ask.
fn refusal(id: &Value, method: &str) -> String {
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

/// The first characters of a line in a unified diff, and of a hunk's header.
const SIGNS: [char; 5] = [' ', '+', '-', '@', '\\'];

/// Fields of a request to run a command that say nothing about what is
/// allowed: ids, times, and other ways to answer. Anything else, also what
/// Codex adds one day, is shown to the person.
const NOT_ABOUT_THE_COMMAND: [&str; 9] = [
    "threadId",
    "turnId",
    "itemId",
    "startedAtMs",
    "approvalId",
    "commandActions",
    "availableDecisions",
    "proposedExecpolicyAmendment",
    "proposedNetworkPolicyAmendments",
];

fn command_asked(params: &Value, roots: &[PathBuf]) -> Option<Ask> {
    let mut asked = params.as_object()?.clone();
    let once = json!("accept");
    if matches!(params["availableDecisions"].as_array(), Some(ways) if !ways.contains(&once)) {
        return None;
    }
    // The same command again, this time without the sandbox. Codex says so
    // in the reason, and must.
    if !params["approvalId"].is_null() && !params["reason"].is_string() {
        return None;
    }
    asked.retain(|key, value| {
        let usual = match key.as_str() {
            "kind" => value == "command",
            "environmentId" => value == "local",
            "cwd" => value
                .as_str()
                .is_some_and(|cwd| roots.iter().any(|root| root == Path::new(cwd))),
            _ => false,
        };
        !usual && !value.is_null() && !NOT_ABOUT_THE_COMMAND.contains(&key.as_str())
    });
    (asked.contains_key("command") || asked.contains_key("networkApprovalContext"))
        .then_some(Ask::Command(asked))
}

/// A request to use a tool of an MCP server comes as a form with nothing to
/// fill in. `None` for a real form.
fn tool_asked(params: &Value) -> Option<Ask> {
    let about = params["_meta"].as_object()?;
    let empty = params["requestedSchema"]["properties"]
        .as_object()?
        .is_empty();
    if about.get("codex_approval_kind")? != "mcp_tool_call" || !empty {
        return None;
    }
    let name = format!(
        "mcp__{}__{}",
        params["serverName"].as_str()?,
        about.get("tool_name")?.as_str()?
    );
    if name.chars().count() > MAX_TARGET_CHARS {
        return None;
    }
    let input = about.get("tool_params").cloned().unwrap_or_default();
    Some(Ask::Tool { name, input })
}

/// True if the hunks of a change say all of it: the file stays where it is,
/// and there is no line that is not one of a hunk (such as "\\ No newline at
/// end of file").
fn only_hunks(change: &Value) -> bool {
    let text = change["diff"].as_str().unwrap_or_default();
    let kind = &change["kind"];
    kind["type"] == "update"
        && kind["move_path"].is_null()
        && text.starts_with("@@ ")
        && text
            .split_terminator('\n')
            .all(|line| line.starts_with([' ', '+', '-']) || line.starts_with("@@ "))
}

/// The change to one file.
struct Change<'a> {
    /// Where each hunk starts before and after, and its lines, signed.
    hunks: Vec<(u32, u32, Vec<Cow<'a, str>>)>,
    added: u32,
    removed: u32,
}

impl Change<'_> {
    fn bounded(&self, whole: bool) -> (Vec<DiffHunk>, bool) {
        let hunks = self.hunks.iter().map(|(old, new, lines)| {
            let lines = lines.iter().map(|line| &**line).collect();
            (*old, *new, lines)
        });
        bounded_hunks(hunks, whole)
    }
}

/// One file of a `fileChange`. A new or deleted file comes as its text, any
/// other as the hunks of a unified diff.
fn file_change(change: &Value) -> Option<Change<'_>> {
    let text = change["diff"].as_str()?;
    let signed = |sign: char| {
        text.split_terminator('\n')
            .map(move |line| format!("{sign}{line}").into())
    };
    let hunks = match change["kind"]["type"].as_str()? {
        "add" => vec![(0, 1, signed('+').collect())],
        "delete" => vec![(1, 0, signed('-').collect())],
        _ => {
            let mut hunks: Vec<(u32, u32, Vec<Cow<str>>)> = Vec::new();
            for line in text.split_terminator('\n') {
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
