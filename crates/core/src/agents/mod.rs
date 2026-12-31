//! Agent providers (Claude Code, Codex, Gemini, opencode, Antigravity,
//! user-defined) and the sessions started with them.
//!
//! - **Providers** are data ([`providers::ProviderDef`]): detection, sign-in
//!   and session start are all "run this binary with these arguments".
//! - **Sessions** run in daemon-owned terminals started through the injected
//!   [`Spawner`]. This service only tracks them: it listens for
//!   `terminal`/`exited` on the event bus and turns that into a session status
//!   and an `agents`/`finished` event. They are saved in
//!   `data_dir/agents/sessions.json` and come back when the daemon starts
//!   again: one that was running is started again in its terminal, with the
//!   provider's arguments for continuing its last conversation.
//! - **Worktrees agents create** are linked to the agent that made them, when
//!   there is evidence of which one did, and remembered in
//!   `data_dir/agents/spawned.json` until the worktree is removed.
//!
//! - **Chat sessions** ([`chat`]) run a provider as a structured conversation
//!   instead: a plain child process speaking JSON lines, with a transcript,
//!   permission requests and a status. Only some providers can.
//!
//! Credentials: this module never reads, stores, logs or returns a provider
//! credential. Sign-in and sign-out run the provider's own login and logout
//! commands in a terminal the user completes them in, and sign-in status is the
//! exit code of the provider's own status command with its output discarded.
//! Signing out deletes nothing itself: whatever is removed, the provider's own
//! command removes.

pub mod chat;
pub mod providers;
pub mod runner;
pub mod testing;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::{SystemTime, UNIX_EPOCH};

use futures_util::future::join_all;
use tokio::sync::{broadcast::error::RecvError, Mutex};
use tokio::task::JoinHandle;
use workspace_protocol::agents::{
    AgentKind, AuthStatus, LoginStarted, Provider, Session, SessionFinished, SessionStarted,
    SessionStatus, SpawnedWorktree, SpawningAgent, StartSession, WorktreeSpawned,
};
use workspace_protocol::Event;

use crate::{Context, Error, EventBus, Result, SpawnRequest, Spawner};

pub use providers::{PromptStyle, ProviderDef};
pub use runner::{CommandRunner, SystemRunner};

/// Longest initial prompt accepted, in bytes. It travels as one command-line
/// argument, so it has to stay well under the operating system's limit.
const MAX_PROMPT_BYTES: usize = 16 * 1024;
const MAX_TITLE_CHARS: usize = 120;
/// How much of a prompt is used as the default title.
const TITLE_FROM_PROMPT_CHARS: usize = 60;
/// File name of the saved sessions, inside `data_dir/agents/`.
pub const SESSIONS_FILE: &str = "sessions.json";
/// File name of the record of who created which worktree, in the same place.
pub const SPAWNED_FILE: &str = "spawned.json";
/// An agent in a terminal is taken to have made a worktree only if its
/// terminal printed something or was typed into this shortly before. Longer
/// than the worktrees feature takes to notice a worktree when it has to poll.
const TERMINAL_ACTIVE_WINDOW_MS: u64 = 15 * 1000;

struct Shared {
    events: EventBus,
    /// Where `sessions` is saved after every change.
    sessions_file: PathBuf,
    /// Set by [`Service::shutdown`]: nothing is saved from then on.
    frozen: AtomicBool,
    /// In start order. Held across `Spawner::spawn` in [`Service::start`] so
    /// the exit of a short-lived process is never handled before its session
    /// is recorded.
    sessions: Mutex<Vec<Session>>,
    chats: chat::Chats,
    /// Tells when an agent's terminal was last active.
    spawner: Arc<dyn Spawner>,
    /// Where `spawned` is saved after every change.
    spawned_file: PathBuf,
    /// Who created which worktree. It outlasts the sessions, so the worktree
    /// is still known as an agent's after its session has been forgotten.
    spawned: StdMutex<Vec<SpawnedWorktree>>,
}

pub struct Service {
    ctx: Context,
    spawner: Arc<dyn Spawner>,
    runner: Arc<dyn CommandRunner>,
    shared: Arc<Shared>,
    listener: JoinHandle<()>,
    /// Chat sessions: providers run as structured conversations.
    pub chat: chat::Service,
}

impl Service {
    /// `spawner` starts agent processes in daemon-owned terminals.
    ///
    /// Must be called from inside a Tokio runtime.
    pub fn new(ctx: Context, spawner: Arc<dyn Spawner>) -> Self {
        Self::with_runner(ctx, spawner, Arc::new(SystemRunner::new()))
    }

    /// Like [`Service::new`] with process execution replaced, for tests.
    pub fn with_runner(
        ctx: Context,
        spawner: Arc<dyn Spawner>,
        runner: Arc<dyn CommandRunner>,
    ) -> Self {
        Self::with_chat_adapters(ctx, spawner, runner, chat::builtin_adapters())
    }

    /// Like [`Service::with_runner`] with the chat dialects replaced too, by
    /// provider id. Tests use it to run a script in place of a real CLI.
    pub fn with_chat_adapters(
        ctx: Context,
        spawner: Arc<dyn Spawner>,
        runner: Arc<dyn CommandRunner>,
        chat_adapters: HashMap<String, Arc<dyn chat::ChatAdapter>>,
    ) -> Self {
        let chat = chat::Service::new(ctx.clone(), runner.clone(), chat_adapters);
        // Subscribe before anything is started so no exit can be missed.
        let mut events = ctx.events.subscribe();
        let agents_dir = ctx.data_dir.join("agents");
        let sessions_file = agents_dir.join(SESSIONS_FILE);
        let mut sessions = load_sessions(&sessions_file);
        let resumed = resume_sessions(
            &mut sessions,
            &agents_dir,
            spawner.as_ref(),
            runner.as_ref(),
        );
        let spawned_file = agents_dir.join(SPAWNED_FILE);
        let shared = Arc::new(Shared {
            events: ctx.events.clone(),
            sessions_file,
            frozen: AtomicBool::new(false),
            sessions: Mutex::new(sessions.clone()),
            chats: chat.chats(),
            spawner: spawner.clone(),
            spawned: StdMutex::new(load_spawned(&spawned_file)),
            spawned_file,
        });
        if resumed {
            shared.save(&sessions);
        }
        let listener = tokio::spawn({
            let shared = shared.clone();
            async move {
                loop {
                    match events.recv().await {
                        Ok(event) => shared.on_event(&event).await,
                        Err(RecvError::Lagged(missed)) => {
                            tracing::warn!(
                                missed,
                                "agents fell behind the event bus; a session may stay marked running, or a new worktree may not be linked to its agent"
                            );
                        }
                        Err(RecvError::Closed) => break,
                    }
                }
            }
        });
        Self {
            chat,
            ctx,
            spawner,
            runner,
            shared,
            listener,
        }
    }

    fn agents_dir(&self) -> PathBuf {
        self.ctx.data_dir.join("agents")
    }

    fn definitions(&self) -> Vec<ProviderDef> {
        providers::load(&self.agents_dir())
    }

    fn definition(&self, id: &str) -> Result<ProviderDef> {
        find_definition(&self.agents_dir(), id)
    }

    fn installed_program(&self, provider: &ProviderDef) -> Result<String> {
        locate_installed(self.runner.as_ref(), provider)
    }

    /// Every known provider with whether it is installed and signed in.
    pub async fn providers(&self) -> Vec<Provider> {
        join_all(
            self.definitions()
                .into_iter()
                .map(|definition| self.inspect(definition)),
        )
        .await
    }

    async fn inspect(&self, definition: ProviderDef) -> Provider {
        let program = self.runner.locate(&definition.program);
        let (version, auth) = match &program {
            Some(program) => {
                tokio::join!(
                    self.runner.first_line(program, &definition.version_args),
                    self.auth_status(program, &definition),
                )
            }
            None => (None, AuthStatus::Unknown),
        };
        Provider {
            installed: program.is_some(),
            version,
            auth,
            can_login: definition.login_args.is_some(),
            can_logout: definition.logout_args.is_some(),
            builtin: definition.builtin,
            chat: self.chat.supports(&definition.id, definition.builtin),
            id: definition.id,
            name: definition.name,
        }
    }

    async fn auth_status(&self, program: &Path, definition: &ProviderDef) -> AuthStatus {
        let Some(args) = &definition.status_args else {
            return AuthStatus::Unknown;
        };
        match self.runner.exit_code(program, args).await {
            Some(0) => AuthStatus::SignedIn,
            Some(_) => AuthStatus::SignedOut,
            None => AuthStatus::Unknown,
        }
    }

    /// Starts the provider's own sign-in flow in a terminal, where the user
    /// completes it. Nothing about the result passes through this service.
    pub async fn login(&self, provider_id: &str) -> Result<LoginStarted> {
        let provider = self.definition(provider_id)?;
        let args = provider.login_args.clone();
        self.account_command(&provider, args, "sign-in", "Sign in to")
            .await
    }

    /// Starts the provider's own sign-out command in a terminal. This service
    /// deletes nothing itself and never opens a credential file: whatever is
    /// removed, the provider's command removes.
    pub async fn logout(&self, provider_id: &str) -> Result<LoginStarted> {
        let provider = self.definition(provider_id)?;
        let args = provider.logout_args.clone();
        self.account_command(&provider, args, "sign-out", "Sign out of")
            .await
    }

    /// Runs one of the provider's own account commands in a terminal titled
    /// `<title_prefix> <provider name>`, started in the home directory.
    async fn account_command(
        &self,
        provider: &ProviderDef,
        args: Option<Vec<String>>,
        what: &str,
        title_prefix: &str,
    ) -> Result<LoginStarted> {
        let Some(args) = args else {
            return Err(Error::Invalid(format!(
                "{} has no {what} command configured",
                provider.name
            )));
        };
        let program = self.installed_program(provider)?;
        let terminal_id = self
            .spawner
            .spawn(SpawnRequest {
                cwd: dirs::home_dir().unwrap_or_else(|| self.ctx.data_dir.clone()),
                program,
                args,
                env: self.runner.env(),
                title: Some(format!("{title_prefix} {}", provider.name)),
            })
            .await?;
        Ok(LoginStarted { terminal_id })
    }

    /// Starts an agent in a worktree and begins tracking it.
    pub async fn start(&self, request: StartSession) -> Result<Session> {
        let provider = self.definition(request.provider.trim())?;
        let worktree = validate_worktree(&request.worktree).await?;
        let prompt = validate_prompt(request.prompt)?;
        let title = validate_title(request.title, prompt.as_deref(), &provider.name)?;
        let program = self.installed_program(&provider)?;

        let mut sessions = self.shared.sessions.lock().await;
        let terminal_id = self
            .spawner
            .spawn(SpawnRequest {
                cwd: PathBuf::from(&worktree),
                program,
                args: provider.session_args(prompt.as_deref()),
                env: self.runner.env(),
                title: Some(title.clone()),
            })
            .await?;
        let session = Session {
            id: uuid::Uuid::new_v4().to_string(),
            provider: provider.id,
            worktree,
            terminal_id,
            title,
            status: SessionStatus::Running,
            exit_code: None,
            started_at_ms: now_ms(),
            spawned: Vec::new(),
        };
        sessions.push(session.clone());
        self.shared.save(&sessions);
        // Published before the lock is released so `started` always precedes
        // `finished`, even for a process that exits at once.
        self.shared.events.publish(
            "agents",
            "started",
            SessionStarted {
                id: session.id.clone(),
                provider: session.provider.clone(),
                worktree: session.worktree.clone(),
                terminal_id: session.terminal_id.clone(),
            },
        );
        drop(sessions);
        Ok(session)
    }

    /// Stops saving sessions for good. Call it before the daemon goes away:
    /// its terminals are killed then, and that must not be remembered as the
    /// agents having ended, or none would be started again next time.
    /// Everything up to here is already on disk.
    pub fn shutdown(&self) {
        self.shared.frozen.store(true, Ordering::Release);
    }

    /// Every tracked session, oldest first.
    pub async fn sessions(&self) -> Vec<Session> {
        self.shared.sessions.lock().await.clone()
    }

    /// Every worktree an agent created that is still there, oldest first.
    /// Unlike a session's `spawned`, this outlasts the session.
    pub fn spawned(&self) -> Vec<SpawnedWorktree> {
        self.shared.spawned.lock().unwrap().clone()
    }

    /// Forgets a session that has ended. A running session must be stopped
    /// first, by closing its terminal (`DELETE /api/terminal/{id}`).
    pub async fn forget(&self, id: &str) -> Result<()> {
        let mut sessions = self.shared.sessions.lock().await;
        let index = sessions
            .iter()
            .position(|session| session.id == id)
            .ok_or_else(|| Error::NotFound(format!("agent session \"{id}\"")))?;
        if sessions[index].status == SessionStatus::Running {
            return Err(Error::Invalid(
                "this agent is still running; stop its terminal first".into(),
            ));
        }
        sessions.remove(index);
        self.shared.save(&sessions);
        Ok(())
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.listener.abort();
    }
}

impl Shared {
    /// Writes the sessions to disk. Failing to is reported in the log and
    /// otherwise ignored: the sessions themselves are unaffected.
    fn save(&self, sessions: &[Session]) {
        if self.frozen.load(Ordering::Acquire) {
            return;
        }
        if let Err(error) = save_sessions(&self.sessions_file, sessions) {
            tracing::warn!(path = %self.sessions_file.display(), %error, "could not save agent sessions");
        }
    }

    async fn on_event(&self, event: &Event) {
        match (event.topic.as_str(), event.kind.as_str()) {
            ("terminal", "exited") => self.on_terminal_exited(event).await,
            ("worktrees", "created") => self.on_worktree_created(event).await,
            ("worktrees", "removed") => self.on_worktree_removed(event).await,
            // Answered in order, so a test can wait until everything it
            // published before this has been handled, however slow the machine.
            #[cfg(test)]
            ("test", "barrier") => self.events.publish("test", "passed", event.payload.clone()),
            _ => {}
        }
    }

    async fn on_terminal_exited(&self, event: &Event) {
        let Some(terminal_id) = event.payload.get("id").and_then(|id| id.as_str()) else {
            return;
        };
        let exit_code = event
            .payload
            .get("exit_code")
            .and_then(|code| code.as_i64())
            .and_then(|code| i32::try_from(code).ok());

        let finished = {
            let mut sessions = self.sessions.lock().await;
            let Some(session) = sessions.iter_mut().find(|session| {
                session.terminal_id == terminal_id && session.status == SessionStatus::Running
            }) else {
                return;
            };
            session.exit_code = exit_code;
            session.status = if exit_code == Some(0) {
                SessionStatus::Finished
            } else {
                SessionStatus::Failed
            };
            let finished = SessionFinished {
                id: session.id.clone(),
                provider: session.provider.clone(),
                worktree: session.worktree.clone(),
                exit_code,
            };
            self.save(&sessions);
            finished
        };
        self.events.publish("agents", "finished", finished);
    }

    /// A worktree appeared that the app did not make. If it is clear which
    /// agent made it, that agent's session lists it from now on.
    async fn on_worktree_created(&self, event: &Event) {
        let Ok(created) = serde_json::from_value::<WorktreeCreated>(event.payload.clone()) else {
            return;
        };
        if created.origin != "external" {
            return;
        }
        let new = canonical(&created.path).await;
        let mut siblings = Vec::new();
        for worktree in &created.worktrees {
            let worktree = canonical(worktree).await;
            if worktree != new {
                siblings.push(worktree);
            }
        }

        let mut sessions = self.sessions.lock().await;
        let already_known = sessions
            .iter()
            .any(|session| session.spawned.contains(&created.path))
            || self.chats.has_spawned(&created.path)
            || self.has_spawned(&created.path);
        if already_known {
            return;
        }

        // Agents that are running in another worktree of the same repository.
        let now = now_ms();
        let mut candidates = Vec::new();
        for session in sessions.iter() {
            if session.status == SessionStatus::Running
                && siblings.contains(&canonical(&session.worktree).await)
            {
                let active = self
                    .spawner
                    .last_activity_ms(&session.terminal_id)
                    .is_some_and(|at| now.saturating_sub(at) <= TERMINAL_ACTIVE_WINDOW_MS);
                candidates.push(Candidate {
                    agent: SpawningAgent {
                        kind: AgentKind::Terminal,
                        id: session.id.clone(),
                        provider: session.provider.clone(),
                        worktree: session.worktree.clone(),
                    },
                    evidence: active.then_some(Evidence::Active),
                });
            }
        }
        for chat in self.chats.running(&created.path, created.branch.as_deref()) {
            if siblings.contains(&canonical(&chat.worktree).await) {
                candidates.push(Candidate {
                    agent: SpawningAgent {
                        kind: AgentKind::Chat,
                        id: chat.id,
                        provider: chat.provider,
                        worktree: chat.worktree,
                    },
                    evidence: if chat.named {
                        Some(Evidence::Named)
                    } else if chat.made {
                        Some(Evidence::Made)
                    } else {
                        None
                    },
                });
            }
        }
        let Some(agent) = pick(candidates) else {
            return;
        };

        match agent.kind {
            AgentKind::Terminal => {
                if let Some(session) = sessions.iter_mut().find(|session| session.id == agent.id) {
                    session.spawned.push(created.path.clone());
                }
                self.save(&sessions);
            }
            // Publishes `agent_chat`/`session`, so chat lists refresh.
            AgentKind::Chat => self.chats.add_spawned(&agent.id, &created.path),
        }
        self.remember_spawned(SpawnedWorktree {
            path: created.path.clone(),
            provider: agent.provider.clone(),
            kind: agent.kind,
            at_ms: now,
        });
        self.events.publish(
            "agents",
            "worktree_spawned",
            WorktreeSpawned {
                repo: created.repo,
                path: created.path,
                branch: created.branch,
                agent,
            },
        );
    }

    /// A worktree is gone, so no session lists it any more. If one is made at
    /// the same path later, it can be linked to whoever makes it then.
    async fn on_worktree_removed(&self, event: &Event) {
        let Some(path) = event.payload.get("path").and_then(|path| path.as_str()) else {
            return;
        };
        let mut sessions = self.sessions.lock().await;
        let mut changed = false;
        for session in sessions.iter_mut() {
            let before = session.spawned.len();
            session.spawned.retain(|spawned| spawned != path);
            changed |= session.spawned.len() != before;
        }
        if changed {
            self.save(&sessions);
        }
        drop(sessions);
        self.chats.remove_spawned(path);
        self.forget_spawned(path);
    }

    fn has_spawned(&self, path: &str) -> bool {
        let spawned = self.spawned.lock().unwrap();
        spawned.iter().any(|worktree| worktree.path == path)
    }

    fn remember_spawned(&self, worktree: SpawnedWorktree) {
        let mut spawned = self.spawned.lock().unwrap();
        spawned.push(worktree);
        self.save_spawned(&spawned);
    }

    fn forget_spawned(&self, path: &str) {
        let mut spawned = self.spawned.lock().unwrap();
        let before = spawned.len();
        spawned.retain(|worktree| worktree.path != path);
        if spawned.len() != before {
            self.save_spawned(&spawned);
        }
    }

    /// Like [`Shared::save`], for the record of who created which worktree.
    fn save_spawned(&self, spawned: &[SpawnedWorktree]) {
        if self.frozen.load(Ordering::Acquire) {
            return;
        }
        if let Err(error) = save_json(&self.spawned_file, spawned) {
            tracing::warn!(path = %self.spawned_file.display(), %error, "could not save which agents created which worktrees");
        }
    }
}

/// What this service reads of a `worktrees`/`created` payload.
#[derive(serde::Deserialize)]
struct WorktreeCreated {
    /// The repository's main worktree.
    repo: String,
    path: String,
    #[serde(default)]
    branch: Option<String>,
    /// `app` when the daemon made it, `external` when something else did.
    origin: String,
    /// Every worktree of the repository, the new one included.
    #[serde(default)]
    worktrees: Vec<String>,
}

/// An agent that could have made a new worktree.
struct Candidate {
    agent: SpawningAgent,
    /// What says it did, if anything does.
    evidence: Option<Evidence>,
}

/// What says an agent made a new worktree, strongest first.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Evidence {
    /// A chat: one of its recent tool calls names the worktree.
    Named,
    /// A chat: it started something that creates worktrees a moment ago.
    Made,
    /// An agent in a terminal: the terminal was active a moment ago. This
    /// counts only when no other agent runs in the repository.
    Active,
}

/// The agent that made the worktree: the only chat that named it, else the
/// only chat that was creating worktrees, else an agent in a terminal that is
/// the only agent there and was active. Running there is not enough, and with
/// any doubt left it is nobody: a person may have made it by hand.
fn pick(candidates: Vec<Candidate>) -> Option<SpawningAgent> {
    let alone = candidates.len() == 1;
    for evidence in [Evidence::Named, Evidence::Made, Evidence::Active] {
        let mut with: Vec<&Candidate> = candidates
            .iter()
            .filter(|candidate| candidate.evidence == Some(evidence))
            .collect();
        match with.len() {
            0 => continue,
            1 if evidence != Evidence::Active || alone => {
                return with.pop().map(|candidate| candidate.agent.clone())
            }
            _ => return None,
        }
    }
    None
}

/// A path in the form two spellings of the same directory share, so `/tmp/w`
/// and `/private/tmp/w/` compare equal. A path that is not there is only
/// tidied.
async fn canonical(path: &str) -> PathBuf {
    match tokio::fs::canonicalize(path).await {
        Ok(real) => real,
        Err(_) => {
            let tidy = path.trim_end_matches('/');
            PathBuf::from(if tidy.is_empty() { "/" } else { tidy })
        }
    }
}

/// The sessions saved in `path`. A missing file is normal. One that cannot be
/// read is reported in the log and ignored, so it never stops the daemon from
/// starting.
fn load_sessions(path: &Path) -> Vec<Session> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "cannot read saved agent sessions; starting with none");
            return Vec::new();
        }
    };
    serde_json::from_slice(&bytes).unwrap_or_else(|error| {
        tracing::warn!(path = %path.display(), %error, "ignoring saved agent sessions that cannot be read");
        Vec::new()
    })
}

/// Who created which worktree, as saved in `path`, without the worktrees that
/// are no longer there (removed while the daemon was not running). A missing
/// file is normal; one that cannot be read is logged and ignored.
fn load_spawned(path: &Path) -> Vec<SpawnedWorktree> {
    let bytes = match std::fs::read(path) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Vec::new(),
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "cannot read which agents created which worktrees");
            return Vec::new();
        }
    };
    let saved: Vec<SpawnedWorktree> = serde_json::from_slice(&bytes).unwrap_or_else(|error| {
        tracing::warn!(path = %path.display(), %error, "ignoring an unreadable record of which agents created which worktrees");
        Vec::new()
    });
    let before = saved.len();
    let kept: Vec<SpawnedWorktree> = saved
        .into_iter()
        .filter(|worktree| Path::new(&worktree.path).is_dir())
        .collect();
    if kept.len() != before {
        if let Err(error) = save_json(path, &kept) {
            tracing::warn!(path = %path.display(), %error, "could not save which agents created which worktrees");
        }
    }
    kept
}

fn save_sessions(path: &Path, sessions: &[Session]) -> Result<()> {
    save_json(path, sessions)
}

/// Writes to a temporary file and renames it, so a crash never leaves a
/// half-written list.
fn save_json<T: serde::Serialize>(path: &Path, list: &[T]) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = path.with_extension("json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec_pretty(list).map_err(Error::other)?,
    )?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

/// Starts every saved session that was running again, in its own terminal.
/// One that cannot be started (its provider or its worktree is gone, or the
/// terminal would not start) becomes a failed session instead. Returns whether
/// any session changed.
fn resume_sessions(
    sessions: &mut [Session],
    agents_dir: &Path,
    spawner: &dyn Spawner,
    runner: &dyn CommandRunner,
) -> bool {
    let mut changed = false;
    for session in sessions
        .iter_mut()
        .filter(|session| session.status == SessionStatus::Running)
    {
        if let Err(error) = resume_session(session, agents_dir, spawner, runner) {
            tracing::warn!(session = %session.id, provider = %session.provider, %error, "could not start an agent session again");
            session.status = SessionStatus::Failed;
            session.exit_code = None;
            changed = true;
        }
    }
    changed
}

fn resume_session(
    session: &Session,
    agents_dir: &Path,
    spawner: &dyn Spawner,
    runner: &dyn CommandRunner,
) -> Result<()> {
    let provider = find_definition(agents_dir, &session.provider)?;
    let program = locate_installed(runner, &provider)?;
    let worktree = PathBuf::from(&session.worktree);
    if !worktree.is_absolute() || !worktree.is_dir() {
        return Err(Error::Invalid(format!(
            "worktree \"{}\" is not a directory on this machine",
            session.worktree
        )));
    }
    spawner.respawn(
        &session.terminal_id,
        SpawnRequest {
            cwd: worktree,
            program,
            // Never the original prompt: that would do the work again.
            args: provider.resume_session_args(),
            env: runner.env(),
            title: Some(session.title.clone()),
        },
    )
}

fn find_definition(agents_dir: &Path, id: &str) -> Result<ProviderDef> {
    providers::load(agents_dir)
        .into_iter()
        .find(|provider| provider.id == id)
        .ok_or_else(|| Error::NotFound(format!("agent provider \"{id}\"")))
}

fn locate_installed(runner: &dyn CommandRunner, provider: &ProviderDef) -> Result<String> {
    let path = runner.locate(&provider.program).ok_or_else(|| {
        Error::Invalid(format!(
            "{} is not installed on this machine (looked for \"{}\")",
            provider.name, provider.program
        ))
    })?;
    Ok(path.to_string_lossy().into_owned())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|elapsed| elapsed.as_millis() as u64)
        .unwrap_or(0)
}

async fn validate_worktree(worktree: &str) -> Result<String> {
    if worktree.is_empty() || worktree.contains('\0') {
        return Err(Error::Invalid("worktree is required".into()));
    }
    let path = Path::new(worktree);
    if !path.is_absolute() {
        return Err(Error::Invalid("worktree must be an absolute path".into()));
    }
    match tokio::fs::metadata(path).await {
        Ok(metadata) if metadata.is_dir() => Ok(worktree.to_string()),
        _ => Err(Error::Invalid(format!(
            "worktree \"{worktree}\" is not a directory on this machine"
        ))),
    }
}

fn validate_prompt(prompt: Option<String>) -> Result<Option<String>> {
    let Some(prompt) = prompt else {
        return Ok(None);
    };
    let prompt = prompt.trim();
    if prompt.is_empty() {
        return Ok(None);
    }
    if prompt.contains('\0') {
        return Err(Error::Invalid("prompt must not contain NUL bytes".into()));
    }
    if prompt.len() > MAX_PROMPT_BYTES {
        return Err(Error::Invalid(format!(
            "prompt is too long ({} bytes; the limit is {MAX_PROMPT_BYTES}). Start the agent and paste it instead",
            prompt.len()
        )));
    }
    Ok(Some(prompt.to_string()))
}

fn validate_title(
    title: Option<String>,
    prompt: Option<&str>,
    provider_name: &str,
) -> Result<String> {
    let title = title
        .as_deref()
        .map(single_line)
        .filter(|title| !title.is_empty());
    if let Some(title) = title {
        if title.chars().count() > MAX_TITLE_CHARS {
            return Err(Error::Invalid(format!(
                "title is too long (the limit is {MAX_TITLE_CHARS} characters)"
            )));
        }
        return Ok(title);
    }
    let from_prompt = prompt
        .and_then(|prompt| prompt.lines().next())
        .map(single_line)
        .filter(|line| !line.is_empty());
    Ok(match from_prompt {
        Some(line) if line.chars().count() > TITLE_FROM_PROMPT_CHARS => {
            let mut short: String = line.chars().take(TITLE_FROM_PROMPT_CHARS - 1).collect();
            short.push('…');
            short
        }
        Some(line) => line,
        None => provider_name.to_string(),
    })
}

/// Trims and replaces control characters, so a title is safe to show in a
/// terminal tab or a list.
fn single_line(text: &str) -> String {
    text.trim()
        .chars()
        .map(|ch| if ch.is_control() { ' ' } else { ch })
        .collect()
}

#[cfg(test)]
mod tests;
