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

pub mod claude;

use std::collections::HashMap;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin};
use tokio::sync::{mpsc, watch, Notify};
use workspace_protocol::agents::{
    AnswerPermission, ChatDeltaEvent, ChatItem, ChatItemBody, ChatItemEvent, ChatRemoved,
    ChatSession, ChatStatus, ChatTranscript, PendingPermission, PermissionDecision,
    PermissionStatus, StartChat, SubagentSummary, ToolKind, ToolStatus,
};

use super::{
    find_definition, locate_installed, now_ms, validate_title, validate_worktree, CommandRunner,
};
use crate::{Context, Error, EventBus, Result};

/// Topic of every event published here.
pub const TOPIC: &str = "agent_chat";

/// Longest message accepted, in bytes. It travels on the CLI's standard input,
/// so the command-line limit of terminal sessions does not apply.
const MAX_MESSAGE_BYTES: usize = 256 * 1024;
const MAX_DENY_MESSAGE_CHARS: usize = 2000;
/// Items kept per session. Older ones are dropped from the daemon's copy.
const MAX_ITEMS: usize = 5000;
/// How long a stopped agent gets to leave by itself before it is killed.
const STOP_GRACE: Duration = Duration::from_secs(2);
/// How long output is still read after the process has gone (a child of the
/// agent can hold the pipe open).
const DRAIN_LIMIT: Duration = Duration::from_secs(2);
/// How much of the agent's error output is kept to explain a crash.
const STDERR_TAIL_BYTES: usize = 2000;

/// A tool call in provider-neutral terms.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ToolCall {
    /// The provider's own name for the tool.
    pub tool: String,
    pub kind: ToolKind,
    pub target: Option<String>,
}

/// What one line from an agent means. `key` is the provider's id for a text
/// block or a tool call; it ties the start of something to its end.
#[derive(Debug, Clone, PartialEq)]
pub enum Update {
    Model(String),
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
    },
    /// A tool call or a sub-agent ended.
    ToolEnd {
        key: String,
        status: ToolStatus,
        added: Option<u32>,
        removed: Option<u32>,
    },
    Permission {
        request_id: String,
        call: ToolCall,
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
    },
    /// A line to write back to the agent.
    Send(String),
    /// The line could not be understood. It is counted and skipped.
    Malformed,
}

/// One provider's chat dialect.
pub trait ChatAdapter: Send + Sync {
    /// Arguments that start the CLI as a chat.
    fn args(&self) -> Vec<String>;
    /// A translator for one session in `worktree`.
    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec>;
}

/// Translates between one running agent's lines and ours. Must not panic on
/// any input.
pub trait ChatCodec: Send {
    /// What one line of the agent's output means.
    fn decode(&mut self, line: &str) -> Vec<Update>;
    /// The line that sends a user message.
    fn user_message(&mut self, text: &str) -> String;
    /// The line that interrupts the current turn, if the provider has one.
    fn interrupt(&mut self) -> Option<String>;
    /// The line that answers a permission request. `None` if the request is
    /// not known (any more).
    fn answer(
        &mut self,
        request_id: &str,
        decision: PermissionDecision,
        message: Option<&str>,
    ) -> Option<String>;
}

/// The providers that can chat, by provider id. Only built-in providers are
/// looked up here.
pub fn builtin_adapters() -> HashMap<String, Arc<dyn ChatAdapter>> {
    let mut adapters: HashMap<String, Arc<dyn ChatAdapter>> = HashMap::new();
    adapters.insert("claude".to_string(), Arc::new(claude::ClaudeAdapter));
    adapters
}

pub struct Service {
    ctx: Context,
    runner: Arc<dyn CommandRunner>,
    adapters: HashMap<String, Arc<dyn ChatAdapter>>,
    /// In start order.
    sessions: Arc<StdMutex<Vec<Arc<Entry>>>>,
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
    /// One of its recent tool calls names the worktree asked about.
    pub named: bool,
}

struct Entry {
    id: String,
    state: StdMutex<State>,
    /// Tells the supervisor to end the process.
    stop: Notify,
    /// Becomes true once the process has gone and the session is settled.
    exited: watch::Receiver<bool>,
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
    /// Lines for the agent's standard input. `None` once it is closed.
    stdin: Option<mpsc::UnboundedSender<String>>,
    turn_active: bool,
    interrupting: bool,
    stopping: bool,
    /// Status when no turn is running: idle, done or failed.
    resting: ChatStatus,
    malformed: u64,
    stderr_tail: Vec<u8>,
}

impl Service {
    pub fn new(
        ctx: Context,
        runner: Arc<dyn CommandRunner>,
        adapters: HashMap<String, Arc<dyn ChatAdapter>>,
    ) -> Self {
        Self {
            ctx,
            runner,
            adapters,
            sessions: Arc::new(StdMutex::new(Vec::new())),
        }
    }

    pub(super) fn chats(&self) -> Chats {
        Chats(self.sessions.clone())
    }

    /// The adapter for a provider, if it can chat. User-defined providers
    /// cannot: nothing says which dialect they speak.
    fn adapter(&self, provider_id: &str, builtin: bool) -> Option<Arc<dyn ChatAdapter>> {
        builtin.then(|| self.adapters.get(provider_id).cloned())?
    }

    pub fn supports(&self, provider_id: &str, builtin: bool) -> bool {
        self.adapter(provider_id, builtin).is_some()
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
        let state = entry.state.lock().unwrap();
        Ok(ChatTranscript {
            session: state.session.clone(),
            items: state.items.clone(),
        })
    }

    /// Starts a provider as a chat in a worktree, with a first message if
    /// `prompt` is given.
    pub async fn start(&self, request: StartChat) -> Result<ChatSession> {
        let provider = find_definition(&self.ctx.data_dir.join("agents"), request.provider.trim())?;
        let worktree = validate_worktree(&request.worktree).await?;
        let prompt = match request.prompt {
            Some(prompt) if !prompt.trim().is_empty() => Some(validate_message(&prompt)?),
            _ => None,
        };
        let title = validate_title(request.title, prompt.as_deref(), &provider.name)?;
        let Some(adapter) = self.adapter(&provider.id, provider.builtin) else {
            return Err(Error::Invalid(format!(
                "{} cannot run as a chat; start it in a terminal instead",
                provider.name
            )));
        };
        let program = locate_installed(self.runner.as_ref(), &provider)?;

        let mut command = tokio::process::Command::new(&program);
        command
            .args(provider.args.iter().cloned().chain(adapter.args()))
            .current_dir(&worktree)
            .envs(self.runner.env())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        let mut child = command
            .spawn()
            .map_err(|error| Error::other(format!("could not start {}: {error}", provider.name)))?;
        let (Some(stdin), Some(stdout), Some(stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            return Err(Error::other("the agent's pipes could not be opened"));
        };

        let (lines, pending_lines) = mpsc::unbounded_channel::<String>();
        let (exited_tx, exited) = watch::channel(false);
        let now = now_ms();
        let id = uuid::Uuid::new_v4().to_string();
        let entry = Arc::new(Entry {
            id: id.clone(),
            stop: Notify::new(),
            exited,
            state: StdMutex::new(State {
                events: self.ctx.events.clone(),
                provider_name: provider.name.clone(),
                session: ChatSession {
                    id,
                    provider: provider.id,
                    worktree: worktree.clone(),
                    title,
                    status: ChatStatus::Idle,
                    running: true,
                    model: None,
                    cost_usd: None,
                    pending: Vec::new(),
                    subagents: Vec::new(),
                    spawned: Vec::new(),
                    started_at_ms: now,
                    updated_at_ms: now,
                    seq: 0,
                },
                published: None,
                items: Vec::new(),
                first_item: 1,
                next_item: 1,
                keys: HashMap::new(),
                codec: adapter.codec(Path::new(&worktree)),
                stdin: Some(lines),
                turn_active: false,
                interrupting: false,
                stopping: false,
                resting: ChatStatus::Idle,
                malformed: 0,
                stderr_tail: Vec::new(),
            }),
        });

        // Listed, announced and given its first message before any output is
        // read, so the session's own events always come in order.
        let session = {
            let mut sessions = self.sessions.lock().unwrap();
            let mut state = entry.state.lock().unwrap();
            state.publish_session();
            if let Some(prompt) = &prompt {
                state.say(prompt);
            }
            sessions.push(entry.clone());
            state.session.clone()
        };

        tokio::spawn(write_lines(stdin, pending_lines));
        let reader = tokio::spawn(read_lines(stdout, entry.clone()));
        let errors = tokio::spawn(read_stderr(stderr, entry.clone()));
        tokio::spawn(supervise(child, entry, reader, errors, exited_tx));
        Ok(session)
    }

    /// Sends a user message, which starts a turn.
    pub fn send(&self, id: &str, text: &str) -> Result<ChatItem> {
        let text = validate_message(text)?;
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        if !state.session.running || state.stdin.is_none() {
            return Err(Error::Invalid(
                "this chat has ended; start a new one".into(),
            ));
        }
        if state.turn_active {
            return Err(Error::Invalid(
                "the agent is still working; wait for it or interrupt it first".into(),
            ));
        }
        Ok(state.say(&text))
    }

    /// Asks the agent to stop the current turn. The process stays alive. Does
    /// nothing when no turn is running.
    pub fn interrupt(&self, id: &str) -> Result<()> {
        let entry = self.entry(id)?;
        let mut state = entry.state.lock().unwrap();
        if !state.turn_active || !state.session.running {
            return Ok(());
        }
        let Some(line) = state.codec.interrupt() else {
            return Err(Error::Invalid(format!(
                "{} cannot be interrupted; stop it instead",
                state.provider_name
            )));
        };
        state.interrupting = true;
        state.write(line);
        Ok(())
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
        if !state
            .session
            .pending
            .iter()
            .any(|pending| pending.request_id == request_id)
        {
            return Err(unknown());
        }
        let message: Option<String> = answer
            .message
            .as_deref()
            .map(str::trim)
            .filter(|message| !message.is_empty())
            .map(|message| message.chars().take(MAX_DENY_MESSAGE_CHARS).collect());
        let line = state
            .codec
            .answer(request_id, answer.decision, message.as_deref())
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

    /// Ends the agent's process and waits for it to go. The session stays
    /// listed with its transcript. Does nothing if it has already ended.
    pub async fn stop(&self, id: &str) -> Result<()> {
        let entry = self.entry(id)?;
        entry.stop().await;
        Ok(())
    }

    /// Stops the session if it is running, then forgets it.
    pub async fn remove(&self, id: &str) -> Result<()> {
        let entry = self.entry(id)?;
        entry.stop().await;
        let removed = {
            let mut sessions = self.sessions.lock().unwrap();
            let before = sessions.len();
            sessions.retain(|other| other.id != id);
            sessions.len() != before
        };
        if removed {
            self.ctx
                .events
                .publish(TOPIC, "removed", ChatRemoved { id: id.to_string() });
        }
        Ok(())
    }
}

impl Chats {
    fn entries(&self) -> Vec<Arc<Entry>> {
        self.0.lock().unwrap().clone()
    }

    /// Every chat whose agent is alive, and whether a tool call it made
    /// lately names the worktree at `path` or its `branch`.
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
                    named: recently_named(&state.items, now, path, branch),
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

    /// Records that chat `id` created the worktree at `path` and announces
    /// the changed session.
    pub(super) fn add_spawned(&self, id: &str, path: &str) {
        if let Some(entry) = self.entries().iter().find(|entry| entry.id == id) {
            let mut state = entry.state.lock().unwrap();
            state.session.spawned.push(path.to_string());
            state.publish_session();
        }
    }

    /// The worktree at `path` is gone: no chat lists it any more.
    pub(super) fn remove_spawned(&self, path: &str) {
        for entry in self.entries() {
            let mut state = entry.state.lock().unwrap();
            if state.session.spawned.iter().any(|spawned| spawned == path) {
                state.session.spawned.retain(|spawned| spawned != path);
                state.publish_session();
            }
        }
    }
}

/// How far back a tool call still counts as what created a new worktree.
const SPAWN_WINDOW_MS: u64 = 5 * 60 * 1000;
/// How many of the latest transcript items are looked at for it.
const SPAWN_WINDOW_ITEMS: usize = 200;

/// True if a tool call started within [`SPAWN_WINDOW_MS`] before `now_ms`
/// names the worktree at `path`, by its path, its directory name or `branch`.
fn recently_named(items: &[ChatItem], now_ms: u64, path: &str, branch: Option<&str>) -> bool {
    let path = path.trim_end_matches('/');
    let directory = path.rsplit('/').next().unwrap_or(path);
    let names = [Some(path), Some(directory), branch];
    items
        .iter()
        .rev()
        .take(SPAWN_WINDOW_ITEMS)
        .filter(|item| now_ms.saturating_sub(item.at_ms) <= SPAWN_WINDOW_MS)
        .filter_map(|item| match &item.body {
            ChatItemBody::Tool {
                target: Some(target),
                ..
            } => Some(target.as_str()),
            _ => None,
        })
        .any(|target| names.iter().flatten().any(|name| mentions(target, name)))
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
    async fn stop(&self) {
        {
            let mut state = self.state.lock().unwrap();
            if !state.session.running {
                return;
            }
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
                self.stop.notify_one();
            }
        }
        let mut exited = self.exited.clone();
        // An error means the supervisor is gone, which is also an end.
        let _ = exited.wait_for(|exited| *exited).await;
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
    fn status(&self) -> ChatStatus {
        if !self.session.pending.is_empty() {
            ChatStatus::Needs
        } else if self.turn_active {
            ChatStatus::Working
        } else {
            self.resting
        }
    }

    /// Publishes the session if anything a client can see has changed.
    fn publish_session(&mut self) {
        self.session.status = self.status();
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
        self.session.updated_at_ms = now_ms();
        self.session.seq += 1;
        self.published = Some(self.session.clone());
        self.events.publish(TOPIC, "session", &self.session);
    }

    fn write(&mut self, line: String) {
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

    fn next_seq(&mut self) -> u64 {
        self.session.seq += 1;
        self.session.seq
    }

    fn publish_item(&mut self, index: usize) {
        let event = ChatItemEvent {
            session_id: self.session.id.clone(),
            seq: self.next_seq(),
            item: self.items[index].clone(),
        };
        self.events.publish(TOPIC, "item", event);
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
            self.items.drain(..excess);
            self.first_item += excess as u64;
        }
        number
    }

    /// Records a user message and hands it to the agent, which starts a turn.
    fn say(&mut self, text: &str) -> ChatItem {
        let number = self.push(ChatItemBody::User {
            text: text.to_string(),
        });
        let line = self.codec.user_message(text);
        self.write(line);
        self.turn_active = true;
        self.interrupting = false;
        self.publish_session();
        let index = self.index_of(number).expect("the item was just added");
        self.items[index].clone()
    }

    fn apply(&mut self, update: Update) {
        match update {
            Update::Model(model) => self.session.model = Some(model),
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
                    });
                    self.keys.insert(key, number);
                }
            },
            Update::TextEnd { key, text } => match self.index_of_key(&key) {
                Some(index) => {
                    let ChatItemBody::Assistant {
                        text: whole,
                        streaming,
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
                    status: ToolStatus::Running,
                    added: None,
                    removed: None,
                    subagent,
                });
                self.keys.insert(key, number);
            }
            Update::Subagent {
                key,
                name,
                description,
            } => {
                if self.keys.contains_key(&key) {
                    return;
                }
                let number = self.push(ChatItemBody::Subagent {
                    name: name.clone(),
                    description: description.clone(),
                    status: ToolStatus::Running,
                });
                self.keys.insert(key, number);
                self.session.subagents.push(SubagentSummary {
                    item_id: format!("i{number}"),
                    name,
                    description,
                    status: ToolStatus::Running,
                });
            }
            Update::ToolEnd {
                key,
                status,
                added,
                removed,
            } => {
                if let Some(index) = self.index_of_key(&key) {
                    self.end_tool(index, status, added, removed);
                } else if let Some(number) = self.keys.get(&key) {
                    // Its item is no longer kept; the summary still is.
                    let item_id = format!("i{number}");
                    self.end_subagent_summary(&item_id, status);
                }
            }
            Update::Permission { request_id, call } => {
                if self
                    .session
                    .pending
                    .iter()
                    .any(|pending| pending.request_id == request_id)
                {
                    return;
                }
                let number = self.push(ChatItemBody::Permission {
                    request_id: request_id.clone(),
                    tool: call.tool.clone(),
                    kind: call.kind,
                    target: call.target.clone(),
                    status: PermissionStatus::Pending,
                });
                self.session.pending.push(PendingPermission {
                    request_id,
                    item_id: format!("i{number}"),
                    tool: call.tool,
                    kind: call.kind,
                    target: call.target,
                    at_ms: now_ms(),
                });
            }
            Update::PermissionCancelled { request_id } => {
                self.resolve_permission(&request_id, PermissionStatus::Cancelled);
            }
            Update::TurnEnd {
                ok,
                error,
                duration_ms,
                cost_usd,
            } => {
                let interrupted = self.interrupting;
                let ok = ok && !interrupted;
                // A sub-agent can outlive a turn that went well (it may run in
                // the background); nothing else can.
                self.settle(
                    if ok {
                        ToolStatus::Done
                    } else {
                        ToolStatus::Failed
                    },
                    !ok,
                );
                if cost_usd.is_some() {
                    self.session.cost_usd = cost_usd;
                }
                self.turn_active = false;
                self.interrupting = false;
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
                });
            }
            Update::Send(line) => self.write(line),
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

    /// Closes whatever is still open: streamed text ends, unanswered requests
    /// are cancelled, running tools get `outcome`, and running sub-agents too
    /// when `subagents_too`.
    fn settle(&mut self, outcome: ToolStatus, subagents_too: bool) {
        for request_id in self
            .session
            .pending
            .iter()
            .map(|pending| pending.request_id.clone())
            .collect::<Vec<_>>()
        {
            self.resolve_permission(&request_id, PermissionStatus::Cancelled);
        }
        for index in 0..self.items.len() {
            match &mut self.items[index].body {
                ChatItemBody::Assistant { streaming, .. } if *streaming => {
                    *streaming = false;
                    self.publish_item(index);
                }
                ChatItemBody::Tool {
                    status: ToolStatus::Running,
                    ..
                } => self.end_tool(index, outcome, None, None),
                ChatItemBody::Subagent {
                    status: ToolStatus::Running,
                    ..
                } if subagents_too => self.end_tool(index, outcome, None, None),
                _ => {}
            }
        }
        if subagents_too {
            for summary in &mut self.session.subagents {
                if summary.status == ToolStatus::Running {
                    summary.status = outcome;
                }
            }
        }
    }

    /// The process has gone.
    fn finish(&mut self, exit_code: Option<i32>) {
        self.stdin = None;
        self.session.running = false;
        self.settle(ToolStatus::Failed, true);
        if self.stopping {
            if self.turn_active {
                self.resting = ChatStatus::Idle;
            }
        } else if self.turn_active || exit_code != Some(0) {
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
        self.interrupting = false;
        self.publish_session();
    }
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
    let mut reader = BufReader::new(stdout);
    let mut line = Vec::new();
    loop {
        line.clear();
        match reader.read_until(b'\n', &mut line).await {
            Ok(0) | Err(_) => break,
            // Bytes that are not UTF-8 become a line that does not parse.
            Ok(_) => entry.on_line(&String::from_utf8_lossy(&line)),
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
    exited: watch::Sender<bool>,
) {
    let status = tokio::select! {
        status = child.wait() => status,
        _ = entry.stop.notified() => {
            match tokio::time::timeout(STOP_GRACE, child.wait()).await {
                Ok(status) => status,
                Err(_) => {
                    let _ = child.start_kill();
                    child.wait().await
                }
            }
        }
    };
    // Whatever it printed before going is part of the transcript.
    for mut task in [reader, errors] {
        if tokio::time::timeout(DRAIN_LIMIT, &mut task).await.is_err() {
            task.abort();
        }
    }
    let exit_code = status.ok().and_then(|status| status.code());
    entry.state.lock().unwrap().finish(exit_code);
    let _ = exited.send(true);
}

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
mod tests;
