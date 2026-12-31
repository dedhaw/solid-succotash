//! Running the setup command (`npm ci`) in a new worktree, in a terminal of
//! its own.
//!
//! The command is the user's setting for the repository, or else the text of
//! `.worktreesetup` in the worktree. That text may be anybody's, so it runs
//! only once the user has approved it, word for word, for this repository:
//! an unapproved one waits ([`SetupState::Waiting`]). What runs is the text
//! that was compared, never the file, which could change in between.
//!
//! What came of it is kept in `data_dir/worktrees/runs.json`, so a failure or
//! a question is still there after the daemon starts again.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, OnceLock};

use serde::{Deserialize, Serialize};
use workspace_protocol::worktrees::{
    Repo, RunSetup, SetupSource, SetupState, WorktreeSetup, WorktreeSetupChanged,
};

use super::setup::{read_text, usable_script, SCRIPT};
use super::{absolute, identity, message, same_path, unknown_repo, Inner, Service};
use crate::{Error, Result, SpawnRequest, Spawner};

#[derive(Debug, Clone, Serialize, Deserialize)]
struct Run {
    /// What told the worktree from another at the same path.
    id: Option<String>,
    #[serde(flatten)]
    setup: WorktreeSetup,
}

pub(super) struct Runs {
    file: PathBuf,
    spawner: OnceLock<Arc<dyn Spawner>>,
    /// By worktree path. Held while a terminal is started, so that the exit
    /// of a short command is never handled before the run is recorded.
    runs: tokio::sync::Mutex<HashMap<String, Run>>,
}

/// How a setup is started.
#[derive(Default)]
pub(super) struct Start {
    /// Ask the person first, whatever is approved.
    pub ask: bool,
    /// See [`WorktreeSetup::credited`].
    pub credited: bool,
}

/// The command for a worktree.
struct Found {
    command: String,
    source: SetupSource,
}

impl Runs {
    pub fn load(file: PathBuf) -> Self {
        let mut runs: HashMap<String, Run> = match std::fs::read(&file) {
            Ok(bytes) => serde_json::from_slice(&bytes).unwrap_or_else(|error| {
                tracing::warn!(path = %file.display(), %error, "worktrees: ignoring unreadable setup runs");
                HashMap::new()
            }),
            Err(_) => HashMap::new(),
        };
        // Removed while nobody was looking.
        runs.retain(|path, _| Path::new(path).exists());
        // Its process went with the daemon.
        for run in runs.values_mut() {
            if run.setup.state == SetupState::Running {
                run.setup.state = SetupState::Failed;
            }
        }
        Self {
            file,
            spawner: OnceLock::new(),
            runs: tokio::sync::Mutex::new(runs),
        }
    }

    fn save(&self, runs: &HashMap<String, Run>) {
        let write = || -> std::io::Result<()> {
            if let Some(dir) = self.file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let temporary = self.file.with_extension("json.tmp");
            std::fs::write(&temporary, serde_json::to_vec_pretty(runs)?)?;
            std::fs::rename(&temporary, &self.file)
        };
        if let Err(error) = write() {
            tracing::warn!(%error, "worktrees: could not save the setup runs");
        }
    }

    /// The worktree at `path` went away: a command still at work there is
    /// ended, since nobody would be told of it any more.
    pub async fn forget(&self, path: &str) {
        let mut runs = self.runs.lock().await;
        let Some(run) = runs.remove(path) else { return };
        self.save(&runs);
        if let (SetupState::Running, Some(terminal), Some(spawner)) =
            (run.setup.state, &run.setup.terminal_id, self.spawner.get())
        {
            spawner.end(terminal);
        }
    }

    /// Whether the setup at `path` waits for the person, and
    /// [`WorktreeSetup::credited`].
    async fn asked(&self, path: &str) -> (bool, bool) {
        let runs = self.runs.lock().await;
        runs.get(path).map_or((false, false), |run| {
            (run.setup.state == SetupState::Waiting, run.setup.credited)
        })
    }

    /// How setting up each of these worktrees went (path and identity).
    pub async fn of(&self, listed: &[(&str, Option<&str>)]) -> Vec<Option<WorktreeSetup>> {
        let runs = self.runs.lock().await;
        listed
            .iter()
            .map(|(path, id)| {
                let run = runs.get(*path)?;
                let same = match (run.id.as_deref(), *id) {
                    (Some(then), Some(now)) => then == now,
                    _ => true,
                };
                same.then(|| run.setup.clone())
            })
            .collect()
    }
}

impl Service {
    /// Lets the setup command run in terminals. Without it nothing is run.
    pub fn attach_spawner(&self, spawner: Arc<dyn Spawner>) {
        let _ = self.inner.runs.spawner.set(spawner);
    }

    /// Runs the setup command in a worktree, again if it ran before. With
    /// `approve`, the text of the repository's command as the user saw it is
    /// approved first. A command that is not approved, or no longer reads as
    /// it did, is not run: the answer is then [`SetupState::Waiting`] with
    /// the text as it is now.
    pub async fn run_setup(&self, request: RunSetup) -> Result<WorktreeSetup> {
        let (repo, path) = self.linked_worktree(&request.path).await?;
        let found = self
            .inner
            .command_for(&repo, &path)?
            .ok_or_else(|| Error::Invalid("this repository has no setup command".into()))?;
        let shown = request.approve.as_deref();
        // They were shown something else: they have not said yes to this.
        let stale = shown.is_some_and(|shown| shown != found.command);
        let (waiting, credited) = self.inner.runs.asked(&path).await;
        if found.source == SetupSource::Repository && shown.is_some() && !stale {
            self.inner.setup.approve(&repo, &found.command)?;
        }
        let start = Start {
            // A question is answered by who was shown the command.
            ask: stale || (waiting && shown.is_none()),
            credited,
        };
        self.inner.start_setup(&repo, &path, found, start).await
    }

    /// Drops what is known of a worktree's setup: a question not to be asked
    /// again, or a failure that was read. A running one stays.
    pub async fn dismiss_setup(&self, path: &str) -> Result<()> {
        let (repo, path) = self.linked_worktree(path).await?;
        let mut runs = self.inner.runs.runs.lock().await;
        let running = |run: &Run| run.setup.state == SetupState::Running;
        if runs.get(&path).is_some_and(running) {
            return Err(Error::Invalid("the setup is still running".into()));
        }
        if runs.remove(&path).is_some() {
            self.inner.runs.save(&runs);
            drop(runs);
            self.inner.changed(&repo);
        }
        Ok(())
    }

    /// The linked worktree at `path` as git lists it, and its repository.
    async fn linked_worktree(&self, path: &str) -> Result<(Repo, String)> {
        let wanted = absolute(path, "worktree path")?;
        let root = self.worktree_root(path).await?;
        let root = root.to_string_lossy().into_owned();
        for repo in self.repos() {
            if same_path(&repo.path, &wanted) {
                return Err(Error::Invalid(
                    "the main worktree is not set up: it is what others are set up from".into(),
                ));
            }
            let entries = super::list_entries(Path::new(&repo.path)).await;
            if entries.is_ok_and(|entries| entries.iter().any(|entry| entry.path == root)) {
                return Ok((repo, root));
            }
        }
        Err(unknown_repo(path))
    }
}

impl Inner {
    /// Runs the setup command in a new worktree, or asks about it.
    pub(super) async fn set_up(&self, repo: &Repo, path: &str, start: Start) {
        // Removed while its files were copied.
        if !Path::new(path).exists() {
            return;
        }
        let credited = start.credited;
        let error = match self.command_for(repo, path) {
            Ok(None) => return,
            Ok(Some(found)) => match self.start_setup(repo, path, found, start).await {
                Ok(_) => return,
                Err(error) => error,
            },
            Err(error) => error,
        };
        let setup = WorktreeSetup {
            state: SetupState::Failed,
            command: String::new(),
            source: SetupSource::Repository,
            terminal_id: None,
            exit_code: None,
            error: Some(message(error)),
            credited,
        };
        let mut runs = self.runs.runs.lock().await;
        self.record(&mut runs, repo, path, setup);
    }

    fn command_for(&self, repo: &Repo, path: &str) -> Result<Option<Found>> {
        let own = self.setup.get(repo).command;
        if !own.trim().is_empty() {
            return Ok(Some(Found {
                command: own,
                source: SetupSource::Settings,
            }));
        }
        // The branch's own, or else one that is in the main worktree only.
        let mut script = read_text(Path::new(path), SCRIPT).map_err(Error::Invalid)?;
        if script.is_none() {
            script = read_text(Path::new(&repo.path), SCRIPT).map_err(Error::Invalid)?;
        }
        let Some(command) = script.filter(|text| !text.trim().is_empty()) else {
            return Ok(None);
        };
        usable_script(&command).map_err(Error::Invalid)?;
        Ok(Some(Found {
            command,
            source: SetupSource::Repository,
        }))
    }

    async fn start_setup(
        &self,
        repo: &Repo,
        path: &str,
        found: Found,
        start: Start,
    ) -> Result<WorktreeSetup> {
        let mut runs = self.runs.runs.lock().await;
        let before = runs
            .get(path)
            .filter(|run| run.id == identity(path))
            .map(|run| run.setup.clone());
        if before
            .as_ref()
            .is_some_and(|run| run.state == SetupState::Running)
        {
            return Err(Error::Invalid("the setup is still running".into()));
        }
        let mut setup = WorktreeSetup {
            state: SetupState::Running,
            command: found.command,
            source: found.source,
            terminal_id: before.and_then(|run| run.terminal_id),
            exit_code: None,
            error: None,
            credited: start.credited,
        };
        // The one place that decides whether a command may run.
        let allowed = match setup.source {
            SetupSource::Settings => true,
            SetupSource::Repository => self.setup.is_approved(repo, &setup.command),
        };
        if start.ask || !allowed {
            setup.state = SetupState::Waiting;
            self.record(&mut runs, repo, path, setup.clone());
            return Ok(setup);
        }
        let spawner = self
            .runs
            .spawner
            .get()
            .ok_or_else(|| Error::other("there is nothing to run the setup command in"))?;
        let request = request(repo, path, &setup.command);
        // Again in the same terminal, unless something else runs there now.
        let again = setup
            .terminal_id
            .as_ref()
            .is_some_and(|id| spawner.respawn(id, request.clone()).is_ok());
        if !again {
            setup.terminal_id = Some(spawner.spawn(request).await?);
        }
        tracing::info!(worktree = %path, source = ?setup.source, "worktrees: setup command started");
        self.record(&mut runs, repo, path, setup.clone());
        Ok(setup)
    }

    /// Records how a worktree's setup stands and says so.
    fn record(
        &self,
        runs: &mut HashMap<String, Run>,
        repo: &Repo,
        path: &str,
        setup: WorktreeSetup,
    ) {
        let id = identity(path);
        let run = Run {
            id,
            setup: setup.clone(),
        };
        runs.insert(path.to_string(), run);
        self.runs.save(runs);
        self.say_setup(repo, path, setup);
    }

    fn say_setup(&self, repo: &Repo, path: &str, setup: WorktreeSetup) {
        self.ctx.events.publish(
            "worktrees",
            "setup",
            WorktreeSetupChanged {
                repo: repo.path.clone(),
                repo_id: repo.id.clone(),
                path: path.to_string(),
                setup,
            },
        );
        self.changed(repo);
    }

    /// News of terminals was missed: asks after those that setups run in.
    pub(super) async fn check_terminals(&self) {
        let Some(spawner) = self.runs.spawner.get() else {
            return;
        };
        let running: Vec<String> = {
            let runs = self.runs.runs.lock().await;
            runs.values()
                .filter(|run| run.setup.state == SetupState::Running)
                .filter_map(|run| run.setup.terminal_id.clone())
                .collect()
        };
        for terminal in running {
            if let Some(exit_code) = spawner.ended(&terminal) {
                self.terminal_exited(&terminal, exit_code).await;
            }
        }
    }

    /// A terminal's process ended: perhaps a setup command's.
    pub(super) async fn terminal_exited(&self, terminal: &str, exit_code: Option<i32>) {
        let mut runs = self.runs.runs.lock().await;
        let ours = runs.iter_mut().find(|(_, run)| {
            run.setup.state == SetupState::Running
                && run.setup.terminal_id.as_deref() == Some(terminal)
        });
        let Some((path, run)) = ours else { return };
        run.setup.exit_code = exit_code;
        run.setup.state = match exit_code {
            Some(0) => SetupState::Done,
            _ => SetupState::Failed,
        };
        let (path, setup) = (path.clone(), run.setup.clone());
        self.runs.save(&runs);
        drop(runs);
        tracing::info!(worktree = %path, ?exit_code, "worktrees: setup command ended");
        // The repository it belongs to is the one that lists it.
        for repo in self.repos() {
            let entries = super::list_entries(Path::new(&repo.path)).await;
            if entries.is_ok_and(|entries| entries.iter().any(|entry| entry.path == path)) {
                return self.say_setup(&repo, &path, setup);
            }
        }
    }
}

/// The user's own shell sets up the environment as in any terminal of theirs
/// (`PATH`, a version manager), then `sh` runs the command, so that a
/// repository's script means the same whatever shell that is. It stops at
/// the first line that fails.
fn request(repo: &Repo, path: &str, command: &str) -> SpawnRequest {
    let shell = crate::terminal::login_shell();
    let named = |name: &str| shell.file_name().is_some_and(|file| file == name);
    // These two take `-l` only on its own.
    let login = !named("csh") && !named("tcsh");
    let mut args: Vec<String> = Vec::new();
    if login {
        args.push("-l".into());
    }
    args.extend([
        "-i".into(),
        "-c".into(),
        r#"exec /bin/sh -ec "$WORKSPACE_SETUP""#.into(),
    ]);
    let name = Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    SpawnRequest {
        cwd: path.into(),
        program: shell.to_string_lossy().into_owned(),
        args,
        env: vec![
            ("WORKSPACE_SETUP".into(), command.into()),
            ("WORKSPACE_MAIN_WORKTREE".into(), repo.path.clone()),
        ],
        title: Some(format!("Setup: {name}")),
        // Not an agent: what it prints is never read as one's report.
        reports: false,
    }
}
