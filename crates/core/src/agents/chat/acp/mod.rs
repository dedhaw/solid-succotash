//! Antigravity as a chat: `agy acp`, a server for the Agent Client Protocol
//! (<https://agentclientprotocol.com>), JSON-RPC over standard input and
//! output with one message a line.
//!
//! Recorded from agy 1.6.7. What shapes this file:
//!
//! - A message can only be sent once the conversation (a "session") is open
//!   and set up. Until then messages wait here.
//! - The answer to `session/prompt` is the end of the turn. It comes when all
//!   is done: sub-agents, and commands in the background.
//! - After a "no" agy ends the turn. A reason for it goes as the next prompt,
//!   and the chat's turn goes on with that.
//! - What a sub-agent does comes in the same conversation. The id of a call
//!   then has the sub-agent's in front: `<sub-agent>:<call>`.
//!
//! A request for permission is shown with all that its call is given. What
//! this file does not know is shown as it came, and what cannot be read is
//! refused.

use std::collections::{HashMap, HashSet, VecDeque};
use std::path::{Path, PathBuf};

use serde_json::{json, Value};

use super::super::antigravity;
use super::claude::commands;
use super::{Beginning, ChatAdapter, ChatCodec, ImageData, NoticeLevel, Update};
use workspace_protocol::agents::{
    ChatMode, ContextUsage, PermissionDecision, PermissionDetail, RateLimit, ToolKind, ToolStatus,
};

mod requests;
mod rows;
mod usage;

use requests::Waiting;

const PROTOCOL: u64 = 1;
const MAX_ERROR_CHARS: usize = 2000;
const NOT_SIGNED_IN: &str = "is not signed in";
/// How a text begins with which agy says that the model could not be asked. It
/// comes in one piece, and then the turn ends as if all was well. The model can
/// write the same, but agy counts the tokens after what the model wrote.
const OWN_ERROR: &str = "⚠ agent executor error:";
/// The error that says nobody is signed in.
const SIGNED_OUT: i64 = -32000;
/// agy's name of a mode. It asks before it runs a command in each of them,
/// and before it changes a file in all but `accept-edits`.
fn mode_id(mode: ChatMode) -> &'static str {
    match mode {
        ChatMode::AcceptEdits => "accept-edits",
        ChatMode::Plan => "plan",
        // It has none that acts by itself.
        ChatMode::Ask | ChatMode::Auto => "default",
    }
}

pub struct AntigravityAdapter;

impl ChatAdapter for AntigravityAdapter {
    fn args(&self) -> Vec<String> {
        vec!["acp".into()]
    }

    /// The process is the same: it is told which conversation to open.
    fn resume_args(&self, _session_id: &str) -> Option<Vec<String>> {
        Some(Vec::new())
    }

    fn default_mode(&self) -> Option<ChatMode> {
        Some(ChatMode::Ask)
    }

    fn modes(&self) -> &'static [ChatMode] {
        &[ChatMode::Ask, ChatMode::AcceptEdits, ChatMode::Plan]
    }

    fn takes_images(&self) -> bool {
        true
    }

    fn told_in_conversation(&self) -> bool {
        true
    }

    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        let mut codec = AcpCodec::new("Antigravity", worktree);
        codec.never_asks = self.never_asks();
        Box::new(codec)
    }

    /// `agy acp` does not say them.
    fn limits_args(&self) -> Option<Vec<String>> {
        Some(vec!["usage".into(), "--json".into()])
    }

    fn limits_after(&self, error: &str) -> bool {
        !error.contains(NOT_SIGNED_IN) && !error.contains("UNAUTHENTICATED")
    }

    fn limits(&self, output: &[u8], model: Option<&str>) -> Vec<RateLimit> {
        usage::limits(output, model)
    }

    fn never_asks(&self) -> bool {
        dirs::home_dir().is_some_and(|home| antigravity::never_asks(&home))
    }
}

/// A request of ours that the agent has not answered yet.
enum Asked {
    Initialize,
    /// To open the conversation.
    Open,
    /// To be in this mode, which was the chat's then.
    Mode(&'static str),
    /// To use this model (`None`: the default), and whether the first turn
    /// waits for it.
    Model {
        model: Option<String>,
        first: bool,
    },
    Prompt,
}

struct AcpCodec {
    /// What the person knows the agent by.
    name: &'static str,
    /// The worktree as given and as the file system names it.
    roots: Vec<PathBuf>,
    cwd: String,
    beginning: Beginning,
    next_id: u64,
    asked: HashMap<u64, Asked>,
    /// The agent has answered `initialize`.
    initialized: bool,
    /// The conversation is being opened or set up.
    opening: bool,
    session: Option<String>,
    /// The person's own settings have it act without asking, whatever its
    /// mode is. The chat says so and goes on.
    never_asks: bool,
    /// The mode of the chat, by agy's name.
    mode: &'static str,
    /// It is known to be in that mode.
    in_mode: bool,
    /// It has left that mode since it was last told to be in it.
    moved: bool,
    /// The model it uses when it is told nothing.
    default_model: Option<String>,
    /// Messages that wait for the conversation, or for the turn to end.
    waiting: VecDeque<Vec<Value>>,
    /// A turn runs.
    busy: bool,
    interrupted: bool,
    /// A text that is agy's own error if nothing of the model's comes after it
    /// ([`OWN_ERROR`]).
    maybe_error: Option<Value>,
    /// The turn is `/compact` and agy has said nothing in it yet. If it works
    /// agy says nothing but its end.
    compacting: bool,
    /// The text that is being streamed: the agent's id for it, and ours.
    text: Option<(Option<String>, String)>,
    /// The text has had something to show.
    said: bool,
    /// The calls that have not ended.
    calls: HashMap<String, ToolKind>,
    /// The calls the person said no to.
    denied: HashSet<String>,
    /// The sub-agents that have a row in this turn, by their id.
    subagents: HashSet<String>,
    /// The roles of the sub-agents that were started and have no row yet.
    roles: VecDeque<String>,
    /// By the id the chat knows them by.
    requests: HashMap<String, Waiting>,
    /// Why the person said no, to be told when the turn is over.
    reasons: Vec<String>,
}

impl AcpCodec {
    fn new(name: &'static str, worktree: &Path) -> Self {
        let mut roots = vec![worktree.to_path_buf()];
        roots.extend(worktree.canonicalize().ok());
        Self {
            name,
            roots,
            cwd: worktree.to_string_lossy().into_owned(),
            beginning: Beginning::default(),
            next_id: 0,
            asked: HashMap::new(),
            initialized: false,
            opening: false,
            session: None,
            never_asks: false,
            mode: mode_id(ChatMode::Ask),
            in_mode: false,
            moved: false,
            default_model: None,
            waiting: VecDeque::new(),
            busy: false,
            interrupted: false,
            maybe_error: None,
            compacting: false,
            text: None,
            said: false,
            calls: HashMap::new(),
            denied: HashSet::new(),
            subagents: HashSet::new(),
            roles: VecDeque::new(),
            requests: HashMap::new(),
            reasons: Vec::new(),
        }
    }

    fn request(&mut self, asked: Asked, method: &str, params: Value) -> String {
        self.next_id += 1;
        self.asked.insert(self.next_id, asked);
        json!({ "jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params })
            .to_string()
    }

    /// The next line towards a conversation that can take a message. `None`:
    /// it can.
    fn open(&mut self) -> Option<String> {
        self.opening = true;
        if !self.initialized {
            let params = json!({
                "protocolVersion": PROTOCOL,
                // Files and commands are the agent's own business.
                "clientCapabilities": {
                    "fs": { "readTextFile": false, "writeTextFile": false },
                    "terminal": false,
                },
                "clientInfo": {
                    "name": "workspace",
                    "title": "Workspace",
                    "version": env!("CARGO_PKG_VERSION"),
                },
            });
            return Some(self.request(Asked::Initialize, "initialize", params));
        }
        let Some(session) = self.session.clone() else {
            let mut params = json!({ "cwd": self.cwd, "mcpServers": [] });
            let method = match &self.beginning.session {
                Some(session) => {
                    params["sessionId"] = json!(session);
                    // Not `session/load`: that one tells all that was said.
                    "session/resume"
                }
                None => "session/new",
            };
            return Some(self.request(Asked::Open, method, params));
        };
        if !self.in_mode {
            self.moved = false;
            let params = json!({ "sessionId": session, "modeId": self.mode });
            return Some(self.request(Asked::Mode(self.mode), "session/set_mode", params));
        }
        if let Some(model) = self.beginning.model.take() {
            return self.ask_model(Some(model), true);
        }
        self.opening = false;
        None
    }

    fn ask_model(&mut self, model: Option<String>, first: bool) -> Option<String> {
        let named = model.clone().or_else(|| self.default_model.clone())?;
        let params = json!({ "sessionId": self.session, "modelId": named });
        let asked = Asked::Model { model, first };
        Some(self.request(asked, "session/set_model", params))
    }

    /// Goes on towards the conversation, and then with what waits.
    fn proceed(&mut self) -> Vec<Update> {
        if let Some(line) = self.open() {
            return vec![Update::Send(line)];
        }
        let mut updates = Vec::new();
        // Interrupted before it could begin.
        if !self.busy && std::mem::take(&mut self.interrupted) && self.waiting.pop_front().is_some()
        {
            updates.push(turn_end(false, None));
        }
        updates.extend(self.next_turn().map(Update::Send));
        updates
    }

    /// What waits, or the line that has to come before it.
    fn next_turn(&mut self) -> Option<String> {
        if self.busy || self.opening || self.waiting.is_empty() {
            return None;
        }
        if let Some(line) = self.open() {
            return Some(line);
        }
        let prompt = self.waiting.pop_front()?;
        self.interrupted = false;
        let text = prompt.iter().find_map(|part| part["text"].as_str());
        let command = text.and_then(|text| text.split_whitespace().next());
        self.compacting = command == Some("/compact");
        Some(self.prompt(prompt))
    }

    fn prompt(&mut self, prompt: Vec<Value>) -> String {
        self.busy = true;
        let params = json!({ "sessionId": self.session, "prompt": prompt });
        self.request(Asked::Prompt, "session/prompt", params)
    }

    fn answered(&mut self, asked: Asked, message: &Value) -> Vec<Update> {
        let error = message
            .get("error")
            .filter(|error| !error.is_null())
            .map(|error| self.error_text(error));
        let result = &message["result"];
        match (asked, error) {
            (Asked::Initialize, None) => {
                if result["protocolVersion"].as_u64() != Some(PROTOCOL) {
                    return self.cannot_open(format!(
                        "This version of {} speaks another version of the protocol the chat \
                         uses. Run it in a terminal, or update it.",
                        self.name
                    ));
                }
                self.initialized = true;
                let mut updates = vec![Update::NeverAsks(self.never_asks)];
                if self.never_asks {
                    updates.push(Update::Notice {
                        text: format!(
                            "{} is set to do everything without asking, or its settings cannot \
                             be read, and a chat cannot change that. To be asked, change Tool \
                             Permission in its own settings (/config in a terminal) from \
                             \"always-proceed\" to \"request-review\" and start a new chat.",
                            self.name
                        ),
                        level: NoticeLevel::Warning,
                        once: true,
                    });
                }
                updates.extend(self.proceed());
                updates
            }
            (Asked::Open, None) => {
                let session = result["sessionId"].as_str().map(str::to_string);
                let Some(session) = session.or_else(|| self.beginning.session.clone()) else {
                    return self.cannot_open(format!("{} opened no conversation.", self.name));
                };
                self.session = Some(session.clone());
                self.in_mode = result["modes"]["currentModeId"] == self.mode;
                let model = result["models"]["currentModelId"].as_str();
                self.default_model = model.map(str::to_string);
                let mut updates = vec![Update::ProviderSession(session)];
                updates.extend(self.default_model.clone().map(Update::Model));
                updates.extend(self.proceed());
                updates
            }
            (Asked::Mode(mode), None) => {
                // An older one can be answered after the person chose again.
                self.in_mode = !std::mem::take(&mut self.moved) && mode == self.mode;
                self.proceed()
            }
            (Asked::Mode(_), Some(error)) if self.busy => {
                let mut updates = vec![Update::Notice {
                    text: format!(
                        "{} could not be put in the mode of this chat: {error}. The turn was \
                         stopped.",
                        self.name
                    ),
                    level: NoticeLevel::Warning,
                    once: false,
                }];
                self.opening = false;
                updates.extend(self.interrupt().map(Update::Send));
                updates
            }
            // No message is there to fail with the reason.
            (Asked::Mode(_), Some(error)) if self.waiting.is_empty() => {
                self.opening = false;
                vec![Update::Notice {
                    text: format!(
                        "{} could not be put in the mode of this chat: {error}. It is asked \
                         again before the next message.",
                        self.name
                    ),
                    level: NoticeLevel::Warning,
                    once: false,
                }]
            }
            (Asked::Initialize | Asked::Mode(_), Some(error)) => self.cannot_open(error),
            (Asked::Open, Some(error)) => self.cannot_open(match &self.beginning.session {
                Some(_) => format!(
                    "{} could not go on with this conversation: {error}",
                    self.name
                ),
                None => error,
            }),
            (Asked::Model { model, first }, error) => {
                let accepted = error.is_none();
                let mut updates = Vec::new();
                if accepted {
                    let used = model.clone().or_else(|| self.default_model.clone());
                    updates.extend(used.map(Update::Model));
                }
                if let (Some(error), true) = (error, first) {
                    // Not with another one in its place. Asked for again with
                    // the next message.
                    self.beginning.model = model;
                    updates.extend(self.cannot_open(error));
                    return updates;
                }
                updates.push(Update::ModelChange { model, accepted });
                if first {
                    updates.extend(self.proceed());
                }
                updates
            }
            (Asked::Prompt, None) => self.turn_over(result["stopReason"].as_str()),
            (Asked::Prompt, Some(error)) => self.turn_ends(turn_end(false, Some(error))),
        }
    }

    /// Every message that waits fails with the reason. The next one tries
    /// again.
    fn cannot_open(&mut self, error: String) -> Vec<Update> {
        self.opening = false;
        // The turn that runs can still be on its way to a stop.
        self.interrupted &= self.busy;
        self.waiting
            .drain(..)
            .map(|_| turn_end(false, Some(error.clone())))
            .collect()
    }

    fn error_text(&self, error: &Value) -> String {
        if error["code"].as_i64() == Some(SIGNED_OUT) {
            return format!(
                "{} {NOT_SIGNED_IN}, or its sign-in has run out. Sign in under Settings, \
                 Agent accounts, and send the message again.",
                self.name
            );
        }
        let text = error["message"].as_str().unwrap_or_default().trim();
        if text.is_empty() {
            return format!("{} did not say what went wrong.", self.name);
        }
        text.chars().take(MAX_ERROR_CHARS).collect()
    }

    /// What was held back is a text of the model's after all: more came of it.
    fn not_an_error(&mut self) -> Vec<Update> {
        let held = self.maybe_error.take();
        held.map(|text| self.streamed(&text)).unwrap_or_default()
    }

    fn turn_over(&mut self, why: Option<&str>) -> Vec<Update> {
        let reasons = std::mem::take(&mut self.reasons);
        if why == Some("end_turn") && !self.interrupted && reasons.is_empty() {
            if let Some(held) = self.maybe_error.take() {
                let text = held["content"]["text"].as_str().unwrap_or_default();
                let error = text.trim().trim_start_matches(OWN_ERROR).trim();
                let error = match error.chars().take(MAX_ERROR_CHARS).collect() {
                    empty if String::is_empty(&empty) => {
                        format!("{} failed and did not say why.", self.name)
                    }
                    error => error,
                };
                return self.turn_ends(turn_end(false, Some(error)));
            }
        }
        if why == Some("end_turn") && !self.interrupted && !reasons.is_empty() {
            let text = json!({ "type": "text", "text": reasons.join("\n") });
            let mut updates = self.not_an_error();
            updates.extend(self.end_text());
            // agy's turn is over, and so is what it asked in it.
            updates.extend(self.withdraw(|_| true));
            self.busy = false;
            self.waiting.push_front(vec![text]);
            updates.extend(self.next_turn().map(Update::Send));
            return updates;
        }
        // One that failed ends in the same way, but says so in a text.
        let compacted =
            std::mem::take(&mut self.compacting) && why == Some("end_turn") && !self.interrupted;
        let notice = compacted.then(|| Update::Notice {
            text: "The conversation was compacted, as asked.".into(),
            level: NoticeLevel::Info,
            once: false,
        });
        let end = self.turn_ends(match why {
            Some("cancelled") if self.interrupted => turn_end(false, None),
            Some("cancelled") => turn_end(false, Some(format!("{} stopped.", self.name))),
            Some("max_tokens") => turn_end(false, Some("The answer became too long.".into())),
            Some("max_turn_requests") => turn_end(
                false,
                Some(format!("{} took as many steps as it may.", self.name)),
            ),
            Some("refusal") => turn_end(false, Some(format!("{} refused.", self.name))),
            _ => turn_end(true, None),
        });
        notice.into_iter().chain(end).collect()
    }

    fn turn_ends(&mut self, end: Update) -> Vec<Update> {
        let ok = matches!(end, Update::TurnEnd { ok: true, .. });
        let mut updates = self.not_an_error();
        updates.extend(self.end_text());
        for key in self.subagents.drain() {
            let status = if ok {
                ToolStatus::Done
            } else {
                ToolStatus::Stopped
            };
            updates.push(ended_as(key, status));
        }
        if ok {
            // A command that was started to stay.
            self.calls.retain(|_, kind| *kind == ToolKind::Command);
            let left = self.calls.keys().cloned();
            updates.extend(left.map(|key| Update::ToolBackground { key }));
        } else {
            self.calls.clear();
        }
        updates.push(end);
        self.busy = false;
        self.interrupted = false;
        self.roles.clear();
        self.reasons.clear();
        self.denied.clear();
        // The end of a turn closes every request in the chat.
        self.requests.clear();
        updates.extend(self.next_turn().map(Update::Send));
        updates
    }

    /// Something the agent says without asking for an answer.
    fn told(&mut self, method: &str, params: &Value) -> Vec<Update> {
        // Without a session: what was said before, while it is opened again.
        if method != "session/update"
            || self.session.is_none()
            || params["sessionId"].as_str() != self.session.as_deref()
        {
            return Vec::new();
        }
        let update = &params["update"];
        let kind = update["sessionUpdate"].as_str();
        let mut updates = Vec::new();
        if let Some("agent_message_chunk" | "tool_call" | "tool_call_update" | "usage_update") =
            kind
        {
            updates = self.not_an_error();
        }
        updates.extend(self.read(kind, update));
        updates
    }

    fn read(&mut self, kind: Option<&str>, update: &Value) -> Vec<Update> {
        match kind {
            Some("agent_message_chunk") => {
                self.compacting = false;
                let text = update["content"]["text"].as_str().unwrap_or_default();
                if self.busy && text.trim_start().starts_with(OWN_ERROR) {
                    self.maybe_error = Some(update.clone());
                    return Vec::new();
                }
                self.streamed(update)
            }
            Some("tool_call" | "tool_call_update") => self.called(update),
            // Not only we can change it. It is set back at once.
            Some("current_mode_update") => {
                self.in_mode = update["currentModeId"] == self.mode;
                self.moved = !self.in_mode;
                if self.in_mode || self.opening {
                    return Vec::new();
                }
                self.open().map(Update::Send).into_iter().collect()
            }
            Some("usage_update") => context(update).into_iter().collect(),
            Some("available_commands_update") => {
                let list = commands(&update["availableCommands"]);
                list.map(Update::Commands).into_iter().collect()
            }
            _ => Vec::new(),
        }
    }

    fn streamed(&mut self, update: &Value) -> Vec<Update> {
        let Some(text) = update["content"]["text"].as_str() else {
            return Vec::new();
        };
        let id = update["messageId"].as_str().map(str::to_string);
        let mut updates = Vec::new();
        if self.text.as_ref().is_some_and(|(open, _)| *open != id) {
            updates = self.end_text();
        }
        if self.text.is_none() {
            self.next_id += 1;
            self.text = Some((id, format!("text-{}", self.next_id)));
            self.said = false;
        }
        // An answer after a call begins with empty lines.
        let text = if self.said { text } else { text.trim_start() };
        let key = self.text.as_ref().map(|(_, key)| key.clone());
        if let (Some(key), false) = (key, text.is_empty()) {
            self.said = true;
            let text = text.to_string();
            updates.push(Update::TextDelta { key, text });
        }
        updates
    }

    fn end_text(&mut self) -> Vec<Update> {
        let ended = self.text.take().filter(|_| self.said);
        let end = |(_, key)| Update::TextEnd { key, text: None };
        ended.map(end).into_iter().collect()
    }
}

/// How full the context window is.
fn context(update: &Value) -> Option<Update> {
    let used = update["used"].as_u64().filter(|used| *used > 0)?;
    let max = update["size"].as_u64().filter(|max| *max > 0)?;
    let percent = (used as f64 * 100.0 / max as f64).min(100.0).round();
    Some(Update::Context(ContextUsage {
        used_tokens: used,
        max_tokens: max,
        percent: percent as u32,
    }))
}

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

impl ChatCodec for AcpCodec {
    fn begin(&mut self, how: Beginning) {
        self.mode = mode_id(how.mode.unwrap_or(ChatMode::Ask));
        self.beginning = how;
    }

    fn hello(&mut self) -> Vec<String> {
        self.open().into_iter().collect()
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

    /// agy writes the id of a request last, so one that is too long cannot be
    /// answered: the turn is ended, or it would wait for ever.
    fn decode_cut(&mut self, start: &str) -> Vec<Update> {
        let head: String = start.chars().take(200).collect();
        if !head.contains("\"session/request_permission\"") || !self.busy {
            return Vec::new();
        }
        let mut updates = vec![Update::Notice {
            text: format!(
                "{} asked for something that is too long to show. The turn was stopped.",
                self.name
            ),
            level: NoticeLevel::Warning,
            once: false,
        }];
        updates.extend(self.interrupt().map(Update::Send));
        updates
    }

    fn user_message(&mut self, text: &str) -> String {
        self.message_with_images(text, &[])
    }

    fn message_with_images(&mut self, text: &str, images: &[ImageData]) -> String {
        let picture = |image: &ImageData| json!({ "type": "image", "mimeType": image.media_type, "data": image.base64 });
        let mut prompt: Vec<Value> = images.iter().map(picture).collect();
        if prompt.is_empty() || !text.is_empty() {
            prompt.push(json!({ "type": "text", "text": text }));
        }
        self.waiting.push_back(prompt);
        if self.opening {
            return String::new();
        }
        // Once more, if it could not be opened before.
        self.next_turn().unwrap_or_default()
    }

    fn interrupt(&mut self) -> Option<String> {
        // Kept for a turn that is on its way, not for a later one.
        self.interrupted = self.busy || !self.waiting.is_empty();
        if !self.busy {
            return Some(String::new());
        }
        // Whoever cancels a turn also answers what it asked.
        let mut lines: Vec<String> = self
            .requests
            .drain()
            .map(|(_, waiting)| waiting.cancelled())
            .collect();
        let params = json!({ "sessionId": self.session });
        let cancel = json!({ "jsonrpc": "2.0", "method": "session/cancel", "params": params });
        lines.push(cancel.to_string());
        Some(lines.join("\n"))
    }

    fn set_mode(&mut self, mode: ChatMode) -> Option<String> {
        self.mode = mode_id(mode);
        self.in_mode = false;
        if self.opening {
            // Once more, if it is being told the one before.
            self.moved = true;
        } else if self.session.is_some() {
            return self.open();
        }
        Some(String::new())
    }

    fn set_model(&mut self, model: Option<&str>) -> Option<String> {
        let model = model.map(str::to_string);
        if self.session.is_none() || self.opening {
            self.beginning.model = model;
            return Some(String::new());
        }
        // One that was refused before is not asked for again.
        self.beginning.model = None;
        self.ask_model(model, false)
    }

    fn answer(
        &mut self,
        request_id: &str,
        decision: PermissionDecision,
        message: Option<&str>,
        _suggestion: Option<&str>,
    ) -> Option<String> {
        let waiting = self.requests.remove(request_id)?;
        if decision == PermissionDecision::Allow {
            return Some(waiting.allowed());
        }
        self.denied.insert(waiting.call.clone());
        self.reasons.extend(message.map(str::to_string));
        Some(waiting.denied())
    }

    fn whole_request(&self, request_id: &str, _tool: &str) -> Option<PermissionDetail> {
        Some(self.requests.get(request_id)?.whole())
    }

    /// A command that was started to stay.
    fn has_work(&self) -> bool {
        self.calls.values().any(|kind| *kind == ToolKind::Command)
    }
}

#[cfg(all(test, unix))]
mod run_tests;
#[cfg(test)]
mod tests;
