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
//!   `data_dir/agents/spawned.json` until the worktree is removed. An agent
//!   that makes a worktree to work in belongs there from then on (`home`);
//!   one that makes worktrees for others to work in stays where it was.
//!
//! - **Chat sessions** ([`chat`]) run a provider as a structured conversation
//!   instead: a plain child process speaking JSON lines, with a transcript,
//!   permission requests and a status. Only some providers can.
//! - **Models** ([`models`]): what each provider's CLI offers, as the CLI
//!   lists it, kept for a few minutes. A session or a chat can be started
//!   with one.
//!
//! Credentials: this module never reads, stores, logs or returns a provider
//! credential. Sign-in and sign-out run the provider's own login and logout
//! commands in a terminal the user completes them in, and sign-in status is the
//! exit code of the provider's own status command with its output discarded.
//! Signing out deletes nothing itself: whatever is removed, the provider's own
//! command removes. The output of a command that lists models is read for the
//! models' ids, names and descriptions only, and is not kept.

mod antigravity;
pub mod chat;
mod claude_code;
mod menu;
pub mod models;
pub mod providers;
pub mod runner;
pub mod skills;
pub mod testing;

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex as StdMutex, OnceLock};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use futures_util::future::join_all;
use tokio::sync::{broadcast::error::RecvError, Mutex};
use tokio::task::JoinHandle;
use workspace_protocol::agents::{
    AgentKind, AuthStatus, ChatSession, LoginStarted, Provider, ProviderModels, PullStepChecks,
    Session, SessionFinished, SessionMoved, SessionReported, SessionStarted, SessionStatus,
    SpawnedWorktree, SpawningAgent, StartSession, WorktreeSpawned,
};
use workspace_protocol::Event;

use crate::{Context, Error, EventBus, Result, SpawnRequest, Spawner};

use models::validate_model;
pub use providers::{Conversations, ModelSource, PromptStyle, ProviderDef, Resume};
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
/// What a terminal prints this long after its agent was started again (when
/// the daemon starts) is the agent coming back, not the agent doing something.
const RESUME_GRACE_MS: u64 = 20 * 1000;
/// Two worktrees put down to the same agent less than this apart are a burst:
/// the agent is handing out work, not moving, so it stays where it was before
/// the first of them. Shorter than the time a window waits before it follows
/// an agent (`SPAWN_SETTLE_MS`, 1.2 s, in the UI), so a move it follows is not
/// undone afterwards.
const FAN_OUT_WINDOW_MS: u64 = 1000;

/// What this service needs of the worktrees feature: implemented by
/// [`crate::worktrees::Service`], and handed over with
/// [`Service::attach_worktrees`] once both exist.
#[async_trait]
pub trait Worktrees: Send + Sync {
    /// Every registered repository whose worktrees can be listed just now.
    async fn repositories(&self) -> Vec<ListedRepo>;
    /// Makes the worktree at `path` one of the user's workspaces. Nothing
    /// happens for a path that is no worktree of a registered repository.
    async fn show(&self, path: &str);
    /// Shows the worktree at `path`, which `agent` (`<kind>:<id>`) made, and
    /// puts it into the agent's workspace: the one holding `home`, or for an
    /// agent at home in the main worktree the one its first worktree
    /// started. Returns the workspace's id; `None` for a path that is no
    /// worktree of a registered repository.
    async fn show_joining(&self, path: &str, home: &str, agent: &str) -> Option<String>;
    /// The number of a pull request and how its checks stand (`None` when it
    /// has none), asked for in the directory `dir`: `pull`, a number or the
    /// address of its page, else the one of the branch checked out there.
    /// `None` when that cannot be read.
    async fn pull_checks(
        &self,
        dir: &Path,
        pull: Option<&str>,
    ) -> Option<(u64, Option<PullStepChecks>)>;
}

/// A repository as [`Worktrees::repositories`] lists it.
#[derive(Debug, Clone)]
pub struct ListedRepo {
    /// Its main worktree.
    pub repo: String,
    /// Every worktree, the main one included.
    pub worktrees: Vec<ListedWorktree>,
}

#[derive(Debug, Clone)]
pub struct ListedWorktree {
    pub path: String,
    pub branch: Option<String>,
    /// Whether it is one of the user's workspaces already.
    pub shown: bool,
}

#[async_trait]
impl Worktrees for crate::worktrees::Service {
    async fn repositories(&self) -> Vec<ListedRepo> {
        let listed = self.list(None).await.unwrap_or_default();
        listed
            .into_iter()
            // One that cannot be listed says nothing about what is gone.
            .filter(|repo| repo.error.is_none())
            .map(|repo| ListedRepo {
                repo: repo.repo.path,
                worktrees: repo
                    .worktrees
                    .into_iter()
                    .map(|worktree| ListedWorktree {
                        path: worktree.path,
                        branch: worktree.branch,
                        shown: worktree.shown,
                    })
                    .collect(),
            })
            .collect()
    }

    async fn show(&self, path: &str) {
        // Not a worktree of a registered repository: nothing to show.
        let _ = crate::worktrees::Service::show(self, path).await;
    }

    async fn show_joining(&self, path: &str, home: &str, agent: &str) -> Option<String> {
        crate::worktrees::Service::show_joining(self, path, home, agent)
            .await
            .ok()
    }

    async fn pull_checks(
        &self,
        dir: &Path,
        pull: Option<&str>,
    ) -> Option<(u64, Option<PullStepChecks>)> {
        match crate::worktrees::Service::pull_checks(self, dir, pull).await {
            Ok(read) => Some(read),
            Err(reason) => {
                tracing::debug!(%reason, "the checks of a monitored pull request were not read");
                None
            }
        }
    }
}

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
    /// When the agents that were running were started again, and in which
    /// terminals. Fixed once the service is built.
    resumed_at_ms: u64,
    resumed: Vec<String>,
    /// The worktrees feature, once it is attached.
    worktrees: OnceLock<Arc<dyn Worktrees>>,
    /// The worktrees each repository was last known to have, by the path of
    /// its main worktree: what tells a new one when events were missed.
    known: StdMutex<HashMap<String, HashSet<String>>>,
    /// By agent id: the last worktree put down to it. In memory only; it is
    /// what tells a burst of worktrees from a move.
    linked: StdMutex<HashMap<String, Linked>>,
}

/// The last worktree that was put down to an agent.
struct Linked {
    at_ms: u64,
    /// The agent's home before the burst this worktree is part of began:
    /// what a second worktree, coming right after, puts back. `None` once
    /// that worktree has been removed.
    before: Option<String>,
}

pub struct Service {
    ctx: Context,
    spawner: Arc<dyn Spawner>,
    runner: Arc<dyn CommandRunner>,
    shared: Arc<Shared>,
    listener: JoinHandle<()>,
    /// The model lists had from the providers' CLIs so far.
    model_lists: models::Cache,
    /// Which models the model menu shows.
    model_menu: menu::Menu,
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
        let tidied = tidy_sessions(&mut sessions);
        let resumed_at_ms = now_ms();
        let resumed = resume_sessions(
            &mut sessions,
            &agents_dir,
            spawner.as_ref(),
            runner.as_ref(),
        ) | tidied;
        let resumed_terminals = sessions
            .iter()
            .filter(|session| session.status == SessionStatus::Running)
            .map(|session| session.terminal_id.clone())
            .collect();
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
            resumed_at_ms,
            resumed: resumed_terminals,
            worktrees: OnceLock::new(),
            known: StdMutex::new(HashMap::new()),
            linked: StdMutex::new(HashMap::new()),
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
                                "agents fell behind the event bus; a session may stay marked running. Looking at the worktrees again"
                            );
                            shared.catch_up().await;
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
            model_lists: models::Cache::default(),
            model_menu: menu::Menu::load(&agents_dir),
        }
    }

    /// Hands over the worktrees feature. Call it once, when both services
    /// exist. The worktree every running session and every chat is in (and
    /// its home) is then one of the user's workspaces, so that no agent sits
    /// in a workspace that is not shown; and when events were missed, the
    /// worktrees are looked at again instead.
    ///
    /// Must be called from inside a Tokio runtime.
    pub fn attach_worktrees(&self, worktrees: Arc<dyn Worktrees>) {
        if self.shared.worktrees.set(worktrees.clone()).is_ok() {
            self.chat.count_checks(worktrees);
            let shared = self.shared.clone();
            tokio::spawn(async move { shared.show_homes().await });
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
            images: self.chat.takes_images(&definition.id, definition.builtin),
            modes: self.chat.has_modes(&definition.id, definition.builtin),
            chat_modes: self.chat.modes(&definition.id, definition.builtin),
            never_asks: self.chat.never_asks(&definition.id, definition.builtin),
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

    /// The models of every provider that is installed and not signed out, in
    /// registry order. A list had less than five minutes ago, in the same
    /// sign-in state, is used again unless `refresh`. A provider whose CLI
    /// gives no list, or fails to, is there with no models.
    pub async fn models(&self, refresh: bool) -> Vec<ProviderModels> {
        join_all(
            self.definitions()
                .into_iter()
                .map(|definition| self.provider_models(definition, refresh)),
        )
        .await
        .into_iter()
        .flatten()
        .collect()
    }

    async fn provider_models(
        &self,
        definition: ProviderDef,
        refresh: bool,
    ) -> Option<ProviderModels> {
        let program = self.runner.locate(&definition.program)?;
        let auth = self.auth_status(&program, &definition).await;
        if auth == AuthStatus::SignedOut {
            return None;
        }
        // A model that cannot be passed on is not offered.
        let source = match definition.model_pick {
            Some(_) => definition.models.clone(),
            None => ModelSource::None,
        };
        let kept = match refresh {
            true => None,
            false => self
                .model_lists
                .get(&definition.id, auth, &source, Instant::now()),
        };
        let listing = match kept {
            Some(listing) => listing,
            None => {
                // In the data directory: no worktree's settings apply there.
                let cwd = &self.ctx.data_dir;
                let listed = tokio::time::timeout(
                    models::LIST_LIMIT,
                    models::list(
                        self.runner.as_ref(),
                        &program,
                        &source,
                        &definition.also_offer,
                        cwd,
                    ),
                )
                .await
                .ok()
                .flatten();
                let keep_for = match listed {
                    Some(_) => models::CACHE_FOR,
                    None => {
                        // What it printed, if anything, is not for the log.
                        tracing::warn!(provider = %definition.id, "could not list the provider's models");
                        models::RETRY_AFTER
                    }
                };
                let listing = listed.unwrap_or_default();
                self.model_lists.put(
                    &definition.id,
                    auth,
                    &source,
                    listing.clone(),
                    keep_for,
                    Instant::now(),
                );
                listing
            }
        };
        let mut models = listing.models;
        self.model_menu
            .mark(&definition.id, &mut models, &listing.added);
        Some(ProviderModels {
            chat: self.chat.supports(&definition.id, definition.builtin),
            provider: definition.id,
            name: definition.name,
            default_label: listing.default_label,
            models,
            default_effort_levels: listing.default_effort_levels,
        })
    }

    /// Has the model menu show one model of a provider, or leave it out, from
    /// now on. The model is not checked against the provider's list: a list
    /// can be stale.
    pub fn show_model(&self, provider_id: &str, model: &str, shown: bool) -> Result<()> {
        let provider = self.definition(provider_id.trim())?;
        self.model_menu.choose(&provider.id, model.trim(), shown)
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
                reports: false,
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
        let model = validate_model(request.model)?;
        takes_model(&provider, model.as_deref())?;
        let effort = models::validate_effort(request.effort)?;
        if effort.is_some() && provider.effort_args.is_none() {
            return Err(Error::Invalid(format!(
                "{} cannot be started with an effort of your choice; leave the effort out",
                provider.name
            )));
        }
        self.has_effort(&provider.id, model.as_deref(), effort.as_deref())
            .await?;
        let provider = provider.with_effort(effort.as_deref());
        let program = self.installed_program(&provider)?;
        let own_server = {
            let (runner, provider, program) =
                (self.runner.clone(), provider.clone(), program.clone());
            tokio::task::spawn_blocking(move || has_own_server(&*runner, &provider, &program))
                .await
                .unwrap_or(false)
        };

        let mut sessions = self.shared.sessions.lock().await;
        let terminal_id = self
            .spawner
            .spawn(SpawnRequest {
                cwd: PathBuf::from(&worktree),
                program,
                args: provider.session_args(prompt.as_deref(), model.as_deref(), own_server),
                env: session_env(self.runner.as_ref(), &provider, model.as_deref()),
                title: Some(title.clone()),
                reports: true,
            })
            .await?;
        let session = Session {
            id: uuid::Uuid::new_v4().to_string(),
            provider: provider.id,
            terminal_id,
            title,
            status: SessionStatus::Running,
            exit_code: None,
            started_at_ms: now_ms(),
            spawned: Vec::new(),
            model,
            effort,
            home: worktree.clone(),
            worktree,
            report: None,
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
        // An agent is there now: it is one of the user's workspaces.
        self.shared.show(&session.home).await;
        Ok(session)
    }

    /// Stops saving sessions for good. Call it before the daemon goes away:
    /// its terminals are killed then, and that must not be remembered as the
    /// agents having ended, or none would be started again next time.
    /// Everything up to here is already on disk.
    pub fn shutdown(&self) {
        self.shared.frozen.store(true, Ordering::Release);
    }

    /// Makes every worktree put down to an agent so far look `ms` older, so
    /// a test need not wait out [`FAN_OUT_WINDOW_MS`].
    #[cfg(test)]
    pub(crate) fn age_links(&self, ms: u64) {
        for last in self.shared.linked.lock().unwrap().values_mut() {
            last.at_ms = last.at_ms.saturating_sub(ms);
        }
    }

    /// Every tracked session, oldest first.
    pub async fn sessions(&self) -> Vec<Session> {
        let mut sessions = self.shared.sessions.lock().await.clone();
        // Asked for each time and never saved: an agent started again has
        // said nothing yet.
        for session in &mut sessions {
            if session.status == SessionStatus::Running {
                session.report = self.spawner.report(&session.terminal_id);
            }
        }
        sessions
    }

    /// Every worktree an agent created that is still there, oldest first.
    /// Unlike a session's `spawned`, this outlasts the session.
    pub fn spawned(&self) -> Vec<SpawnedWorktree> {
        self.shared.spawned.lock().unwrap().clone()
    }

    /// Starts a chat ([`chat::Service::start`]); the worktree it is in is
    /// one of the user's workspaces from then on.
    pub async fn start_chat(
        &self,
        request: workspace_protocol::agents::StartChat,
    ) -> Result<ChatSession> {
        let effort = models::validate_effort(request.effort.clone())?;
        self.has_effort(
            &request.provider,
            request.model.as_deref(),
            effort.as_deref(),
        )
        .await?;
        let session = self.chat.start(request).await?;
        self.shared.show(&session.home).await;
        Ok(session)
    }

    /// Changes a chat's model ([`chat::Service::set_model`]). When the new one does not have
    /// the chat's effort level, that goes back to the default.
    pub async fn set_chat_model(&self, id: &str, model: Option<String>) -> Result<ChatSession> {
        let session = self.chat.transcript(id)?.session;
        // Only a chat with an effort of its own needs to know them.
        let levels = match session.effort {
            Some(_) => {
                self.effort_levels(&session.provider, model.as_deref())
                    .await
            }
            None => None,
        };
        self.chat.set_model_with(id, model, levels.as_deref())
    }

    /// Changes a chat's effort level ([`chat::Service::set_effort`]).
    pub async fn set_chat_effort(&self, id: &str, effort: Option<String>) -> Result<ChatSession> {
        let session = self.chat.transcript(id)?.session;
        let levels = match effort {
            Some(_) => {
                self.effort_levels(&session.provider, session.requested_model.as_deref())
                    .await
            }
            None => None,
        };
        self.chat.set_effort(id, effort, levels.as_deref())
    }

    /// Refuses an effort level the model does not have, when its CLI lists
    /// the levels.
    async fn has_effort(
        &self,
        provider: &str,
        model: Option<&str>,
        effort: Option<&str>,
    ) -> Result<()> {
        let Some(effort) = effort else {
            return Ok(());
        };
        match self.effort_levels(provider, model).await {
            Some(levels) => models::check_effort(effort, &levels),
            None => Ok(()),
        }
    }

    /// The effort levels of a provider's model (`None`: its default one), as
    /// its CLI lists them. `None` when the list does not have the model.
    async fn effort_levels(&self, provider: &str, model: Option<&str>) -> Option<Vec<String>> {
        let definition = find_definition(&self.agents_dir(), provider.trim()).ok()?;
        let listed = self.provider_models(definition, false).await?;
        match model.map(str::trim).filter(|model| !model.is_empty()) {
            Some(id) => listed
                .models
                .into_iter()
                .find(|model| model.id == id)
                .map(|model| model.effort_levels),
            // An empty list says nothing: the CLI may just not have told.
            None => Some(listed.default_effort_levels).filter(|levels| !levels.is_empty()),
        }
    }

    /// Hands chat `id` the worktree at `path`, which someone else created
    /// for its work (the app, when the user names a workspace that had no
    /// worktree yet). The chat lists it in `spawned` from now on, it becomes
    /// the chat's `home` (the agent is told to work there), and it is
    /// remembered as that agent's like a worktree the agent made itself.
    /// Refused when another agent already has the worktree.
    pub async fn adopt_worktree(&self, id: &str, path: &str) -> Result<ChatSession> {
        // An unknown chat is said first, whatever the path.
        self.chat.transcript(id)?;
        let path = validate_worktree(path).await?;
        let real = PathBuf::from(&path);
        // Held so that this and a worktree being linked to its maker do not
        // cross.
        let sessions = self.shared.sessions.lock().await;
        let held_by_a_session = sessions
            .iter()
            .any(|session| session.spawned.iter().any(|made| same_place(made, &real)));
        if held_by_a_session || self.shared.chats.another_has_spawned(id, &real) {
            return Err(Error::Invalid(format!(
                "another agent already has the worktree \"{path}\""
            )));
        }
        let (session, added) = self.chat.adopt(id, &path)?;
        if added {
            // Where it was told to be: no burst takes that back.
            self.shared.linked.lock().unwrap().remove(id);
        }
        if added && !self.shared.has_spawned(&path) {
            self.shared.remember_spawned(SpawnedWorktree {
                path: path.clone(),
                provider: session.provider.clone(),
                kind: AgentKind::Chat,
                at_ms: now_ms(),
            });
        }
        drop(sessions);
        // A chat is there now: it is one of the user's workspaces.
        self.shared.show(&path).await;
        Ok(session)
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
            ("terminal", "status") => self.on_terminal_status(event).await,
            ("worktrees", "created") => self.on_worktree_created(event).await,
            ("worktrees", "removed") => self.on_worktree_removed(event).await,
            ("worktrees", "listed") => self.on_worktrees_listed(event).await,
            // Answered in order, so a test can wait until everything it
            // published before this has been handled, however slow the machine.
            #[cfg(test)]
            ("test", "barrier") => self.events.publish("test", "passed", event.payload.clone()),
            _ => {}
        }
    }

    /// A provider's name, or its id when it is not defined any more.
    fn provider_name(&self, id: &str) -> String {
        let agents_dir = self.sessions_file.parent();
        agents_dir
            .and_then(|dir| find_definition(dir, id).ok())
            .map_or_else(|| id.to_string(), |provider| provider.name)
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
        let crashed = event.payload.get("crashed").and_then(|it| it.as_bool());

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
                provider_name: self.provider_name(&session.provider),
                worktree: session.worktree.clone(),
                exit_code,
                crashed: crashed.unwrap_or(false),
            };
            self.save(&sessions);
            finished
        };
        self.events.publish("agents", "finished", finished);
    }

    /// Passes on that an agent says it is doing something else now.
    async fn on_terminal_status(&self, event: &Event) {
        let Some(terminal_id) = event.payload.get("id").and_then(|id| id.as_str()) else {
            return;
        };
        let changed = {
            let sessions = self.sessions.lock().await;
            sessions
                .iter()
                .find(|session| {
                    session.terminal_id == terminal_id && session.status == SessionStatus::Running
                })
                .map(|session| SessionReported {
                    id: session.id.clone(),
                    provider: session.provider.clone(),
                    worktree: session.worktree.clone(),
                })
        };
        if let Some(changed) = changed {
            self.events.publish("agents", "status", changed);
        }
    }

    /// A worktree appeared that the app did not make. If it is clear which
    /// agent made it, that agent's session lists it from now on, and the
    /// agent belongs there unless it is handing out work
    /// ([`Shared::settle`]).
    async fn on_worktree_created(&self, event: &Event) {
        let Ok(created) = serde_json::from_value::<WorktreeCreated>(event.payload.clone()) else {
            return;
        };
        {
            let mut known = self.known.lock().unwrap();
            let worktrees = known.entry(created.repo.clone()).or_default();
            worktrees.extend(created.worktrees.iter().cloned());
            worktrees.insert(created.path.clone());
        }
        if created.origin != "external" {
            return;
        }
        self.link(created).await;
    }

    /// Works out which agent made the worktree and links it to that agent.
    async fn link(&self, created: WorktreeCreated) {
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
            tracing::info!(
                worktree = %created.path,
                branch = created.branch.as_deref().unwrap_or("-"),
                "new worktree credited to nobody: already known as an agent's"
            );
            return;
        }

        // Agents that are running in another worktree of the same repository.
        let now = now_ms();
        let mut candidates = Vec::new();
        // Running agents of other repositories, for the log.
        let mut elsewhere = 0;
        for session in sessions.iter() {
            if session.status != SessionStatus::Running {
                continue;
            }
            if !siblings.contains(&canonical(&session.worktree).await) {
                elsewhere += 1;
            } else {
                // An agent started again with the daemon prints as it comes
                // back; that is not it doing anything.
                let settled_ms = match self.resumed.contains(&session.terminal_id) {
                    true => self.resumed_at_ms + RESUME_GRACE_MS,
                    false => 0,
                };
                let active = self
                    .spawner
                    .last_activity_ms(&session.terminal_id)
                    .is_some_and(|at| {
                        at > settled_ms && now.saturating_sub(at) <= TERMINAL_ACTIVE_WINDOW_MS
                    });
                candidates.push(Candidate {
                    agent: SpawningAgent {
                        kind: AgentKind::Terminal,
                        id: session.id.clone(),
                        provider: session.provider.clone(),
                        worktree: session.worktree.clone(),
                    },
                    home: session.home.clone(),
                    evidence: active.then_some(Evidence::Active),
                    working: false,
                });
            }
        }
        for chat in self.chats.running(&created.path, created.branch.as_deref()) {
            if !siblings.contains(&canonical(&chat.worktree).await) {
                elsewhere += 1;
            } else {
                candidates.push(Candidate {
                    agent: SpawningAgent {
                        kind: AgentKind::Chat,
                        id: chat.id,
                        provider: chat.provider,
                        worktree: chat.worktree,
                    },
                    home: chat.home,
                    evidence: chat.evidence.map(|evidence| match evidence {
                        chat::WorktreeEvidence::Named => Evidence::Named,
                        chat::WorktreeEvidence::NamedEarlier => Evidence::NamedEarlier,
                        chat::WorktreeEvidence::Made => Evidence::Made,
                    }),
                    working: chat.working,
                });
            }
        }
        let considered = describe(&candidates);
        let agent = match pick(candidates) {
            Ok(agent) => agent,
            Err(why) => {
                tracing::info!(
                    worktree = %created.path,
                    branch = created.branch.as_deref().unwrap_or("-"),
                    candidates = %considered,
                    elsewhere,
                    "new worktree credited to nobody: {why}"
                );
                return;
            }
        };

        // Where an agent goes when the place a burst would put it back in
        // is gone.
        let fallback = match Path::new(&agent.worktree).is_dir() {
            true => agent.worktree.clone(),
            false => created.repo.clone(),
        };
        // The home before and after. Both are settled before the event
        // below: a client that hears it finds the session already changed.
        let mut terminal_moved = None;
        // Why it went where it did, as `settle` says.
        let mut why = "the agent is gone meanwhile";
        let (from, home) = match agent.kind {
            AgentKind::Terminal => {
                let mut places = None;
                if let Some(session) = sessions.iter_mut().find(|session| session.id == agent.id) {
                    let from = session.home.clone();
                    let standing = chat::Gaining {
                        home: &from,
                        awaited: false,
                        for_subagent: false,
                    };
                    let (home, reason) =
                        self.settle(&agent.id, &created.path, standing, &fallback, now);
                    why = reason;
                    session.spawned.push(created.path.clone());
                    if home != from {
                        session.home = home.clone();
                        terminal_moved = Some(SessionMoved {
                            id: session.id.clone(),
                            provider: session.provider.clone(),
                            home: home.clone(),
                        });
                    }
                    places = Some((from, home));
                }
                self.save(&sessions);
                places
            }
            // Publishes `agent_chat`/`session`, so chat lists refresh and a
            // changed home is known before the event below.
            AgentKind::Chat => self.chats.add_spawned(
                &agent.id,
                &created.path,
                created.branch.as_deref(),
                |chat| {
                    let (home, reason) =
                        self.settle(&agent.id, &created.path, chat, &fallback, now);
                    why = reason;
                    home
                },
            ),
        }
        // The agent is gone meanwhile: nobody moved.
        .unwrap_or_else(|| (agent.worktree.clone(), agent.worktree.clone()));
        let moved = home == created.path && from != created.path;
        tracing::info!(
            worktree = %created.path,
            branch = created.branch.as_deref().unwrap_or("-"),
            candidates = %considered,
            elsewhere,
            kind = ?agent.kind,
            agent = %agent.id,
            provider = %agent.provider,
            moved,
            from = %from,
            home = %home,
            why,
            "new worktree credited to {:?} {}",
            agent.kind,
            agent.id
        );
        self.remember_spawned(SpawnedWorktree {
            path: created.path.clone(),
            provider: agent.provider.clone(),
            kind: agent.kind,
            at_ms: now,
        });
        drop(sessions);
        // An agent of the app made it: it is one of the user's worktrees, in
        // the workspace of the agent's home as it was before this one
        // (`from`: the agent may just have moved its home to it).
        // Said here too, so that it does not hang on the event below.
        let kind = match agent.kind {
            AgentKind::Terminal => "terminal",
            AgentKind::Chat => "chat",
        };
        let workspace = match self.worktrees.get() {
            Some(worktrees) => worktrees
                .show_joining(&created.path, &from, &format!("{kind}:{}", agent.id))
                .await
                .unwrap_or_default(),
            None => String::new(),
        };
        if let Some(session) = terminal_moved {
            self.events.publish("agents", "moved", session);
        }
        self.events.publish(
            "agents",
            "worktree_spawned",
            WorktreeSpawned {
                repo: created.repo,
                path: created.path,
                branch: created.branch,
                agent,
                moved,
                from,
                workspace,
            },
        );
    }

    /// The worktree at `path` was just put down to agent `id`, whose home is
    /// `from`. Returns its home from now on.
    ///
    /// An agent lives in one worktree, so one that makes a worktree to work
    /// in belongs there. It stays where it was when the worktree is for
    /// something else to work in: `for_subagent`, or one of a burst (the
    /// last worktree put down to it is less than [`FAN_OUT_WINDOW_MS`] old).
    /// A burst also takes back the move its first worktree made; if the home
    /// from before the burst has been removed meanwhile, the agent goes to
    /// `fallback`. The first worktree of a chat that was waiting for one
    /// (`awaited`) is its home whatever it is for, and a burst that follows
    /// leaves the chat there. Also says why, for the log.
    fn settle(
        &self,
        id: &str,
        path: &str,
        agent: chat::Gaining,
        fallback: &str,
        now: u64,
    ) -> (String, &'static str) {
        let chat::Gaining {
            home: from,
            awaited,
            for_subagent,
        } = agent;
        let mut linked = self.linked.lock().unwrap();
        let burst = linked
            .get(id)
            .filter(|last| now.saturating_sub(last.at_ms) < FAN_OUT_WINDOW_MS)
            .map(|last| last.before.clone());
        let (before, home, why) = match burst {
            // What a burst right after puts back is this worktree itself.
            _ if awaited => (
                Some(path.to_string()),
                path.to_string(),
                "the chat was waiting for its first worktree",
            ),
            Some(Some(before)) => (
                Some(before.clone()),
                before,
                "one of a burst: back in its home from before the burst",
            ),
            Some(None) => (
                None,
                fallback.to_string(),
                "one of a burst, and its home from before the burst is gone",
            ),
            None if for_subagent => (
                Some(from.to_string()),
                from.to_string(),
                "made for a sub-agent",
            ),
            None => (
                Some(from.to_string()),
                path.to_string(),
                "it made the worktree to work in",
            ),
        };
        linked.insert(id.to_string(), Linked { at_ms: now, before });
        (home, why)
    }

    /// No burst puts an agent back into a worktree for which `gone` holds.
    fn forget_before(&self, gone: impl Fn(&str) -> bool) {
        for last in self.linked.lock().unwrap().values_mut() {
            if last.before.as_deref().is_some_and(&gone) {
                last.before = None;
            }
        }
    }

    /// A worktree is gone, so no session lists it any more. If one is made at
    /// the same path later, it can be linked to whoever makes it then.
    async fn on_worktree_removed(&self, event: &Event) {
        let Some(path) = event.payload.get("path").and_then(|path| path.as_str()) else {
            return;
        };
        // The repository's main worktree: where an agent whose own worktree
        // this was belongs from now on.
        let repo = event.payload.get("repo").and_then(|repo| repo.as_str());
        if let Some(worktrees) = repo.and_then(|repo| self.known.lock().unwrap().get(repo).cloned())
        {
            let mut worktrees = worktrees;
            worktrees.remove(path);
            let repo = repo.unwrap_or_default().to_string();
            self.known.lock().unwrap().insert(repo, worktrees);
        }
        // However it is spelled in a `spawned`: as git says it, or as the
        // file system does (a worktree handed to a chat).
        let real = canonical(path).await;
        let mut sessions = self.sessions.lock().await;
        let mut changed = false;
        let mut moved = Vec::new();
        for session in sessions.iter_mut() {
            let before = session.spawned.len();
            session
                .spawned
                .retain(|spawned| !same_place(spawned, &real));
            changed |= session.spawned.len() != before;
            if same_place(&session.home, &real) {
                // Back where it started, if it had moved and that is still
                // there; else in the main worktree.
                let started_in = (!same_place(&session.worktree, &real)
                    && Path::new(&session.worktree).is_dir())
                .then(|| session.worktree.clone());
                let home = started_in.or_else(|| repo.map(str::to_string));
                if let Some(home) = home.filter(|home| *home != session.home) {
                    tracing::info!(
                        kind = "Terminal",
                        agent = %session.id,
                        removed = %path,
                        home = %home,
                        "agent's home was removed; it is at home in {home} again"
                    );
                    session.home = home;
                    changed = true;
                    moved.push(SessionMoved {
                        id: session.id.clone(),
                        provider: session.provider.clone(),
                        home: session.home.clone(),
                    });
                }
            }
        }
        if changed {
            self.save(&sessions);
        }
        drop(sessions);
        for session in moved {
            self.events.publish("agents", "moved", session);
        }
        self.chats.remove_spawned(&real, repo);
        self.forget_spawned(&real);
        self.forget_before(|before| same_place(before, &real));
    }

    /// The worktrees feature looked at a repository for the first time (the
    /// daemon started, or the repository was registered) and says what git
    /// lists.
    async fn on_worktrees_listed(&self, event: &Event) {
        let Ok(listed) = serde_json::from_value::<WorktreesListed>(event.payload.clone()) else {
            return;
        };
        self.reconcile(&listed.repo, &listed.worktrees).await;
        self.show_homes().await;
    }

    /// `worktrees` is everything git lists for the repository whose main
    /// worktree is `repo`. What went away while nobody watched, for which
    /// no `removed` came, leaves the `spawned` of the agents of that
    /// repository and the record, and an agent whose home is gone belongs
    /// where it started, or to the main worktree when that is gone too.
    ///
    /// An agent is one of that repository's when the worktree it started in,
    /// its home or a worktree it created is listed. One that cannot be tied
    /// to it that way (its own worktree is gone and it made none) is left as
    /// it is.
    async fn reconcile(&self, repo: &str, worktrees: &[String]) {
        let mut real = Vec::new();
        for worktree in worktrees {
            real.push(canonical(worktree).await);
        }
        let is_listed = |path: &str| real.iter().any(|worktree| same_place(path, worktree));

        let mut sessions = self.sessions.lock().await;
        let mut changed = false;
        let mut dropped = Vec::new();
        let mut moved = Vec::new();
        for session in sessions.iter_mut() {
            let of_this_repository = is_listed(&session.worktree)
                || is_listed(&session.home)
                || session.spawned.iter().any(|made| is_listed(made));
            if !of_this_repository {
                continue;
            }
            let (kept, gone): (Vec<String>, Vec<String>) = std::mem::take(&mut session.spawned)
                .into_iter()
                .partition(|made| is_listed(made));
            session.spawned = kept;
            changed |= !gone.is_empty();
            dropped.extend(gone);
            if !is_listed(&session.home) {
                let gone = std::mem::take(&mut session.home);
                session.home = match is_listed(&session.worktree) {
                    true => session.worktree.clone(),
                    false => repo.to_string(),
                };
                tracing::info!(
                    kind = "Terminal",
                    agent = %session.id,
                    gone = %gone,
                    home = %session.home,
                    "agent's home is no longer a worktree of {repo}; it is at home in {} again",
                    session.home
                );
                changed = true;
                moved.push(SessionMoved {
                    id: session.id.clone(),
                    provider: session.provider.clone(),
                    home: session.home.clone(),
                });
            }
        }
        if changed {
            self.save(&sessions);
        }
        drop(sessions);
        for session in moved {
            self.events.publish("agents", "moved", session);
        }
        dropped.extend(self.chats.keep_listed(&real, repo));
        self.forget_before(|before| dropped.iter().any(|path| path == before));
        for path in dropped {
            self.forget_spawned(&tidy(&path));
        }
        let listed = worktrees.iter().cloned().collect();
        self.known.lock().unwrap().insert(repo.to_string(), listed);
    }

    /// Events were missed. With the worktrees feature at hand its lists
    /// stand in for them: what is gone is dropped as in [`Self::reconcile`],
    /// and a worktree that is new since the last news of its repository,
    /// and that the app did not make, is linked to its maker as if its
    /// `created` had arrived. Without it, the worktrees that are no longer
    /// on disk are dropped.
    async fn catch_up(&self) {
        let Some(worktrees) = self.worktrees.get() else {
            self.drop_missing_worktrees().await;
            return;
        };
        for repo in worktrees.repositories().await {
            let paths: Vec<String> = repo.worktrees.iter().map(|w| w.path.clone()).collect();
            let before = self.known.lock().unwrap().get(&repo.repo).cloned();
            self.reconcile(&repo.repo, &paths).await;
            // Never heard of this repository: nothing tells old from new.
            let Some(before) = before else {
                continue;
            };
            for worktree in &repo.worktrees {
                // One the app made is shown from the start.
                if before.contains(&worktree.path) || worktree.shown || worktree.path == repo.repo {
                    continue;
                }
                self.link(WorktreeCreated {
                    repo: repo.repo.clone(),
                    path: worktree.path.clone(),
                    branch: worktree.branch.clone(),
                    origin: "external".into(),
                    worktrees: paths.clone(),
                })
                .await;
            }
        }
        self.show_homes().await;
    }

    /// The worktrees that are no longer on disk leave every `spawned` and
    /// the record, as when the daemon starts.
    async fn drop_missing_worktrees(&self) {
        let there = |path: &String| Path::new(path).is_dir();
        let mut sessions = self.sessions.lock().await;
        let mut changed = false;
        for session in sessions.iter_mut() {
            let before = session.spawned.len();
            session.spawned.retain(there);
            changed |= session.spawned.len() != before;
        }
        if changed {
            self.save(&sessions);
        }
        drop(sessions);
        self.chats.drop_missing();
        let mut spawned = self.spawned.lock().unwrap();
        let before = spawned.len();
        spawned.retain(|worktree| there(&worktree.path));
        if spawned.len() != before {
            self.save_spawned(&spawned);
        }
    }

    /// Makes the worktree at `path` one of the user's workspaces, if the
    /// worktrees feature is at hand.
    async fn show(&self, path: &str) {
        if let Some(worktrees) = self.worktrees.get() {
            worktrees.show(path).await;
        }
    }

    /// Where a running session or a chat is, is one of the user's
    /// workspaces: a chat is the user's conversation, and it must be
    /// reachable.
    async fn show_homes(&self) {
        if self.worktrees.get().is_none() {
            return;
        }
        let mut paths = Vec::new();
        for session in self.sessions.lock().await.iter() {
            if session.status == SessionStatus::Running {
                paths.push(session.worktree.clone());
                paths.push(session.home.clone());
            }
        }
        paths.extend(self.chats.homes());
        paths.sort();
        paths.dedup();
        for path in paths {
            self.show(&path).await;
        }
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

    fn forget_spawned(&self, real: &Path) {
        let mut spawned = self.spawned.lock().unwrap();
        let before = spawned.len();
        spawned.retain(|worktree| !same_place(&worktree.path, real));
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

/// What this service reads of a `worktrees`/`listed` payload.
#[derive(serde::Deserialize)]
struct WorktreesListed {
    /// The repository's main worktree.
    repo: String,
    /// Every worktree of the repository.
    #[serde(default)]
    worktrees: Vec<String>,
}

/// An agent that could have made a new worktree.
struct Candidate {
    agent: SpawningAgent,
    /// Where it belongs now (for the log).
    home: String,
    /// What says it did, if anything does.
    evidence: Option<Evidence>,
    /// A chat in the middle of a turn: it could be making a worktree in a
    /// way that leaves no evidence, so a terminal is not alone beside it.
    working: bool,
}

/// What says an agent made a new worktree, strongest first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Evidence {
    /// A chat: a recent call of its that creates worktrees names this one,
    /// and no worktree has been put down to that call yet.
    Named,
    /// A chat: the same, but the call already has a worktree to its name
    /// (the worktree was removed and made again, or one command made two).
    NamedEarlier,
    /// A chat: it started something that creates worktrees a moment ago,
    /// and no worktree has been put down to that call yet.
    Made,
    /// An agent in a terminal: the terminal was active a moment ago. This
    /// counts only when no other agent in the repository is busy.
    Active,
}

/// The agent that made the worktree: the only chat that named it, else the
/// only chat that was creating worktrees, else the only agent in a terminal
/// that was active, if no chat is in the middle of a turn. Running there is
/// not enough, and with any doubt left it is nobody: a person may have made
/// it by hand. The error says why it is nobody, for the log.
fn pick(candidates: Vec<Candidate>) -> std::result::Result<SpawningAgent, String> {
    if candidates.is_empty() {
        return Err("no agent is running in another worktree of this repository".into());
    }
    // Agents that sit idle are no rivals of the one active terminal.
    let alone = !candidates.iter().any(|candidate| candidate.working);
    for evidence in [
        Evidence::Named,
        Evidence::NamedEarlier,
        Evidence::Made,
        Evidence::Active,
    ] {
        let mut with: Vec<&Candidate> = candidates
            .iter()
            .filter(|candidate| candidate.evidence == Some(evidence))
            .collect();
        match with.len() {
            0 => continue,
            1 if evidence != Evidence::Active || alone => {
                return Ok(with.pop().unwrap().agent.clone());
            }
            1 => {
                return Err(
                    "the only active terminal has a chat in the middle of a turn beside it".into(),
                )
            }
            several => {
                return Err(format!(
                    "{several} agents have the same evidence ({evidence:?})"
                ))
            }
        }
    }
    Err("no agent has evidence of making it".into())
}

/// The candidates as one log field: `kind:id(provider, worktree -> home,
/// evidence, working)`, `;`-separated. Ids and paths only.
fn describe(candidates: &[Candidate]) -> String {
    if candidates.is_empty() {
        return "none".into();
    }
    candidates
        .iter()
        .map(|candidate| {
            let agent = &candidate.agent;
            let evidence = match candidate.evidence {
                Some(evidence) => format!("{evidence:?}"),
                None => "no evidence".into(),
            };
            format!(
                "{:?}:{}({}, {} -> {}, {evidence}{})",
                agent.kind,
                agent.id,
                agent.provider,
                agent.worktree,
                candidate.home,
                if candidate.working { ", working" } else { "" },
            )
        })
        .collect::<Vec<_>>()
        .join("; ")
}

/// A path in the form two spellings of the same directory share, so `/tmp/w`
/// and `/private/tmp/w/` compare equal. A path that is not there is only
/// tidied.
async fn canonical(path: &str) -> PathBuf {
    match tokio::fs::canonicalize(path).await {
        Ok(real) => real,
        Err(_) => tidy(path),
    }
}

/// A path without the slashes at its end.
fn tidy(path: &str) -> PathBuf {
    let tidy = path.trim_end_matches('/');
    PathBuf::from(if tidy.is_empty() { "/" } else { tidy })
}

/// True if `path`, as some list has it, is the directory `real` (a path from
/// [`canonical`]). Also when the directory is gone and only the spelling is
/// left to go by.
pub(crate) fn same_place(path: &str, real: &Path) -> bool {
    Path::new(path) == real
        || tidy(path) == real
        || std::fs::canonicalize(path).is_ok_and(|there| there == real)
}

/// `path` as the file system names it, if it is a directory there: the form
/// git lists worktrees in. Otherwise as it is.
pub(crate) fn real_if_there(path: &str) -> String {
    match std::fs::canonicalize(path) {
        Ok(real) if real.is_dir() => real.to_string_lossy().into_owned(),
        _ => path.to_string(),
    }
}

/// Brings saved sessions up to date with the disk: paths in the form git
/// lists them, a `home` for sessions saved before there was one, a home that
/// is still there, and no created worktree that is gone (one removed while
/// the daemon was not running is never announced as removed). Returns
/// whether anything changed.
fn tidy_sessions(sessions: &mut [Session]) -> bool {
    let mut changed = false;
    for session in sessions {
        let before = session.clone();
        session.worktree = real_if_there(&session.worktree);
        session.home = match session.home.as_str() {
            "" => session.worktree.clone(),
            home => real_if_there(home),
        };
        session.spawned.retain(|made| Path::new(made).is_dir());
        // A worktree it had moved to was removed while the daemon was not
        // running: it is back where it started.
        if !Path::new(&session.home).is_dir() && Path::new(&session.worktree).is_dir() {
            session.home = session.worktree.clone();
        }
        changed |= *session != before;
    }
    changed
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
    // The daemon serves nothing yet, so each tool is asked once.
    let mut own_servers = HashMap::new();
    for session in sessions
        .iter_mut()
        .filter(|session| session.status == SessionStatus::Running)
    {
        if let Err(error) = resume_session(session, agents_dir, spawner, runner, &mut own_servers) {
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
    own_servers: &mut HashMap<String, bool>,
) -> Result<()> {
    let provider =
        find_definition(agents_dir, &session.provider)?.with_effort(session.effort.as_deref());
    let program = locate_installed(runner, &provider)?;
    // Where it began, also when its home is another worktree now: a
    // provider's resume arguments (`--continue`, `resume --last`) find the
    // conversation from that directory only. It stays listed in its home.
    let worktree = PathBuf::from(&session.worktree);
    if !worktree.is_absolute() || !worktree.is_dir() {
        return Err(Error::Invalid(format!(
            "worktree \"{}\" is not a directory on this machine",
            session.worktree
        )));
    }
    let own_server = *own_servers
        .entry(session.provider.clone())
        .or_insert_with(|| has_own_server(runner, &provider, &program));
    let resume = how_to_resume(&provider, runner, &worktree);
    spawner.respawn(
        &session.terminal_id,
        SpawnRequest {
            cwd: worktree,
            program,
            // Never the original prompt: that would do the work again. The
            // model it was started with, though: a restart is no reason for
            // another one.
            args: provider.resume_session_args(session.model.as_deref(), own_server, &resume),
            env: session_env(runner, &provider, session.model.as_deref()),
            title: Some(session.title.clone()),
            reports: true,
        },
    )
}

/// Which conversation `folder` has, as far as the provider lets us tell.
fn how_to_resume(provider: &ProviderDef, runner: &dyn CommandRunner, folder: &Path) -> Resume {
    let home = runner.home();
    match provider.conversations {
        Conversations::Unknown => Resume::Latest,
        Conversations::ClaudeCode => {
            let config = runner
                .claude_config()
                .or_else(|| Some(home?.join(".claude")));
            match config.is_some_and(|config| claude_code::never_used_in(&config, folder)) {
                true => Resume::Afresh,
                false => Resume::Latest,
            }
        }
        Conversations::Antigravity => home
            .and_then(|home| antigravity::last_conversation(&home, folder))
            .map_or(Resume::Afresh, Resume::Conversation),
    }
}

/// Whether the installed version of a provider can be told to do its work
/// itself ([`ProviderDef::own_server_flag`]). Runs the tool, so it blocks.
fn has_own_server(runner: &dyn CommandRunner, provider: &ProviderDef, program: &str) -> bool {
    let flag = provider.own_server_flag.as_deref();
    flag.is_some_and(|flag| runner.knows_flag(Path::new(program), flag))
}

/// The extra environment of a terminal session.
fn session_env(
    runner: &dyn CommandRunner,
    provider: &ProviderDef,
    model: Option<&str>,
) -> Vec<(String, String)> {
    let mut env = runner.env();
    env.extend(provider.model_env(model, |name| std::env::var(name).ok()));
    env
}

fn find_definition(agents_dir: &Path, id: &str) -> Result<ProviderDef> {
    providers::load(agents_dir)
        .into_iter()
        .find(|provider| provider.id == id)
        .ok_or_else(|| Error::NotFound(format!("agent provider \"{id}\"")))
}

/// Refuses a model for a provider that has no way to be started with one.
fn takes_model(provider: &ProviderDef, model: Option<&str>) -> Result<()> {
    if model.is_some() && provider.model_pick.is_none() {
        return Err(Error::Invalid(format!(
            "{} cannot be started with a model of your choice; leave the model out",
            provider.name
        )));
    }
    Ok(())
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

/// Milliseconds since the Unix epoch.
pub fn now_ms() -> u64 {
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
    // As the file system names it, which is how git lists worktrees: a
    // session started through a symlink or with a slash at the end is then
    // found in its worktree by anyone who compares the two.
    match tokio::fs::canonicalize(path).await {
        Ok(real) if real.is_dir() => Ok(real.to_string_lossy().into_owned()),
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
