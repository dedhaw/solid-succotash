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
//! - Interrupting a turn leaves its commands and its sub-agents running. They
//!   are ended with requests of their own.
//! - Sub-agents have conversations of their own, told about in between.
//!
//! A request for permission is put to the person only if they can be shown
//! all that it allows. Any other is refused, and the chat says so.
//!
//! Everything about permissions is said for this conversation alone: Codex
//! is told to ask, whatever the person's own settings say, and nothing is
//! written to those settings.

use std::borrow::Cow;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::hash::{DefaultHasher, Hash, Hasher};
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc::{channel, Receiver};
use std::time::Duration;

use serde_json::{json, Map, Value};

use super::claude::{
    adds_worktree, bounded_hunks, bounded_output, bounded_target, commands, head,
    one_line as short_line, MAX_COMMAND_BYTES, MAX_JSON_BYTES, MAX_OPTION_DESCRIPTION_CHARS,
    MAX_OPTION_LABEL_CHARS, MAX_PERMISSION_DESCRIPTION_CHARS, MAX_QUESTIONS, MAX_QUESTION_CHARS,
    MAX_QUESTION_HEADER_CHARS, MAX_QUESTION_OPTIONS, MAX_SUMMARY_CHARS, MAX_TARGET_CHARS,
    MAX_WHOLE_BYTES, MAX_WRITE_BYTES,
};
use super::{
    mcp, plan, Beginning, ChatAdapter, ChatCodec, CopyUpTo, ImageData, NoticeLevel,
    SubagentProgress, ToolCall, Update,
};
use workspace_protocol::agents::{
    ActivityKind, ChatActivity, ChatMode, ChatQuestion, ContextUsage, DiffHunk, PermissionDecision,
    PermissionDetail, QuestionOption, RateLimit, ToolKind, ToolStatus,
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

    fn fork_args(&self, _session_id: &str, _at: Option<&str>) -> Option<Vec<String>> {
        Some(Vec::new())
    }

    /// `thread/resume` finds a conversation by its id alone, and is told the
    /// directory to go on in.
    fn resumes_anywhere(&self) -> bool {
        true
    }

    fn takes_images(&self) -> bool {
        true
    }

    /// Those of the models `codex debug models` lists (0.179.0).
    fn effort_levels(&self) -> &'static [&'static str] {
        &["low", "medium", "high", "xhigh", "max"]
    }

    fn told_in_conversation(&self) -> bool {
        true
    }

    fn default_mode(&self) -> Option<ChatMode> {
        Some(ChatMode::Ask)
    }

    /// No Auto: what Codex has like it runs commands without asking
    /// (ADR-017).
    fn modes(&self) -> &'static [ChatMode] {
        &[ChatMode::Ask, ChatMode::AcceptEdits, ChatMode::Plan]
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
    /// To interrupt this turn.
    Interrupt(String),
    /// To add the reason of a "no" to the turn.
    Reason,
    /// For the model and effort in the person's settings.
    Config,
    /// For the models, which say what is the default.
    Models,
    /// Which skills there are.
    Skills,
    /// How the MCP servers are.
    McpServers,
    /// To connect again to those that failed.
    McpReload,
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
    /// What the person should know beside what is asked.
    note: Option<String>,
    from: Asker,
    /// The item it is about, which has a row or more in the chat.
    item: Option<String>,
}

/// The conversation and the turn a request comes from: the chat's own, or
/// those of a sub-agent.
#[derive(Clone)]
struct Asker {
    thread: Option<String>,
    turn: Option<String>,
}

/// What an open `fileChange` item changes.
struct Changes {
    changes: Vec<Value>,
    /// Tells which files it would replace. `None`: nobody looks.
    there: Option<Receiver<Vec<String>>>,
}

/// A tool of an MCP server that Codex calls, as Codex says itself.
struct ToolUse {
    server: String,
    tool: String,
    input: Value,
    /// It was asked for. Codex does that once, before it calls the server.
    asked: bool,
}

/// What a permission request is about.
enum Ask {
    /// A command: every field of the request that says something about it.
    Command(Map<String, Value>),
    /// Changes to files, and the item they belong to.
    Files { item: String, changes: Vec<Value> },
    /// A tool of an MCP server, and what it is given.
    Tool {
        item: String,
        name: String,
        server: String,
        input: Value,
        /// The server says that the tool can destroy something.
        destroys: bool,
    },
    /// Not a permission: Codex has the person choose. With Codex's id for
    /// each question.
    Question {
        ids: Vec<String>,
        questions: Vec<ChatQuestion>,
    },
}

/// An item that has started and not ended.
struct OpenItem {
    /// The keys of its rows: one, or one for each file of a change.
    keys: Vec<String>,
    /// It is a command, which can go on after its turn.
    command: bool,
    /// The conversation of the sub-agent it belongs to.
    thread: Option<String>,
}

/// The last turn of a sub-agent. Each is a row of its own in the chat.
#[derive(Default)]
struct SubagentTurn {
    /// The turn that runs.
    turn: Option<String>,
    /// The turn of the chat it belongs to.
    root: Option<String>,
    /// The key of its row, once it has one and until it is over.
    row: Option<String>,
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
    /// What each of them is made of, for `input`.
    waiting: VecDeque<Vec<Value>>,
    /// A turn was asked for or runs.
    busy: bool,
    /// The turn that runs was started by a message of ours.
    ours: bool,
    turn: Option<String>,
    /// The turn is to be interrupted as soon as it has an id.
    interrupt_wanted: bool,
    items: HashMap<String, OpenItem>,
    /// What the open `fileChange` items change, by conversation and item: a
    /// request to allow one names only the item.
    changes: HashMap<(String, String), Changes>,
    /// The tools of MCP servers that are being called, by conversation and
    /// item.
    tools: HashMap<(String, String), ToolUse>,
    /// By the id the chat knows them by.
    requests: HashMap<String, Waiting>,
    /// Why the person said no, by Codex's id for the request, until Codex
    /// has taken the answer, and who is to be told.
    reasons: HashMap<String, (Asker, String)>,
    beginning: Beginning,
    /// What is asked about. Read when Codex asks, so that a change holds at
    /// once, also in a turn that runs.
    mode: ChatMode,
    /// The conversation can still be in Codex's plan mode, which it keeps
    /// until a turn says otherwise, also when it is opened again.
    leave_plan: bool,
    /// The model Codex says it uses.
    model: Option<String>,
    /// The effort it says it uses. `None`: the model's own.
    effort: Option<String>,
    /// Settings to change once the conversation is open and the defaults
    /// are known.
    changes_wanted: Vec<Setting>,
    /// The person's settings, while the models are asked for.
    config: Option<Value>,
    defaults: Option<Defaults>,
    /// The sub-agents, by conversation.
    subagents: HashMap<String, SubagentTurn>,
    /// The last plan of each conversation, as a hash: only to see a repeat.
    plans: HashMap<String, u64>,
    /// The last turn was cut short and nothing new was started: a sub-agent
    /// that starts now is a late one of that turn.
    cut_short: bool,
    /// The turns that Codex was asked to interrupt.
    interrupted: HashSet<String>,
    /// The turns that were cut short, with what sub-agents do for them.
    cut_turns: HashSet<String>,
    /// The path of each skill, by its name. `None`: not known yet.
    skills: Option<HashMap<String, String>>,
    /// Codex has said something about its MCP servers since the list of them
    /// was last asked for. One without servers never does.
    mcp_news: bool,
    /// That list is on its way.
    mcp_asked: bool,
    /// The usage limits by their id, each with all that Codex has said of it.
    limits: BTreeMap<String, Value>,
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
            tools: HashMap::new(),
            skills: None,
            mcp_news: false,
            mcp_asked: false,
            limits: BTreeMap::new(),
            requests: HashMap::new(),
            reasons: HashMap::new(),
            beginning: Beginning::default(),
            mode: ChatMode::Ask,
            leave_plan: false,
            model: None,
            effort: None,
            changes_wanted: Vec::new(),
            config: None,
            defaults: None,
            subagents: HashMap::new(),
            plans: HashMap::new(),
            cut_short: false,
            interrupted: HashSet::new(),
            cut_turns: HashSet::new(),
        }
    }

    fn request(&mut self, asked: Asked, method: &str, params: Value) -> String {
        self.next_id += 1;
        self.asked.insert(self.next_id, asked);
        json!({ "id": self.next_id, "method": method, "params": params }).to_string()
    }

    fn asked_for_skills(&self, id: &Value) -> bool {
        let asked = id.as_u64().and_then(|id| self.asked.get(&id));
        matches!(asked, Some(Asked::Skills))
    }

    fn ask_skills(&mut self) -> String {
        let params = json!({ "cwds": [self.cwd] });
        self.request(Asked::Skills, "skills/list", params)
    }

    /// The skills that can be used, and what the person can type for them.
    fn skills_known(&mut self, answer: &Value) -> Update {
        let entries = answer["data"].as_array().into_iter().flatten();
        let skills: Vec<&Value> = entries
            .filter_map(|entry| entry["skills"].as_array())
            .flatten()
            .filter(|skill| skill["enabled"] == true)
            .collect();
        let mut list = vec![json!({
            "name": COMPACT,
            "description": "Replace the conversation so far with a summary, to make room",
        })];
        list.extend(skills.iter().map(|skill| {
            let short = &skill["interface"]["shortDescription"];
            let description = if short.is_string() { short } else { &skill["description"] };
            json!({ "name": skill["name"], "description": description, "argumentHint": "[message]" })
        }));
        let commands = commands(&Value::Array(list)).unwrap_or_default();
        let mut paths = HashMap::new();
        for skill in skills {
            if let (Some(name), Some(path)) = (skill["name"].as_str(), skill["path"].as_str()) {
                // The first of a name is the one in the list.
                paths.entry(name.to_string()).or_insert(path.to_string());
            }
        }
        self.skills = Some(paths);
        Update::Commands(commands)
    }

    fn ask_mcp_servers(&mut self) -> String {
        (self.mcp_news, self.mcp_asked) = (false, true);
        let params = json!({
            "threadId": self.thread,
            "detail": "toolsAndAuthOnly",
            "limit": mcp::MAX_SERVERS,
        });
        self.request(Asked::McpServers, "mcpServerStatus/list", params)
    }

    /// Asks for the list if there is news, once at a time.
    fn look_at_mcp_servers(&mut self) -> Option<Update> {
        let ask = self.mcp_news && !self.mcp_asked && self.thread.is_some();
        ask.then(|| Update::Send(self.ask_mcp_servers()))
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
            // The strictest there is: asks before a command starts or a file changes,
            // unless a rule in the person's settings allows it.
            "approvalPolicy": "untrusted",
            // The person, not a model that reviews on their behalf.
            "approvalsReviewer": "user",
            // Opened with a sandbox that can write, Codex notes down in the
            // person's settings that it trusts the folder, for good. So the
            // sandbox that can write comes with each turn instead.
            "sandbox": "read-only",
            // Without it Codex asks the person nothing outside its plan mode.
            "config": { "features": { QUESTIONS: true } },
        });
        let method = match &self.beginning.session {
            Some(session) => {
                params["threadId"] = json!(session);
                // What was said is in the transcript here already.
                params["excludeTurns"] = json!(true);
                match &self.beginning.copy {
                    Some(up_to) => {
                        if let CopyUpTo::At(turn) = up_to {
                            params["lastTurnId"] = json!(turn);
                        }
                        "thread/fork"
                    }
                    None => "thread/resume",
                }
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
        let command = typed_command(self.waiting.front()?).map(str::to_string);
        if command.is_some() && self.skills.is_none() {
            // Goes out with the answer, which says what it stands for.
            return None;
        }
        let mut input = self.waiting.pop_front()?;
        self.busy = true;
        self.ours = true;
        self.cut_short = false;
        if input.len() == 1 && input[0]["text"].as_str().map(str::trim) == Some("/compact") {
            let params = json!({ "threadId": thread });
            return Some(self.request(Asked::Turn, "thread/compact/start", params));
        }
        if let Some(name) = command {
            let path = self.skills.as_ref().and_then(|skills| skills.get(&name));
            input.extend(path.map(|path| json!({ "type": "skill", "name": name, "path": path })));
        }
        let effort = self.beginning.effort.take();
        self.effort = effort.clone().or(self.effort.take());
        let sandbox = if self.mode == ChatMode::Plan {
            json!({ "type": "readOnly", "networkAccess": false })
        } else {
            // Files of the worktree and the temporary folders, no network.
            json!({
                "type": "workspaceWrite",
                "writableRoots": [],
                "networkAccess": false,
                "excludeTmpdirEnvVar": false,
                "excludeSlashTmp": false,
            })
        };
        let mut params = json!({
            "threadId": thread,
            "input": input,
            // Of this turn and those after it. Null leaves it as it is.
            "effort": effort,
            // In every mode: Codex has no policy that asks about commands but
            // not about files. In Accept edits the codec answers those.
            "approvalPolicy": "untrusted",
            "approvalsReviewer": "user",
            "sandboxPolicy": sandbox,
        });
        if let Some(mode) = self.collaboration_mode() {
            params["collaborationMode"] = mode;
        }
        Some(self.request(Asked::Turn, "turn/start", params))
    }

    /// What a turn says about Codex's plan mode, if it has to. It replaces the
    /// model and the effort, so it names those in use, or on their way.
    fn collaboration_mode(&mut self) -> Option<Value> {
        let plans = self.mode == ChatMode::Plan;
        if !plans && !self.leave_plan {
            return None;
        }
        let (mut model, mut effort) = (self.model.clone()?, self.effort.clone());
        for asked in self.asked.values() {
            match asked {
                Asked::Change(Setting::Model(_), value) => model = value.clone(),
                Asked::Change(Setting::Effort(_), value) => effort = Some(value.clone()),
                _ => {}
            }
        }
        self.leave_plan = plans;
        Some(json!({
            "mode": if plans { "plan" } else { "default" },
            "settings": {
                "model": model,
                "reasoning_effort": effort,
                // Codex's own for the mode.
                "developer_instructions": null,
            },
        }))
    }

    fn interrupt_turn(&mut self, turn: &str) -> String {
        self.interrupt_wanted = false;
        let thread = self.thread.clone().unwrap_or_default();
        self.interrupt_in(&thread, turn)
    }

    /// Ends the commands a conversation has left running.
    fn clean(&mut self, thread: &str) -> Update {
        let params = json!({ "threadId": thread });
        Update::Send(self.request(Asked::Clean, "thread/backgroundTerminals/clean", params))
    }

    /// Ends what a sub-agent does: its turn, whose end then ends its
    /// commands, or only the commands if it has no turn.
    fn end_subagent(&mut self, thread: &str) -> Update {
        match self.subagents.get(thread).and_then(|one| one.turn.clone()) {
            Some(turn) => Update::Send(self.interrupt_in(thread, &turn)),
            None => self.clean(thread),
        }
    }

    fn interrupt_in(&mut self, thread: &str, turn: &str) -> String {
        self.interrupted.insert(turn.into());
        let params = json!({ "threadId": thread, "turnId": turn });
        self.request(Asked::Interrupt(turn.into()), "turn/interrupt", params)
    }

    /// The row of a sub-agent's turn, made if there is none yet.
    fn subagent_row(&mut self, thread: &str, task: Option<&str>) -> (String, Option<Update>) {
        let one = self.subagents.entry(thread.into()).or_default();
        if let Some(row) = &one.row {
            return (row.clone(), None);
        }
        let row = one.turn.clone().unwrap_or_else(|| thread.into());
        one.row = Some(row.clone());
        let made = Update::Subagent {
            key: row.clone(),
            name: "Sub-agent".into(),
            description: task.map(bounded_target),
            prompt: task.map(str::to_string),
            parent: None,
            background: false,
        };
        (row, Some(made))
    }

    /// Codex says something about the conversation of a sub-agent.
    fn subagent_told(&mut self, method: &str, params: &Value) -> Vec<Update> {
        let Some(thread) = params["threadId"].as_str() else {
            return Vec::new();
        };
        let item = &params["item"];
        match method {
            "turn/started" => {
                let turn = params["turn"]["id"].as_str().map(str::to_string);
                let root = params["turn"]["rootTurnId"].as_str().map(str::to_string);
                // Also when the next turn has begun in the meantime.
                let late = root.as_ref().is_some_and(|it| self.cut_turns.contains(it));
                let row = None;
                self.subagents
                    .insert(thread.into(), SubagentTurn { turn, root, row });
                if self.cut_short || late {
                    return vec![self.end_subagent(thread)];
                }
                Vec::new()
            }
            "turn/completed" if self.subagents.contains_key(thread) => {
                self.subagent_over(thread, params["turn"]["status"].as_str())
            }
            // One that is being ended has no row any more.
            _ if self.cut_short => Vec::new(),
            "item/started" if item["type"] == "userMessage" => {
                let task = item["content"][0]["text"].as_str();
                self.subagent_row(thread, task).1.into_iter().collect()
            }
            "item/started" => {
                let (row, made) = self.subagent_row(thread, None);
                let mut updates: Vec<Update> = made.into_iter().collect();
                updates.extend(self.item_started(item, Some((thread, &row))));
                updates
            }
            "item/completed" if item["type"] == "agentMessage" => {
                let (parent, made) = self.subagent_row(thread, None);
                let text = item["text"].as_str().unwrap_or_default().to_string();
                let mut updates: Vec<Update> = made.into_iter().collect();
                updates.push(Update::SubagentText { parent, text });
                updates
            }
            "item/completed" => self.item_ended(item),
            "item/commandExecution/terminalInteraction" => {
                let (row, made) = self.subagent_row(thread, None);
                let mut updates: Vec<Update> = made.into_iter().collect();
                updates.extend(self.typed(params, Some(row)));
                updates
            }
            "turn/plan/updated" => {
                let (row, made) = self.subagent_row(thread, None);
                let mut updates: Vec<Update> = made.into_iter().collect();
                updates.extend(self.planned(params, Some(row)));
                updates
            }
            _ => Vec::new(),
        }
    }

    fn subagent_over(&mut self, thread: &str, status: Option<&str>) -> Vec<Update> {
        let ok = status == Some("completed");
        let ended = self
            .subagents
            .insert(thread.into(), SubagentTurn::default());
        let mut updates = Vec::new();
        let mut left = Vec::new();
        self.items.retain(|_, item| {
            let its = item.thread.as_deref() == Some(thread);
            if its {
                left.extend(item.keys.iter().map(|key| (key.clone(), item.command)));
            }
            !its || (ok && item.command)
        });
        for (key, command) in left {
            updates.push(if ok && command {
                Update::ToolBackground { key }
            } else {
                ended_as(key, ToolStatus::Stopped)
            });
        }
        if let Some(row) = ended.and_then(|one| one.row) {
            updates.push(ended_as(
                row,
                match status {
                    Some("completed") => ToolStatus::Done,
                    Some("interrupted") => ToolStatus::Stopped,
                    _ => ToolStatus::Failed,
                },
            ));
        }
        if !ok {
            updates.push(self.clean(thread));
        }
        updates
    }

    /// Input for a command that runs. Codex does not ask about it (inside
    /// its sandbox) and tells it afterwards: it gets a row.
    fn typed(&mut self, params: &Value, parent: Option<String>) -> Vec<Update> {
        let text = params["stdin"].as_str().unwrap_or_default();
        // Without any it only looks at what the command has printed.
        if text.is_empty() {
            return Vec::new();
        }
        let shown = text.strip_suffix('\n').unwrap_or(text);
        let shown = if shown.contains(char::is_control) {
            shown.escape_debug().to_string()
        } else {
            shown.to_string()
        };
        self.next_id += 1;
        let key = format!("typed-{}", self.next_id);
        let call = ToolCall {
            tool: "Input".into(),
            kind: ToolKind::Command,
            target: Some(bounded_target(&shown)),
            description: Some("Typed into a command that was running".into()),
            summary: None,
        };
        vec![
            Update::Tool {
                key: key.clone(),
                call,
                parent,
            },
            ended_as(key, ToolStatus::Done),
        ]
    }

    /// The steps the agent works by, or how far it is with them: a row, as for
    /// Claude Code's task list. Nobody is asked to agree to it.
    fn planned(&mut self, params: &Value, parent: Option<String>) -> Vec<Update> {
        let (Some(thread), Some(steps)) = (params["threadId"].as_str(), params["plan"].as_array())
        else {
            return Vec::new();
        };
        let mut hash = DefaultHasher::new();
        params["plan"].hash(&mut hash);
        let hash = hash.finish();
        if self.plans.insert(thread.into(), hash) == Some(hash) || steps.is_empty() {
            return Vec::new();
        }
        let now = short_line(&plan::progress(steps, "step"), MAX_SUMMARY_CHARS);
        self.next_id += 1;
        let key = format!("plan-{}", self.next_id);
        let mut updates = Vec::new();
        if let Some(key) = parent.clone() {
            let progress = SubagentProgress {
                activity: Some(now.clone()),
                ..Default::default()
            };
            updates.push(Update::SubagentProgress { key, progress });
        }
        let call = ToolCall {
            tool: "Plan".into(),
            kind: ToolKind::Other,
            target: None,
            description: None,
            summary: Some(now),
        };
        updates.push(Update::Tool {
            key: key.clone(),
            call,
            parent,
        });
        updates.push(Update::ToolEnd {
            key,
            status: ToolStatus::Done,
            added: None,
            removed: None,
            output: bounded_output(&plan::listed(steps, "step")),
            diff: None,
            diff_truncated: false,
        });
        updates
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
                    Update::Send(self.ask_skills()),
                ]
            }
            (Asked::Open, None) => {
                self.opening = false;
                let result = &message["result"];
                let Some(id) = result["thread"]["id"].as_str() else {
                    return self.cannot_open("Codex did not name the conversation".into());
                };
                if self.beginning.copy.is_some() && self.beginning.session.as_deref() == Some(id) {
                    return self.cannot_open("Codex opened the conversation, not a copy".into());
                }
                self.thread = Some(id.to_string());
                let mut updates = vec![Update::ProviderSession(id.to_string())];
                if let Some(model) = result["model"].as_str() {
                    self.model = Some(model.to_string());
                    updates.push(Update::Model(model.to_string()));
                }
                self.effort = result["reasoningEffort"].as_str().map(str::to_string);
                updates.extend(self.more_changes());
                // Interrupted before it could begin.
                if std::mem::take(&mut self.interrupt_wanted) && self.waiting.pop_front().is_some()
                {
                    updates.push(turn_end(false, None));
                }
                updates.extend(self.next_turn().map(Update::Send));
                updates.extend(self.look_at_mcp_servers());
                updates
            }
            (Asked::Initialize | Asked::Open, Some(error)) => {
                self.cannot_open(match &self.beginning.session {
                    Some(_) if self.beginning.copy.is_some() => {
                        format!("Codex could not copy the conversation: {error}")
                    }
                    Some(_) => format!("Codex could not go on with this conversation: {error}"),
                    None => error,
                })
            }
            // It names the turn, but Codex refuses to interrupt that before
            // it has said `turn/started`.
            (Asked::Turn, None) => Vec::new(),
            (Asked::Turn, Some(error)) => {
                self.busy = false;
                self.interrupt_wanted = false;
                // Whether it took the mode is not known.
                self.leave_plan = true;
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
                        Setting::Effort(_) => {
                            self.effort = Some(value.clone());
                            Update::EffortInUse(Some(value))
                        }
                    });
                }
                updates.push(setting.update(accepted));
                updates.extend(self.more_changes());
                updates
            }
            (Asked::Skills, error) => {
                let mut updates = Vec::new();
                if error.is_none() {
                    updates.push(self.skills_known(&message["result"]));
                }
                // Without a list, what waits goes out as it was written.
                self.skills.get_or_insert_default();
                // Interrupted while it waited for this.
                let waits = !self.busy && self.thread.is_some();
                if waits && std::mem::take(&mut self.interrupt_wanted) {
                    let dropped = self.waiting.pop_front();
                    updates.extend(dropped.map(|_| turn_end(false, None)));
                }
                updates.extend(self.next_turn().map(Update::Send));
                updates
            }
            (Asked::McpServers, error) => {
                self.mcp_asked = false;
                let servers = mcp::codex_servers(&message["result"]).filter(|_| error.is_none());
                let mut updates: Vec<Update> = servers.map(Update::Mcp).into_iter().collect();
                updates.extend(self.look_at_mcp_servers());
                updates
            }
            // Whether it worked is in the list.
            (Asked::McpReload, _) => vec![Update::Send(self.ask_mcp_servers())],
            (Asked::Reason, Some(_)) => vec![Update::Notice {
                text: "Codex was told no, but did not take the reason.".into(),
                level: NoticeLevel::Warning,
                once: false,
            }],
            (Asked::Interrupt(turn), Some(error)) if self.runs(&turn) => vec![Update::Notice {
                text: format!(
                    "Codex did not interrupt its work: {error}. Stop the agent to end it."
                ),
                level: NoticeLevel::Warning,
                once: false,
            }],
            // An error: the turn was over already.
            (Asked::Interrupt(_), _) | (Asked::Clean | Asked::Reason, None) => Vec::new(),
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

    /// True if this turn of the chat or of a sub-agent has not ended.
    fn runs(&self, turn: &str) -> bool {
        let of_subagents = self.subagents.values().map(|one| &one.turn);
        of_subagents
            .chain([&self.turn])
            .any(|one| one.as_deref() == Some(turn))
    }

    /// The running turn is this one. A line to write if it is to be
    /// interrupted.
    fn turn_is(&mut self, turn: Option<&str>) -> Option<Update> {
        self.turn = Some(turn?.to_string());
        self.interrupt_wanted
            .then(|| Update::Send(self.interrupt_turn(turn.unwrap_or_default())))
    }

    /// Something Codex says without asking for an answer.
    fn told(&mut self, method: &str, params: &Value) -> Vec<Update> {
        let item = &params["item"];
        match method {
            "item/started" if item["type"].as_str() == Some("fileChange") => {
                let (thread, changes) = (&params["threadId"], &item["changes"]);
                let mut updates = self.changed_meanwhile(thread, &item["id"], changes);
                updates.extend(self.passed_on(method, params));
                return updates;
            }
            "item/started" if item["type"] == "mcpToolCall" => {
                let text = |key: &str| item[key].as_str().unwrap_or_default().to_string();
                if let Some(of) = item_of(&params["threadId"], &item["id"]) {
                    let call = ToolUse {
                        server: text("server"),
                        tool: text("tool"),
                        input: item["arguments"].clone(),
                        asked: false,
                    };
                    self.tools.insert(of, call);
                }
            }
            "item/fileChange/patchUpdated" => {
                let (thread, item) = (&params["threadId"], &params["itemId"]);
                return self.changed_meanwhile(thread, item, &params["changes"]);
            }
            "item/completed" => {
                if let Some(of) = item_of(&params["threadId"], &item["id"]) {
                    self.changes.remove(&of);
                    self.tools.remove(&of);
                }
            }
            "serverRequest/resolved" => return self.settled(&params["requestId"]),
            "skills/changed" => return vec![Update::Send(self.ask_skills())],
            // Can come before the conversation is known by its id.
            "mcpServer/startupStatus/updated" => {
                let own =
                    self.thread.is_none() || params["threadId"].as_str() == self.thread.as_deref();
                self.mcp_news |= own;
                return self.look_at_mcp_servers().into_iter().collect();
            }
            // The account's, so it names no conversation.
            "account/rateLimits/updated" => {
                let news = &params["rateLimits"];
                let id = news["limitId"].as_str().unwrap_or(ACCOUNT_LIMIT);
                if !self.limits.contains_key(id) && self.limits.len() >= MAX_LIMITS {
                    return Vec::new();
                }
                let known = self.limits.entry(id.to_string()).or_default();
                merge(known, news);
                let limits = limits(known);
                return Vec::from_iter((!limits.is_empty()).then_some(Update::Limits(limits)));
            }
            _ => {}
        }
        self.passed_on(method, params)
    }

    /// To the chat, or to the sub-agent whose conversation it is about.
    fn passed_on(&mut self, method: &str, params: &Value) -> Vec<Update> {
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
            // The plan that a turn in plan mode ends with, in Markdown.
            "item/plan/delta" => match (params["itemId"].as_str(), params["delta"].as_str()) {
                (Some(key), Some(text)) => vec![Update::TextDelta {
                    key: key.into(),
                    text: text.into(),
                }],
                _ => Vec::new(),
            },
            "item/started" if compacts(&params["item"]) => {
                vec![Update::Activity(Some(ChatActivity {
                    kind: ActivityKind::Compacting,
                    tokens: None,
                }))]
            }
            "item/completed" if compacts(&params["item"]) => vec![
                Update::Activity(None),
                Update::Notice {
                    text: "The conversation was compacted.".into(),
                    level: NoticeLevel::Info,
                    once: false,
                },
            ],
            "item/started" => self.item_started(&params["item"], None),
            "item/commandExecution/terminalInteraction" => self.typed(params, None),
            "turn/plan/updated" => self.planned(params, None),
            "item/completed" => self.item_ended(&params["item"]),
            "thread/tokenUsage/updated" => context(&params["tokenUsage"]).into_iter().collect(),
            "warning" => params["message"]
                .as_str()
                // Only about what is switched on here: not the person's doing.
                .filter(|text| !text.starts_with(&format!("{UNFINISHED}{QUESTIONS}.")))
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
        // Before the end is said, with which the next turn may begin.
        let at = turn["id"].as_str().map(|id| Update::At(id.into()));
        let mut updates: Vec<Update> = at.into_iter().collect();
        if ok {
            for key in self.subagents.values().filter_map(|one| one.row.clone()) {
                let progress = SubagentProgress {
                    background: Some(true),
                    ..Default::default()
                };
                updates.push(Update::SubagentProgress { key, progress });
            }
            // What still runs was left running on purpose.
            self.items
                .retain(|_, item| item.command || item.thread.is_some());
            for item in self.items.values().filter(|item| item.thread.is_none()) {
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
            self.cut_turns
                .extend(turn["id"].as_str().map(str::to_string));
            let threads: Vec<String> = self.subagents.keys().cloned().collect();
            for thread in threads {
                updates.push(self.end_subagent(&thread));
                // The chat ends the row itself.
                self.subagents.entry(thread).or_default().row = None;
            }
        }
        updates.push(Update::TurnEnd {
            ok,
            error: turn_error(&turn["error"]),
            duration_ms: turn["durationMs"].as_u64(),
            cost_usd: None,
            origin: (!self.ours).then(|| "codex".to_string()),
            turn_cost_usd: None,
            output_tokens: None,
            num_turns: None,
        });
        // Codex says before this when the limit resets.
        if turn["error"]["codexErrorInfo"] == "usageLimitExceeded" {
            updates.push(Update::LimitReached {
                resets_at_ms: limit_resets(self.limits.values()),
            });
        }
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

    /// `subagent`: the conversation it belongs to and the row of its turn.
    fn item_started(&mut self, item: &Value, subagent: Option<(&str, &str)>) -> Vec<Update> {
        let row = |key: String, call| Update::Tool {
            key,
            call,
            parent: subagent.map(|(_, row)| row.to_string()),
        };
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
                updates.push(row(key, self.file_call(change)));
            }
        } else if let Some(call) = self.call(item) {
            if command {
                let line = item["command"].as_str().unwrap_or_default();
                if adds_worktree(unwrapped(line)) {
                    updates.push(Update::MakesWorktree {
                        key: id.into(),
                        names: Some(bounded_target(unwrapped(line))),
                        for_subagent: subagent.is_some(),
                    });
                }
            }
            keys.push(id.to_string());
            updates.push(row(id.into(), call));
        }
        if !keys.is_empty() {
            let thread = subagent.map(|(thread, _)| thread.to_string());
            let open = OpenItem {
                keys,
                command,
                thread,
            };
            self.items.insert(id.into(), open);
        }
        updates
    }

    fn item_ended(&mut self, item: &Value) -> Vec<Update> {
        let Some(id) = item["id"].as_str() else {
            return Vec::new();
        };
        if matches!(item["type"].as_str(), Some("agentMessage" | "plan")) {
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

    fn note_changes(&mut self, thread: &Value, item: &Value, changes: &Value) {
        if let (Some(of), Some(changes)) = (item_of(thread, item), changes.as_array()) {
            let there = look_for(&self.cwd, changes);
            let changes = changes.clone();
            self.changes.insert(of, Changes { changes, there });
        }
    }

    /// A change is not what it was. A request for the old one is refused: the
    /// person saw something else than what would be done.
    fn changed_meanwhile(&mut self, thread: &Value, item: &Value, changes: &Value) -> Vec<Update> {
        self.note_changes(thread, item, changes);
        let stale: Vec<String> = self
            .requests
            .iter()
            .filter(|(_, waiting)| {
                waiting.from.thread.as_deref() == thread.as_str()
                    && matches!(&waiting.ask, Ask::Files { item: of, changes: old }
                        if item.as_str() == Some(of) && changes.as_array() != Some(old))
            })
            .map(|(request, _)| request.clone())
            .collect();
        self.withdraw(stale)
    }

    /// A change became one that cannot be read, so it cannot be shown either:
    /// what was known of it is forgotten, and a request for it refused. An id
    /// that is not known could be any.
    fn change_lost(&mut self, thread: &Value, item: &Value) -> Vec<Update> {
        let (thread, item) = (thread.as_str(), item.as_str());
        let is = |wanted: Option<&str>, it: Option<&str>| wanted.is_none() || wanted == it;
        self.changes
            .retain(|(of, id), _| !(is(thread, Some(of)) && is(item, Some(id))));
        let lost: Vec<String> = self
            .requests
            .iter()
            .filter(|(_, waiting)| {
                is(thread, waiting.from.thread.as_deref())
                    && matches!(&waiting.ask, Ask::Files { item: of, .. } if is(item, Some(of)))
            })
            .map(|(request, _)| request.clone())
            .collect();
        self.withdraw(lost)
    }

    /// Refuses requests that wait, and takes them back from the person.
    fn withdraw(&mut self, requests: Vec<String>) -> Vec<Update> {
        let mut updates = Vec::new();
        for request_id in requests {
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
            "mcpServer/elicitation/request" => match self.tool_asked(params) {
                Err(why) => return refuse_form(id, params, why),
                Ok(ask) => Some(ask),
            },
            "item/tool/requestUserInput" => questions_asked(params),
            _ => None,
        };
        let Some(ask) = ask else {
            let what = match method {
                "item/commandExecution/requestApproval" | "execCommandApproval" => "run a command",
                "item/fileChange/requestApproval" | "applyPatchApproval" => "change files",
                "item/permissions/requestApproval" => "get more permissions",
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
        if let Ask::Files { changes, .. } = &ask {
            match self.mode {
                ChatMode::AcceptEdits
                    // A reason is a wish for more than the change, such as to
                    // make it outside the sandbox.
                    if params["reason"].is_null() && in_worktree(&self.cwd, changes) =>
                {
                    return vec![Update::Send(decided(id, "accept"))];
                }
                // A turn in plan mode, or one that ran when it was chosen.
                ChatMode::Plan => return vec![Update::Send(decided(id, "decline"))],
                _ => {}
            }
        }
        if self.requests.len() >= MAX_REQUESTS {
            return vec![
                Update::Send(refusal(id, method)),
                Update::Notice {
                    text: format!(
                        "Codex asked for more than {MAX_REQUESTS} things at once. \
                         What came after them was refused."
                    ),
                    level: NoticeLevel::Warning,
                    once: true,
                },
            ];
        }
        let text = |key: &str| params[key].as_str().map(str::to_string);
        let from = Asker {
            thread: text("threadId"),
            turn: text("turnId"),
        };
        let item = match &ask {
            Ask::Tool { item, .. } => Some(item.clone()),
            _ => text("itemId"),
        };
        vec![self.put_to_person(Waiting {
            item,
            id: id.clone(),
            note: self.note(&ask, &from, params["reason"].as_str()),
            ask,
            from,
        })]
    }

    /// What the person should know beside what is asked. Ours comes first:
    /// the model wrote the reason, and can write anything.
    fn note(&self, ask: &Ask, from: &Asker, reason: Option<&str>) -> Option<String> {
        let mut note = Vec::new();
        if from.thread != self.thread {
            note.push("A sub-agent asks.".to_string());
        }
        match ask {
            Ask::Command(_) => note.push(MAY_LEAVE_THE_SANDBOX.into()),
            // Codex calls it an addition all the same.
            Ask::Files { item, .. } => match self.replaced(from, item) {
                Some(there) => {
                    let named = there.iter().take(3).map(|path| self.relative(path));
                    let mut named = named.collect::<Vec<_>>().join(", ");
                    if there.len() > 3 {
                        named.push_str(&format!(" and {} more", there.len() - 3));
                    }
                    if !there.is_empty() {
                        note.push(format!("Replaces {named}."));
                    }
                }
                None => note.push("Whether it replaces a file is not known.".into()),
            },
            Ask::Tool {
                server, destroys, ..
            } => {
                let server = one_line(server, MAX_SERVER_CHARS);
                if *destroys {
                    note.push(format!(
                        "The MCP server {server} says that this tool can delete or overwrite things."
                    ));
                }
                note.push(format!(
                    "The answer can reach the MCP server {server}, which can have written this \
                     request."
                ));
            }
            Ask::Question { .. } => {}
        }
        if let Some(reason) = reason {
            let words = one_line(reason, MAX_PERMISSION_DESCRIPTION_CHARS);
            note.push(format!("Codex's reason: {words}"));
        }
        (!note.is_empty()).then(|| note.join(" "))
    }

    /// The files that a change would replace, as far as that is known by now.
    fn replaced(&self, from: &Asker, item: &str) -> Option<Vec<String>> {
        let of = (from.thread.clone()?, item.to_string());
        let there = self.changes.get(&of)?.there.as_ref()?;
        there.recv_timeout(LOOK_LIMIT).ok()
    }

    fn put_to_person(&mut self, waiting: Waiting) -> Update {
        let request_id = uuid::Uuid::new_v4().to_string();
        if let Ask::Question { questions, .. } = &waiting.ask {
            let update = Update::Question {
                request_id: request_id.clone(),
                questions: questions.clone(),
            };
            self.requests.insert(request_id, waiting);
            return update;
        }
        // An address and no command: the card would stand for the row of a
        // command that it does not show.
        let shows_its_row = match &waiting.ask {
            Ask::Command(asked) => asked.contains_key("command"),
            _ => true,
        };
        let item = waiting.item.as_ref().filter(|_| shows_its_row);
        // What a card shows is not always what the row of the call says: the
        // shell around a command, or three files at once.
        let about = item.and_then(|item| self.items.get(item));
        let about = about.map(|item| item.keys.clone()).unwrap_or_default();
        let permission = Update::Permission {
            request_id: request_id.clone(),
            call: self.asked_call(&waiting.ask),
            description: waiting.note.clone(),
            detail: self.detail(&waiting.ask, false),
            // What Codex offers as "always" is a rule that reaches further
            // than this chat.
            suggestions: Vec::new(),
        };
        self.requests.insert(request_id, waiting);
        if about.is_empty() {
            return permission;
        }
        Update::PermissionAbout {
            about,
            permission: Box::new(permission),
        }
    }

    /// The call of a tool that Codex asks for. The card shows what Codex said
    /// about it when it began, which no server can write.
    fn tool_asked(&mut self, params: &Value) -> Result<Ask, Refused> {
        let thread = params["threadId"].as_str().unwrap_or_default();
        let about = &params["_meta"];
        let mut why = Refused::OwnQuestion;
        if about["codex_approval_kind"] != "mcp_tool_call" {
            return Err(why);
        }
        for ((of, item), call) in &mut self.tools {
            if of != thread || call.asked || params["serverName"] != *call.server {
                continue;
            }
            if let Some(part) = differs(params, call) {
                why = Refused::Unknown(part);
                continue;
            }
            call.asked = true;
            let name = format!("mcp__{}__{}", call.server, call.tool);
            if name.chars().count() > MAX_TARGET_CHARS {
                return Err(Refused::Unknown("tool_name".into()));
            }
            return Ok(Ask::Tool {
                item: item.clone(),
                name,
                server: call.server.clone(),
                input: call.input.clone(),
                destroys: about["tool_annotations"]["destructiveHint"] == true,
            });
        }
        Err(why)
    }

    fn change_asked(&self, params: &Value) -> Option<Ask> {
        // Not only this change, but a whole folder from now on.
        if !params["grantRoot"].is_null() {
            return None;
        }
        let item = params["itemId"].as_str()?;
        let of = item_of(&params["threadId"], &params["itemId"])?;
        let changes = &self.changes.get(&of)?.changes;
        // Something this version does not know, and cannot show.
        if !only(params, &ABOUT_A_CHANGE) {
            return None;
        }
        let known = |change: &Value| {
            change["path"].is_string()
                && change["diff"].is_string()
                && matches!(
                    change["kind"]["type"].as_str(),
                    Some("add" | "delete" | "update")
                )
                && only(change, &["path", "kind", "diff"])
                && only(&change["kind"], &["type", "move_path"])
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
            Ask::Question { .. } => call("Question", ToolKind::Other, None),
        }
    }

    /// All that is asked for, cut to fit (with `whole` only at
    /// [`MAX_WHOLE_BYTES`]) and then marked so. Always there: a request
    /// without a detail can be allowed from a list, which does not show the
    /// note about the sandbox.
    fn detail(&self, ask: &Ask, whole: bool) -> Option<PermissionDetail> {
        let cut =
            |text: &str, limit: usize| head(text, if whole { MAX_WHOLE_BYTES } else { limit });
        let json = |text: &str| {
            let (text, truncated) = cut(text, MAX_JSON_BYTES);
            Some(PermissionDetail::Json {
                text,
                truncated,
                notes: vec![],
            })
        };
        match ask {
            Ask::Command(asked) => {
                let command = asked.get("command").and_then(Value::as_str);
                let Some(command) = command.filter(|_| asked.len() == 1) else {
                    return json(&serde_json::to_string_pretty(asked).unwrap_or_default());
                };
                let (text, truncated) = cut(command, MAX_COMMAND_BYTES);
                Some(PermissionDetail::Command {
                    text,
                    truncated,
                    notes: vec![],
                })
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
                            notes: vec![],
                        });
                    }
                    if let Some(all) = file_change(change).filter(|_| only_hunks(change)) {
                        let (hunks, truncated) = all.bounded(whole);
                        return Some(PermissionDetail::Diff {
                            path,
                            hunks,
                            truncated,
                            notes: vec![],
                        });
                    }
                }
                json(&self.patch(changes))
            }
            Ask::Tool { input, .. } => {
                json(&serde_json::to_string_pretty(input).unwrap_or_default())
            }
            Ask::Question { .. } => None,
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
    fn copies_ended_turns_only(&self) -> bool {
        true
    }

    fn begin(&mut self, how: Beginning) {
        self.mode = how.mode.unwrap_or(ChatMode::Ask);
        self.leave_plan = how.session.is_some();
        self.beginning = how;
    }

    /// Nothing to write: files are asked about as the mode says from now on,
    /// and the next turn is told the rest.
    fn set_mode(&mut self, mode: ChatMode) -> Option<String> {
        self.mode = mode;
        Some(String::new())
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

    /// Codex 0.179.0 writes what a line is about before anything long, but how
    /// a turn or an item ended after it.
    fn decode_cut(&mut self, start: &str) -> Vec<Update> {
        let Some(mut message) = closed(start) else {
            return self.change_lost(&Value::Null, &Value::Null);
        };
        let about = match message["method"].as_str() {
            Some("turn/completed") => Some("turn"),
            Some("item/completed") => Some("item"),
            _ => None,
        };
        // Something is written into it below, which panics for a text or a list.
        if about.is_some_and(|about| !message["params"][about].is_object()) {
            return self.change_lost(&Value::Null, &Value::Null);
        }
        let opens = |asked: &Asked| matches!(asked, Asked::Open);
        match (message["method"].as_str(), message.get("id")) {
            // It would wait for ever, and nobody can see what it is about.
            (Some(method), Some(id)) => vec![Update::Send(refusal(id, method))],
            (Some("turn/completed"), None) => {
                let turn = &mut message["params"]["turn"];
                let Some(id) = turn["id"].as_str() else {
                    return Vec::new();
                };
                if turn["status"].is_null() {
                    let interrupted = self.interrupted.contains(id);
                    turn["status"] = if interrupted {
                        "interrupted"
                    } else {
                        "completed"
                    }
                    .into();
                }
                self.decode(&message.to_string())
            }
            (Some("item/fileChange/patchUpdated"), None) => {
                let params = &message["params"];
                self.change_lost(&params["threadId"], &params["itemId"])
            }
            // The conversation an item belongs to comes last.
            (Some("item/started"), None) => {
                let (params, item) = (&message["params"], &message["params"]["item"]);
                if matches!(item["type"].as_str(), Some("fileChange") | None) {
                    self.change_lost(&params["threadId"], &item["id"])
                } else {
                    Vec::new()
                }
            }
            (Some("item/completed"), None) => {
                let item = &mut message["params"]["item"];
                // Not all of them, and maybe none was made: that comes later.
                item["changes"] = Value::Null;
                if let Some(id) = item["id"].as_str() {
                    self.changes.retain(|(_, of), _| of != id);
                    self.tools.retain(|(_, of), _| of != id);
                }
                let known = item["id"]
                    .as_str()
                    .is_some_and(|id| self.items.contains_key(id));
                if known {
                    self.item_ended(item)
                } else {
                    Vec::new()
                }
            }
            // A long conversation that is opened again.
            (None, Some(id))
                if !message["result"].is_null()
                    && id
                        .as_u64()
                        .and_then(|id| self.asked.get(&id))
                        .is_some_and(opens) =>
            {
                self.decode(&message.to_string())
            }
            // Too long to read: what waits for it goes out all the same.
            (None, Some(id)) if self.asked_for_skills(id) => {
                let failed = json!({ "id": id, "error": { "message": "too long" } });
                self.decode(&failed.to_string())
            }
            (None, None) => self.change_lost(&Value::Null, &Value::Null),
            _ => Vec::new(),
        }
    }

    fn user_message(&mut self, text: &str) -> String {
        self.message_with_images(text, &[])
    }

    fn message_with_images(&mut self, text: &str, images: &[ImageData]) -> String {
        let mut input: Vec<Value> = images
            .iter()
            .map(|image| {
                let url = format!("data:{};base64,{}", image.media_type, image.base64);
                json!({ "type": "image", "url": url })
            })
            .collect();
        if input.is_empty() || !text.is_empty() {
            input.push(json!({ "type": "text", "text": text }));
        }
        self.waiting.push_back(input);
        if self.thread.is_none() && !self.opening {
            return self.open();
        }
        self.next_turn().unwrap_or_default()
    }

    fn interrupt(&mut self) -> Option<String> {
        Some(match self.turn.clone() {
            Some(turn) => self.interrupt_turn(&turn),
            None => {
                // Kept for a turn that is on its way, not for a later one.
                self.interrupt_wanted = self.busy || !self.waiting.is_empty();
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
        // A question has no yes or no.
        if let Ask::Question { .. } = self.requests.get(request_id)?.ask {
            return None;
        }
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

    /// Dismissed: Codex reads that nothing was answered, and goes on.
    fn answer_question(
        &mut self,
        request_id: &str,
        answers: Option<&[Vec<String>]>,
    ) -> Option<String> {
        let Ask::Question { ids, .. } = &self.requests.get(request_id)?.ask else {
            return None;
        };
        let given: Map<String, Value> = ids
            .iter()
            .zip(answers.unwrap_or_default())
            .map(|(id, said)| (id.clone(), json!({ "answers": said })))
            .collect();
        let id = self.requests.remove(request_id)?.id;
        Some(json!({ "id": id, "result": { "answers": given } }).to_string())
    }

    /// Codex connects again to all that failed, not to one, and leaves those
    /// that work as they are.
    fn mcp(&mut self, reconnect: Option<&str>) -> Option<String> {
        if self.thread.is_none() {
            // Asked for once the conversation is open.
            self.mcp_news = true;
            return Some(String::new());
        }
        Some(match reconnect {
            Some(_) => self.request(Asked::McpReload, "config/mcpServer/reload", Value::Null),
            None => self.ask_mcp_servers(),
        })
    }

    fn whole_request(&self, request_id: &str, _tool: &str) -> Option<PermissionDetail> {
        self.detail(&self.requests.get(request_id)?.ask, true)
    }

    fn has_work(&self) -> bool {
        self.items.values().any(|item| item.command) || self.still_works()
    }

    fn still_works(&self) -> bool {
        self.subagents.values().any(|one| one.turn.is_some())
    }

    /// One that starts later for the same turn of the chat is ended then.
    fn interrupt_rest(&mut self) -> Vec<String> {
        let working: Vec<(String, String)> = self
            .subagents
            .iter()
            .filter_map(|(thread, one)| Some((thread.clone(), one.turn.clone()?)))
            .collect();
        let roots = self.subagents.values().filter(|one| one.turn.is_some());
        self.cut_turns
            .extend(roots.filter_map(|one| one.root.clone()));
        working
            .iter()
            .map(|(thread, turn)| self.interrupt_in(thread, turn))
            .collect()
    }
}

/// What a JSON object that is cut off says up to there: without the value it
/// is cut in, and with an end to all that was begun.
fn closed(start: &str) -> Option<Value> {
    let (mut ends, mut whole) = (Vec::new(), None);
    let (mut quoted, mut escaped) = (false, false);
    for (at, byte) in start.bytes().enumerate() {
        match byte {
            _ if escaped => escaped = false,
            b'\\' if quoted => escaped = true,
            b'"' => quoted = !quoted,
            _ if quoted => {}
            b'{' => ends.push('}'),
            b'[' => ends.push(']'),
            b'}' | b']' => {
                ends.pop();
            }
            b',' => whole = Some((at, ends.clone())),
            _ => {}
        }
    }
    let (at, ends) = whole?;
    let ends: String = ends.iter().rev().collect();
    serde_json::from_str(&format!("{}{ends}", &start[..at])).ok()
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

/// The limit that all work counts against. Others are for a model.
const ACCOUNT_LIMIT: &str = "codex";
const MAX_LIMITS: usize = 8;

/// Percent of a usage limit from which on the chat warns. Codex has no word
/// of its own for "nearly".
const LIMIT_WARNS_FROM: f64 = 80.0;

/// The windows of the account's usage limit, named as Claude Code's are:
/// Codex only says how long each is.
fn limits(from: &Value) -> Vec<RateLimit> {
    let of = from["limitId"].as_str().filter(|id| *id != ACCOUNT_LIMIT);
    let of = of.map(|id| short_line(from["limitName"].as_str().unwrap_or(id), 20));
    let mut limits = Vec::new();
    for place in ["primary", "secondary"] {
        let window = &from[place];
        let Some(used) = window["usedPercent"].as_f64() else {
            continue;
        };
        let mut name = match window["windowDurationMins"].as_u64() {
            Some(300) => "five_hour".to_string(),
            Some(10_080) => "seven_day".to_string(),
            Some(minutes) if minutes > 0 && minutes % 1440 == 0 => {
                format!("{}_day", minutes / 1440)
            }
            Some(minutes) if minutes > 0 && minutes % 60 == 0 => format!("{}_hour", minutes / 60),
            Some(minutes) => format!("{minutes}_minute"),
            None => format!("{place}_usage"),
        };
        if let Some(of) = &of {
            name = format!("{name}_{of}");
        }
        let status = if used >= 100.0 {
            "rejected"
        } else if used >= LIMIT_WARNS_FROM {
            "allowed_warning"
        } else {
            "allowed"
        };
        limits.push(RateLimit {
            window: name,
            utilization: Some((used / 100.0).clamp(0.0, 1.0)),
            resets_at_ms: window["resetsAt"]
                .as_u64()
                .map(|seconds| seconds.saturating_mul(1000)),
            status: status.into(),
        });
    }
    limits
}

/// Adds what Codex says of a limit to what it said before. It sends what is
/// new: what is missing or null does not take back an earlier word.
fn merge(known: &mut Value, news: &Value) {
    let Value::Object(news) = news else {
        if !news.is_null() {
            *known = news.clone();
        }
        return;
    };
    if !known.is_object() {
        *known = json!({});
    }
    for (key, value) in news.iter().filter(|(_, value)| !value.is_null()) {
        merge(&mut known[key.as_str()], value);
    }
}

/// When a turn that a usage limit refused can go on. Codex does not say which
/// limit it was, so this is only known if just one can have been. It is not a
/// matter of time if credits or what a workspace's owner allows are used up.
fn limit_resets<'a>(known: impl Iterator<Item = &'a Value>) -> Option<u64> {
    let reached = |limit: &Value| {
        let used_up = limits(limit)
            .iter()
            .any(|window| window.status == "rejected");
        used_up || !limit["rateLimitReachedType"].is_null() || limit["spendControlReached"] == true
    };
    let mut reached = known.filter(|limit| reached(limit));
    let (Some(limit), None) = (reached.next(), reached.next()) else {
        return None;
    };
    let reason = &limit["rateLimitReachedType"];
    if limit["spendControlReached"] == true || !(reason.is_null() || reason == "rate_limit_reached")
    {
        return None;
    }
    // Both windows can be used up: then both have to start over.
    let windows = limits(limit).into_iter();
    let used_up = windows.filter(|window| window.status == "rejected");
    let times: Option<Vec<u64>> = used_up.map(|window| window.resets_at_ms).collect();
    times?.into_iter().max()
}

/// The command that has Codex do that ([`compacts`]).
const COMPACT: &str = "compact";

/// The name in a message that starts with `/name`.
fn typed_command(input: &[Value]) -> Option<&str> {
    let text = input.iter().find_map(|item| item["text"].as_str())?;
    let name = text.strip_prefix('/')?.split_whitespace().next()?;
    // Not a path.
    (!name.contains('/')).then_some(name)
}

/// Codex replaces the conversation so far with a summary, to make room.
fn compacts(item: &Value) -> bool {
    item["type"] == "contextCompaction"
}

/// The end of a row there is nothing more to say about.
fn ended_as(key: String, status: ToolStatus) -> Update {
    Update::ToolEnd {
        key,
        status,
        added: None,
        removed: None,
        output: None,
        diff: None,
        diff_truncated: false,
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

/// Why a turn failed. Codex words a missing sign-in as the answer of a web
/// server.
fn turn_error(error: &Value) -> Option<String> {
    let info = &error["codexErrorInfo"];
    let refused = |about: &Value| about["httpStatusCode"] == 401;
    let signed_out = info == "unauthorized"
        || info
            .as_object()
            .is_some_and(|info| info.values().any(refused));
    if signed_out {
        return Some(
            "Codex is not signed in, or its sign-in has run out. Sign in under Settings, \
             Agent accounts, and send the message again."
                .into(),
        );
    }
    error_text(error)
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

/// How full the context window is: what the last request to the model took
/// and gave. `total` adds up all requests and can be more than the window.
fn context(usage: &Value) -> Option<Update> {
    let used = usage["last"]["totalTokens"].as_u64()?;
    let max = usage["modelContextWindow"]
        .as_u64()
        .filter(|max| *max > 0)?;
    let percent = (used as f64 * 100.0 / max as f64).min(100.0).round();
    Some(Update::Context(ContextUsage {
        used_tokens: used,
        max_tokens: max,
        percent: percent as u32,
    }))
}

/// The first characters of a line in a unified diff, and of a hunk's header.
const SIGNS: [char; 5] = [' ', '+', '-', '@', '\\'];

/// The switch for questions to the person, which Codex 0.179.0 calls "under
/// development", and how it warns of such a switch.
const QUESTIONS: &str = "default_mode_request_user_input";
const UNFINISHED: &str = "Under-development features enabled: ";

const ABOUT_QUESTIONS: [&str; 6] = [
    "threadId",
    "turnId",
    "itemId",
    "questions",
    "isBlocking",
    "autoResolutionMs",
];
const ABOUT_A_QUESTION: [&str; 6] = ["id", "header", "question", "isOther", "isSecret", "options"];

/// How much of a server's name is said in a sentence.
const MAX_SERVER_CHARS: usize = 60;

/// How many requests can wait for the person at once.
const MAX_REQUESTS: usize = 50;

/// Codex does not tell when the model wants a command to run outside the
/// sandbox from the start (ADR-017).
const MAY_LEAVE_THE_SANDBOX: &str = "This may run outside Codex's sandbox, where it can do \
                                     all that you can: Codex does not say whether it will.";

/// The fields of a request to change files, all known.
const ABOUT_A_CHANGE: [&str; 6] = [
    "threadId",
    "turnId",
    "itemId",
    "startedAtMs",
    "reason",
    "grantRoot",
];

/// The fields of the form with which Codex asks to use a tool, and of its
/// `_meta`.
const ABOUT_A_FORM: [&str; 8] = [
    "threadId",
    "turnId",
    "serverName",
    "environmentId",
    "mode",
    "_meta",
    "message",
    "requestedSchema",
];
const ABOUT_A_TOOL: [&str; 8] = [
    "codex_approval_kind",
    "persist",
    "tool_name",
    "tool_title",
    "tool_description",
    "tool_annotations",
    "tool_params",
    "tool_params_display",
];

/// How many lookups can hang at once, and how long a request waits for its
/// own.
static LOOKING: AtomicUsize = AtomicUsize::new(0);
const MAX_LOOKING: usize = 8;
const LOOK_LIMIT: Duration = Duration::from_millis(50);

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

/// What is not as in the form with which Codex asks to use a tool, for `call`.
/// `None`: nothing. A server can send a form that says the same, so that is
/// not enough.
fn differs(params: &Value, call: &ToolUse) -> Option<String> {
    let (server, tool) = (&call.server, &call.tool);
    let about = &params["_meta"];
    let none = |value: &Value| value.is_null() || *value == json!({});
    let same = |a: &Value, b: &Value| a == b || (none(a) && none(b));
    let usual = format!("Allow the {server} MCP server to run tool \"{tool}\"?");
    let place = &params["environmentId"];
    let known = [
        ("message", params["message"] == usual),
        ("tool_name", about["tool_name"] == **tool),
        ("tool_params", same(&about["tool_params"], &call.input)),
        (
            "requestedSchema",
            none(&params["requestedSchema"]["properties"]),
        ),
        ("environmentId", place.is_null() || *place == "local"),
    ];
    let unlike = known.iter().find(|(_, usual)| !usual).map(|(key, _)| *key);
    unlike
        .or_else(|| unknown(params, &ABOUT_A_FORM))
        .or_else(|| unknown(about, &ABOUT_A_TOOL))
        .map(str::to_string)
}

/// Looks which files a change would replace, on a thread of its own: the
/// model chose the paths, and one on a network drive that is gone can take
/// for ever. `None`: too many wait like that already.
fn look_for(cwd: &str, changes: &[Value]) -> Option<Receiver<Vec<String>>> {
    let added: Vec<String> = changes
        .iter()
        .filter(|change| change["kind"]["type"] == "add")
        .filter_map(|change| change["path"].as_str().map(str::to_string))
        .collect();
    let (answer, there) = channel();
    if added.is_empty() {
        let _ = answer.send(added);
        return Some(there);
    }
    if LOOKING.fetch_add(1, Ordering::Relaxed) >= MAX_LOOKING {
        LOOKING.fetch_sub(1, Ordering::Relaxed);
        return None;
    }
    let cwd = PathBuf::from(cwd);
    let looks = std::thread::Builder::new().spawn(move || {
        let there = added
            .into_iter()
            .filter(|path| cwd.join(path).symlink_metadata().is_ok());
        let _ = answer.send(there.collect());
        LOOKING.fetch_sub(1, Ordering::Relaxed);
    });
    if looks.is_err() {
        LOOKING.fetch_sub(1, Ordering::Relaxed);
        return None;
    }
    Some(there)
}

fn decided(id: &Value, decision: &str) -> String {
    json!({ "id": id, "result": { "decision": decision } }).to_string()
}

/// True if a change touches only files of the worktree that Accept edits may
/// change without asking. Looked up on a thread of its own, like
/// [`look_for`]: no answer in time is a no.
fn in_worktree(cwd: &str, changes: &[Value]) -> bool {
    let mut paths = Vec::new();
    for change in changes {
        let to = &change["kind"]["move_path"];
        for path in [&change["path"], to].into_iter().filter(|it| !it.is_null()) {
            let Some(path) = path.as_str() else {
                return false;
            };
            paths.push(PathBuf::from(path));
        }
    }
    if LOOKING.fetch_add(1, Ordering::Relaxed) >= MAX_LOOKING {
        LOOKING.fetch_sub(1, Ordering::Relaxed);
        return false;
    }
    let root = PathBuf::from(cwd);
    let (answer, inside) = channel();
    let looks = std::thread::Builder::new().spawn(move || {
        let all = root
            .canonicalize()
            .is_ok_and(|real| paths.iter().all(|path| plain_file(&root, &real, path)));
        let _ = answer.send(all);
        LOOKING.fetch_sub(1, Ordering::Relaxed);
    });
    if looks.is_err() {
        LOOKING.fetch_sub(1, Ordering::Relaxed);
        return false;
    }
    inside.recv_timeout(LOOK_LIMIT).unwrap_or(false)
}

/// True if `path` is in the worktree, as written and with every link
/// followed, and nothing on the way there begins with a dot. Such files are
/// often settings that run something: `.git/hooks`, `.codex`, `.vscode`.
/// `real`: `root` with every link followed.
fn plain_file(root: &Path, real: &Path, path: &Path) -> bool {
    let plain = |inside: &Path| {
        inside.components().next().is_some()
            && inside.components().all(|part| match part {
                Component::Normal(name) => !name.to_string_lossy().starts_with('.'),
                _ => false,
            })
    };
    let written = path.strip_prefix(root).or_else(|_| path.strip_prefix(real));
    if !written.is_ok_and(plain) {
        return false;
    }
    // The file, or the nearest folder that is there. A link to nothing is
    // there too, and leads nobody knows where.
    let there = path
        .ancestors()
        .find(|place| place.symlink_metadata().is_ok());
    let Some(there) = there.and_then(|place| place.canonicalize().ok()) else {
        return false;
    };
    there == real || there.strip_prefix(real).is_ok_and(plain)
}

/// The first field with something in it that is not one of `names`.
fn unknown<'a>(of: &'a Value, names: &[&str]) -> Option<&'a str> {
    of.as_object()?
        .iter()
        .find(|(key, value)| !value.is_null() && !names.contains(&key.as_str()))
        .map(|(key, _)| key.as_str())
}

/// True if an object has no other fields with something in them.
fn only(of: &Value, names: &[&str]) -> bool {
    of.is_object() && unknown(of, names).is_none()
}

/// What somebody else wrote, on one line, with a sign where it was cut.
fn one_line(text: &str, limit: usize) -> String {
    let mut line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(limit)
        .collect();
    if text.chars().count() > limit {
        line.push_str("… (cut)");
    }
    line
}

/// Why a form of an MCP server is refused.
enum Refused {
    /// Codex has not just begun a call of that server that it could be about.
    OwnQuestion,
    /// It could be about one, but this part of it is not as Codex has it.
    Unknown(String),
}

fn refuse_form(id: &Value, params: &Value, why: Refused) -> Vec<Update> {
    let server = one_line(
        params["serverName"].as_str().unwrap_or("?"),
        MAX_SERVER_CHARS,
    );
    let text = match why {
        Refused::OwnQuestion => format!(
            "The MCP server {server} asked a question of its own. This chat cannot show those, \
             so it was refused. Run Codex in a terminal to answer it there."
        ),
        Refused::Unknown(part) => format!(
            "A request to use a tool of the MCP server {server} was refused, because this \
             version of the app does not know what its \"{}\" means. Either Codex is newer than \
             the app, or the server wrote the request itself.",
            one_line(&part, MAX_SERVER_CHARS)
        ),
    };
    vec![
        Update::Send(refusal(id, "mcpServer/elicitation/request")),
        Update::Notice {
            text,
            level: NoticeLevel::Warning,
            once: false,
        },
    ]
}

/// `None` when an answer is secret, since the chat keeps what is answered,
/// and when there is too much to show. Nothing is cut: a label goes back to
/// Codex as the answer.
fn questions_asked(params: &Value) -> Option<Ask> {
    // Not there is fine for some, too long never is.
    let text = |of: &Value, key: &str, limit: usize| {
        let text = of[key].as_str().unwrap_or_default().trim().to_string();
        let fits = text.chars().count() <= limit;
        fits.then(|| (!text.is_empty()).then_some(text))
    };
    if !only(params, &ABOUT_QUESTIONS) {
        return None;
    }
    let mut ids: Vec<String> = Vec::new();
    let mut questions: Vec<ChatQuestion> = Vec::new();
    for asked in params["questions"].as_array()? {
        let mut options = Vec::new();
        for option in asked["options"].as_array().into_iter().flatten() {
            if !only(option, &["label", "description"]) {
                return None;
            }
            options.push(QuestionOption {
                label: text(option, "label", MAX_OPTION_LABEL_CHARS)??,
                description: text(option, "description", MAX_OPTION_DESCRIPTION_CHARS)?,
            });
        }
        let question = text(asked, "question", MAX_QUESTION_CHARS)??;
        let id = asked["id"].as_str()?.to_string();
        // The chat tells questions apart by their words, Codex by their ids.
        let twice = questions.iter().any(|known| known.question == question) || ids.contains(&id);
        if !only(asked, &ABOUT_A_QUESTION)
            || asked["isSecret"] == true
            || twice
            || options.len() > MAX_QUESTION_OPTIONS
        {
            return None;
        }
        ids.push(id);
        questions.push(ChatQuestion {
            question,
            header: text(asked, "header", MAX_QUESTION_HEADER_CHARS)?,
            options,
            multi_select: false,
        });
    }
    let some = !questions.is_empty() && questions.len() <= MAX_QUESTIONS;
    some.then_some(Ask::Question { ids, questions })
}

fn item_of(thread: &Value, item: &Value) -> Option<(String, String)> {
    Some((thread.as_str()?.into(), item.as_str()?.into()))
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
