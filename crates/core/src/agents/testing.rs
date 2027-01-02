//! Fakes for tests of this service, here and in the daemon's route tests.
//! With them a test never runs a real agent CLI or touches a real login.

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex as StdMutex;

use async_trait::async_trait;
use workspace_protocol::agents::{AgentReport, ChatMode, PullStepChecks};

use super::chat::{claude::ClaudeAdapter, ChatAdapter, ChatCodec};
use super::runner::Limits;
use super::CommandRunner;
use crate::{Error, EventBus, Result, SpawnRequest, Spawner};

/// An installed program: its version line, and the exit code of any status
/// command.
type Installed = (Option<String>, Option<i32>);

/// Pretends some programs are installed under `/fake/bin`.
#[derive(Default)]
pub struct FakeRunner {
    /// program name -> what is known of it
    installed: StdMutex<HashMap<String, Installed>>,
    /// program name -> where it "is", for programs that really get started.
    paths: HashMap<String, PathBuf>,
    /// program name -> what a command of it that is read prints.
    printed: StdMutex<HashMap<String, String>>,
    calls: StdMutex<Vec<String>>,
    /// Programs too old to know any flag that is asked about.
    old: HashSet<String>,
    home: Option<PathBuf>,
    /// Where each command whose output is read was run, in order.
    directories: StdMutex<Vec<PathBuf>>,
    /// Called while a command of the person's is being started.
    starting: Option<Box<dyn Fn() + Send + Sync>>,
}

impl FakeRunner {
    /// Marks `program` as installed. `version` is what its version command
    /// prints; `status` is the exit code of its sign-in status command.
    pub fn with(self, program: &str, version: Option<&str>, status: Option<i32>) -> Self {
        self.installed
            .lock()
            .unwrap()
            .insert(program.to_string(), (version.map(str::to_string), status));
        self
    }

    /// Makes `program` an old version, whose help lists no new flag.
    pub fn old(mut self, program: &str) -> Self {
        self.old.insert(program.to_string());
        self
    }

    /// Sets the home directory. Without it there is none: never the
    /// developer's own.
    pub fn home(mut self, home: impl Into<PathBuf>) -> Self {
        self.home = Some(home.into());
        self
    }

    /// Changes the exit code of an installed program's sign-in status
    /// command, on a runner already in use: the user signed in or out.
    pub fn sign(&self, program: &str, status: Option<i32>) {
        if let Some(entry) = self.installed.lock().unwrap().get_mut(program) {
            entry.1 = status;
        }
    }

    /// Makes `program` resolve to the real file `path` instead of a made-up
    /// one under `/fake/bin`. For chat sessions, which start a process.
    pub fn at(mut self, program: &str, path: impl Into<PathBuf>) -> Self {
        self.paths.insert(program.to_string(), path.into());
        self
    }

    /// Makes every command of `program` whose output is read (the ones that
    /// list its models) print `output`. Until this is called such a command
    /// fails. For a program that is asked ([`CommandRunner::ask`]), `output`
    /// is the lines it answers with.
    pub fn printing(self, program: &str, output: &str) -> Self {
        self.print(program, Some(output));
        self
    }

    /// Changes what [`FakeRunner::printing`] set, on a runner already in
    /// use. `None`: the command fails from now on.
    pub fn print(&self, program: &str, output: Option<&str>) {
        let mut printed = self.printed.lock().unwrap();
        match output {
            Some(output) => printed.insert(program.to_string(), output.to_string()),
            None => printed.remove(program),
        };
    }

    /// Where each command whose output is read was run, in order.
    pub fn directories(&self) -> Vec<PathBuf> {
        self.directories.lock().unwrap().clone()
    }

    /// Calls `starting` while a command of the person's is being started. If
    /// it waits, the start does.
    pub fn starting(mut self, starting: impl Fn() + Send + Sync + 'static) -> Self {
        self.starting = Some(Box::new(starting));
        self
    }

    fn name<'a>(&'a self, program: &'a Path) -> &'a str {
        let placed = self
            .paths
            .iter()
            .find(|(_, path)| path.as_path() == program);
        match placed {
            Some((name, _)) => name.as_str(),
            None => program.file_name().unwrap().to_str().unwrap(),
        }
    }

    fn entry(&self, program: &Path) -> Installed {
        self.installed.lock().unwrap()[self.name(program)].clone()
    }

    fn read(&self, program: &Path, args: &[String], cwd: &Path) -> Option<String> {
        self.record(program, args);
        self.directories.lock().unwrap().push(cwd.to_path_buf());
        self.printed
            .lock()
            .unwrap()
            .get(self.name(program))
            .cloned()
    }

    fn record(&self, program: &Path, args: &[String]) {
        self.calls
            .lock()
            .unwrap()
            .push(format!("{} {}", program.display(), args.join(" ")));
    }

    /// Every command run so far, as `"<program path> <args>"`.
    pub fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

pub const FAKE_PATH: &str = "/fake/bin:/usr/bin:/bin";

#[async_trait]
impl CommandRunner for FakeRunner {
    /// Not the developer's own, which reads their profile.
    fn shell(&self) -> PathBuf {
        if let Some(starting) = &self.starting {
            starting();
        }
        PathBuf::from("/bin/sh")
    }

    fn locate(&self, program: &str) -> Option<PathBuf> {
        if let Some(path) = self.paths.get(program) {
            return Some(path.clone());
        }
        self.installed
            .lock()
            .unwrap()
            .contains_key(program)
            .then(|| PathBuf::from("/fake/bin").join(program))
    }

    fn home(&self) -> Option<PathBuf> {
        self.home.clone()
    }

    fn claude_config(&self) -> Option<PathBuf> {
        None
    }

    fn knows_flag(&self, program: &Path, _flag: &str) -> bool {
        !self.old.contains(self.name(program))
    }

    async fn first_line(&self, program: &Path, args: &[String]) -> Option<String> {
        self.record(program, args);
        self.entry(program).0
    }

    async fn exit_code(&self, program: &Path, args: &[String]) -> Option<i32> {
        self.record(program, args);
        self.entry(program).1
    }

    async fn stdout(
        &self,
        program: &Path,
        args: &[String],
        cwd: &Path,
        limits: Limits,
    ) -> Option<Vec<u8>> {
        let output = self.read(program, args, cwd)?;
        (output.len() <= limits.bytes).then(|| output.into_bytes())
    }

    async fn ask(
        &self,
        program: &Path,
        args: &[String],
        cwd: &Path,
        _request: &str,
        wanted: &(dyn Fn(&str) -> bool + Send + Sync),
        _limits: Limits,
    ) -> Option<String> {
        let output = self.read(program, args, cwd)?;
        let line = output.lines().find(|line| wanted(line))?;
        Some(line.to_string())
    }

    /// With the system's own commands: a login profile calls some (Debian's
    /// `/etc/profile` runs `id`), and would complain in the output.
    fn env(&self) -> Vec<(String, String)> {
        vec![("PATH".into(), FAKE_PATH.into())]
    }
}

/// Records spawn requests and hands out terminal ids `t1`, `t2`, ...
#[derive(Default)]
pub struct FakeSpawner {
    requests: StdMutex<Vec<SpawnRequest>>,
    respawns: StdMutex<Vec<(String, SpawnRequest)>>,
    fail: bool,
    /// When set, the "process" exits with this code before `spawn` returns.
    exits_at_once: Option<(EventBus, i32)>,
    /// terminal id -> when it last printed or was typed into.
    activity: StdMutex<HashMap<String, u64>>,
    /// terminal id -> what the agent in it says.
    reports: StdMutex<HashMap<String, AgentReport>>,
}

/// A worktrees feature that lists what it is told to and remembers what it
/// was asked to show.
#[derive(Default)]
pub struct FakeWorktrees {
    repositories: StdMutex<Vec<super::ListedRepo>>,
    shown: StdMutex<Vec<String>>,
    joined: StdMutex<Vec<(String, String, String)>>,
    /// What `gh` says about any pull request. `None`: it fails.
    checks: StdMutex<Option<(u64, Option<PullStepChecks>)>>,
    checks_asked: StdMutex<Vec<(PathBuf, Option<String>)>>,
    /// Held by a test, `gh` does not answer.
    pub gh: tokio::sync::Mutex<()>,
}

impl FakeWorktrees {
    /// From now on the repository whose main worktree is `repo` has these
    /// worktrees (it is the only repository). None of them is shown.
    pub fn list(&self, repo: &str, worktrees: &[String]) {
        *self.repositories.lock().unwrap() = vec![super::ListedRepo {
            repo: repo.to_string(),
            worktrees: worktrees
                .iter()
                .map(|path| super::ListedWorktree {
                    path: path.clone(),
                    branch: None,
                    shown: false,
                })
                .collect(),
        }];
    }

    /// From now on every pull request is number `number`, with `checks`
    /// (total, pending, failed).
    pub fn has_checks(&self, number: u64, checks: Option<(u32, u32, u32)>) {
        let checks = checks.map(|(total, pending, failed)| PullStepChecks {
            total,
            pending,
            failed,
        });
        *self.checks.lock().unwrap() = Some((number, checks));
    }

    /// From now on the checks cannot be read, as at the start.
    pub fn has_no_gh(&self) {
        *self.checks.lock().unwrap() = None;
    }

    /// Where the checks were asked for, and of which pull request.
    pub fn checks_asked(&self) -> Vec<(PathBuf, Option<String>)> {
        self.checks_asked.lock().unwrap().clone()
    }

    /// Every path it was asked to show, in order.
    pub fn shown(&self) -> Vec<String> {
        self.shown.lock().unwrap().clone()
    }

    /// Every worktree an agent made that it was asked to show and put into
    /// the agent's workspace: path, the agent's home, and the agent.
    pub fn joined(&self) -> Vec<(String, String, String)> {
        self.joined.lock().unwrap().clone()
    }
}

#[async_trait]
impl super::Worktrees for FakeWorktrees {
    async fn repositories(&self) -> Vec<super::ListedRepo> {
        self.repositories.lock().unwrap().clone()
    }

    async fn show(&self, path: &str) {
        self.shown.lock().unwrap().push(path.to_string());
    }

    /// Shows it, and answers `ws:<home>` for the workspace.
    async fn show_joining(&self, path: &str, home: &str, agent: &str) -> Option<String> {
        self.shown.lock().unwrap().push(path.to_string());
        self.joined
            .lock()
            .unwrap()
            .push((path.to_string(), home.to_string(), agent.to_string()));
        Some(format!("ws:{home}"))
    }

    async fn pull_checks(
        &self,
        dir: &Path,
        pull: Option<&str>,
    ) -> Option<(u64, Option<PullStepChecks>)> {
        let asked = (dir.to_path_buf(), pull.map(str::to_string));
        self.checks_asked.lock().unwrap().push(asked);
        let _answers = self.gh.lock().await;
        *self.checks.lock().unwrap()
    }
}

impl FakeSpawner {
    /// A spawner whose every spawn fails.
    pub fn failing() -> Self {
        Self {
            fail: true,
            ..Self::default()
        }
    }

    /// A spawner whose processes exit with `exit_code` before `spawn`
    /// returns, reported on `events` like the terminal feature would.
    pub fn exiting_at_once(events: &EventBus, exit_code: i32) -> Self {
        Self {
            exits_at_once: Some((events.clone(), exit_code)),
            ..Self::default()
        }
    }

    pub fn requests(&self) -> Vec<SpawnRequest> {
        self.requests.lock().unwrap().clone()
    }

    /// Says the terminal `id` printed something or was typed into at
    /// `at_ms`. Until this is called a terminal has done neither.
    pub fn active_at(&self, id: &str, at_ms: u64) {
        self.activity.lock().unwrap().insert(id.to_string(), at_ms);
    }

    /// Says the terminal `id` printed something or was typed into just now.
    pub fn active_now(&self, id: &str) {
        self.active_at(id, super::now_ms());
    }

    /// The agent in the terminal `id` says this from now on. Announce it with
    /// `terminal` / `status`.
    pub fn say(&self, id: &str, report: AgentReport) {
        self.reports.lock().unwrap().insert(id.to_string(), report);
    }

    /// Every terminal started again so far, as (terminal id, request).
    pub fn respawns(&self) -> Vec<(String, SpawnRequest)> {
        self.respawns.lock().unwrap().clone()
    }
}

#[async_trait]
impl Spawner for FakeSpawner {
    async fn spawn(&self, request: SpawnRequest) -> Result<String> {
        if self.fail {
            return Err(Error::other("no pty available"));
        }
        let id = {
            let mut requests = self.requests.lock().unwrap();
            requests.push(request);
            format!("t{}", requests.len())
        };
        if let Some((events, exit_code)) = &self.exits_at_once {
            events.publish(
                "terminal",
                "exited",
                serde_json::json!({ "id": id, "exit_code": exit_code }),
            );
            tokio::task::yield_now().await;
        }
        Ok(id)
    }

    fn last_activity_ms(&self, id: &str) -> Option<u64> {
        self.activity.lock().unwrap().get(id).copied()
    }

    fn report(&self, id: &str) -> Option<AgentReport> {
        self.reports.lock().unwrap().get(id).cloned()
    }

    fn respawn(&self, id: &str, request: SpawnRequest) -> Result<()> {
        if self.fail {
            return Err(Error::other("no pty available"));
        }
        self.respawns
            .lock()
            .unwrap()
            .push((id.to_string(), request));
        if let Some((events, exit_code)) = &self.exits_at_once {
            events.publish(
                "terminal",
                "exited",
                serde_json::json!({ "id": id, "exit_code": exit_code }),
            );
        }
        Ok(())
    }
}

/// A stand-in for Claude Code's chat mode: `sh` running [`FAKE_CLAUDE_SCRIPT`],
/// which speaks the same JSON lines as the real CLI. Lines are decoded by the
/// real Claude codec, so a test exercises everything but the CLI itself.
///
/// Use it with `FakeRunner::default().at("claude", "/bin/sh")` and
/// `agents::Service::with_chat_adapters(ctx, spawner, runner, scripted_claude())`.
pub struct ScriptedClaude;

impl ChatAdapter for ScriptedClaude {
    fn args(&self) -> Vec<String> {
        vec!["-c".to_string(), FAKE_CLAUDE_SCRIPT.to_string()]
    }

    fn takes_images(&self) -> bool {
        ClaudeAdapter.takes_images()
    }

    /// The script sees these as `$0` and `$1`.
    fn resume_args(&self, session_id: &str) -> Option<Vec<String>> {
        ClaudeAdapter.resume_args(session_id)
    }

    /// The script takes these for `--resume`.
    fn fork_args(&self, session_id: &str, at: Option<&str>) -> Option<Vec<String>> {
        ClaudeAdapter.fork_args(session_id, at)
    }

    fn default_mode(&self) -> Option<ChatMode> {
        ClaudeAdapter.default_mode()
    }

    /// The script looks for these among all its arguments, as it does for
    /// `--model <id>`.
    fn mode_args(&self, mode: ChatMode) -> Vec<String> {
        ClaudeAdapter.mode_args(mode)
    }

    fn effort_levels(&self) -> &'static [&'static str] {
        ClaudeAdapter.effort_levels()
    }

    fn effort_args(&self, effort: &str) -> Vec<String> {
        ClaudeAdapter.effort_args(effort)
    }

    fn codec(&self, worktree: &Path) -> Box<dyn ChatCodec> {
        ClaudeAdapter.codec(worktree)
    }

    fn resumes_anywhere(&self) -> bool {
        ClaudeAdapter.resumes_anywhere()
    }
}

/// Chat adapters with [`ScriptedClaude`] as provider `claude`.
pub fn scripted_claude() -> HashMap<String, std::sync::Arc<dyn ChatAdapter>> {
    let mut adapters: HashMap<String, std::sync::Arc<dyn ChatAdapter>> = HashMap::new();
    adapters.insert("claude".to_string(), std::sync::Arc::new(ScriptedClaude));
    adapters
}

/// What the fake does is chosen by a word in the user message:
///
/// | word | behaviour |
/// |---|---|
/// | `<bash-input>` | answers "Saw " and what each command of the user's printed, one after the other (what they ran in a shell since their last message) |
/// | `has no worktree yet` | answers "Asked to make a worktree" (the note of a chat started with `make_worktree`) |
/// | `now has its own worktree` | answers "Told where to work" (the note after `adopt`) |
/// | `hello` | streams "Hello", ends the turn |
/// | `choose` | asks the person two questions (`AskUserQuestion`: a colour, one of two; toppings, any of three) and waits. Answered blue with ham and cheese it says "Blue with ham and cheese", answered "teal, please" with olives "Teal with olives", dismissed "No answer then" |
/// | `ponder` | thinks (a thinking block and 41 counts of its tokens) and waits for a line, then answers "Thought it through" |
/// | `squeeze` | says it is compacting and waits for a line, then ends the turn as the CLI ends `/compact` |
/// | `lookout` | runs `gh pr checks 12 --watch`, waits for a line, runs `gh pr merge 12`, waits for a line, then answers "Green and merged" |
/// | `detach` | starts a command in the background, answers "Left it running", ends the turn and waits for a line. Then the command ends and wakes the agent: a turn nobody asked for that answers "It printed later" |
/// | `spend` | reports two usage limits, answers "Spent some" and ends a turn that says what it cost, wrote and took |
/// | `nested` | starts a sub-agent that starts a sub-agent that runs `ls` and says what it is doing; waits for a line, then both report and the turn ends |
/// | `bypass` | says it is in the mode `bypassPermissions`, answers "Anything goes" |
/// | `hooks` | a start hook and a prompt hook each say something to the person, then as `hello` |
/// | `edit` | reads a file, edits it (+2 −1), ends the turn |
/// | `prints` | runs `echo hi`, a command that fails and a skill, ends the turn |
/// | `permission` | asks to run `npm install` (and proposes to always allow `npm install *`, by a rule in a settings file), waits for the answer, runs it or not; allowed with that rule scoped to the session it answers "Installed, always" |
/// | `subagent` | starts an Explore sub-agent that says "Looking around" and runs `ls`, ends the turn |
/// | `worktree` | runs `git worktree add ../wt-new -b feat/new`, ends the turn |
/// | `askwt` | asks to run `git worktree add ../wt-new -b feat/new`, waits for the answer, runs it |
/// | `enterwt` | calls `EnterWorktree` with the name `wt-new`, ends the turn |
/// | `lookfor` | searches for the text `wt-new` (`Grep`), ends the turn |
/// | `swarm` | starts a sub-agent in a worktree of its own (`isolation: worktree`), ends the turn |
/// | `hang` | streams "Thinking" and waits; an interrupt ends the turn, and a `set_model` request is answered meanwhile, as the CLI answers one in the middle of a turn |
/// | `garbage` | prints lines that are not messages, then answers "Still here" |
/// | `fail` | ends the turn with an error |
/// | `crash` | starts a tool, complains on stderr and exits with code 3 |
/// | `quit` | exits with code 0 |
/// | `bye` | answers "Bye", ends the turn, then exits with code 0 |
/// | `busy` | starts `npm test` and waits; an interrupt ends the command with an error, then the turn |
/// | `background` | starts a sub-agent in the background, answers "Started" and ends the turn while the sub-agent runs a command. Then it waits for a line (see below) |
/// | `mode` | answers "mode <name>": the permission mode it is in, as the CLI names it |
/// | `which` | answers "resumed <id>" when started with `--resume <id>`, else "fresh" |
/// | `app was closed` | answers "Carrying on" (the message a cut-short turn is continued with) |
/// | (what the skill `monitor-pr` says) | answers "Told how to monitor", whatever else the message says |
/// | `whereami` | answers "in <name>": the last part of the directory it was started in |
/// | (the note that the work goes on in another worktree, "Keep working there") | answers "Told it works in <name>", <name> as for `whereami`, whatever else the message says |
///
/// After `background`, the next line it reads ends the sub-agent, which wakes
/// the agent: a turn nobody asked for, as the CLI prints it (`init`,
/// `status: requesting`, text, then a `result` with an `origin`). If that
/// line was a request (a change of mode, say), it streams "The agent" and
/// waits for one more line: an interrupt ends the turn as interrupted,
/// anything else ends it with "The agent finished". If that line was a user
/// message, the woken turn runs to its end without waiting, and after one
/// more line the message is answered "Hello" in a turn of its own.
///
/// Asked to `initialize`, it lists two slash commands, `compact` and `usage`,
/// and in a directory that has a file `.monitor-pr` also that one.
/// Asked how full its context is (`get_context_usage`), at any time, it says
/// 22,930 of 400,000 tokens, 6 percent. Where it "waits for a line", such a
/// request is answered and does not count.
///
/// A message with `slowly` starts a tool call that runs until a line comes
/// that is none of those below. Meanwhile it holds each `user` line it is sent
/// (`command_lifecycle` `queued`), gives one back when asked
/// (`cancel_async_message`), and stops for an interrupt. When the call ends
/// it takes what it holds into the turn (`started`) and says `Took <count>`.
/// With `slowly, then` the turn ends first (`Worked`), and what it holds is a
/// turn of its own (`Then took <count>`), as when no tool call follows. It
/// says in `init` that it reports these (`msg_lifecycle_v1`). With `slowly to
/// answer` it says that it gave a message back only after the result of the
/// interrupt that follows.
///
/// Its conversation id is `fake-session-1`, or the one it was resumed with.
/// Started with `--resume` in a directory that has a file `.refuse-resume`,
/// it says on stderr that it has no such conversation and exits with code 1.
/// Its permission mode is the one after `--permission-mode` in its arguments,
/// until a `set_permission_mode` request changes it; it answers such a
/// request, between turns, the way the CLI does.
///
/// Its model is `claude-test-1`, or the one after `--model` in its arguments,
/// until a `set_model` request changes it. It answers such a request the way
/// the CLI does: with the model's full name (`full-<id>` here), with its
/// first model again for a request that names none, and with an error for the
/// model `no-such-model`.
///
/// Its effort level is the one after `--effort`, or `medium`, until an
/// `apply_flag_settings` request changes it; it answers `get_settings` with
/// it. Where it "waits for a line", both are answered and do not count.
///
/// In a directory that has a file `.mcp` it has the MCP servers `good` and
/// `broken`, until `broken` is connected to again (`mcp_reconnect`), which
/// works. `mcp_status` is answered like the two above.
///
/// It uses shell built-ins only, so it runs with any `PATH`. The lines are
/// shortened copies of what Claude Code 2.1.352 printed.
pub const FAKE_CLAUDE_SCRIPT: &str = r#"
say() { printf '%s\n' "$1"; }
session='fake-session-1'; started='fresh'
if [ "$0" = '--resume' ]; then session="$1"; started="resumed $1"; fi
if [ "$0" = '--resume' ] && [ -e "$PWD/.refuse-resume" ]; then
  printf '%s\n' "No conversation found with session ID: $1" >&2; exit 1
fi
mode=''; model='claude-test-1'; effort='medium'; prev="$0"
for arg in "$@"; do
  if [ "$prev" = '--permission-mode' ]; then mode="$arg"; fi
  if [ "$prev" = '--model' ]; then model="$arg"; fi
  if [ "$prev" = '--effort' ]; then effort="$arg"; fi
  prev="$arg"
done
init() { say '{"type":"system","subtype":"init","session_id":"'"$session"'","model":"'"$model"'","permissionMode":"'"$mode"'","mcp_servers":'"$servers"',"capabilities":["interrupt_receipt_v1","msg_lifecycle_v1"],"apiKeySource":"must never be kept"}'; }
text_start() { say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}}'; }
delta() { say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"'"$1"'"}}}'; }
text_end() {
  say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"text","text":"'"$1"'"}]}}'
  say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_stop","index":0}}'
}
ok() { say '{"type":"result","subtype":"success","is_error":false,"result":"ok","duration_ms":12,"total_cost_usd":0.5,"credential_expires_at":"must never be kept"}'; }
context() {
  request="${1##*\"request_id\":\"}"; request="${request%%\"*}"
  say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"totalTokens":22930,"maxTokens":400000,"rawMaxTokens":400000,"percentage":6,"categories":[{"name":"must never be kept","tokens":1}]}}}'
}
settings() {
  request="${1##*\"request_id\":\"}"; request="${request%%\"*}"
  case "$1" in
    *'"effortLevel":null'*) effort='medium' ;;
    *'"effortLevel":"'*) effort="${1##*\"effortLevel\":\"}"; effort="${effort%%\"*}" ;;
    *)
      say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"effective":{"env":{"SOME_TOKEN":"must never be kept"}},"applied":{"model":"'"$model"'","effort":"'"$effort"'"}}}}'
      return 0 ;;
  esac
  say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'"}}'
}
broken='"status":"failed","error":"Connection closed by hush-command"'
servers='[]'; if [ -e "$PWD/.mcp" ]; then servers='[{"name":"good","status":"connected"},{"name":"broken","status":"failed"}]'; fi
mcp() {
  request="${1##*\"request_id\":\"}"; request="${request%%\"*}"
  case "$1" in
    *'"subtype":"mcp_reconnect"'*)
      broken='"status":"connected","tools":[]'
      say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'"}}' ;;
    *)
      say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"mcpServers":[{"name":"good","status":"connected","scope":"project","tools":[{"name":"ping"}],"config":{"command":"must never be kept"}},{"name":"broken","scope":"user",'"$broken"',"config":{"command":"hush-command","headers":{"Authorization":"must never be kept"}}}]}}}' ;;
  esac
}
set_model() {
  request="${1##*\"request_id\":\"}"; request="${request%%\"*}"
  case "$1" in
    *'"model":"no-such-model"'*)
      say '{"type":"control_response","response":{"subtype":"error","request_id":"'"$request"'","error":"Model '"'no-such-model'"' not found"}}'
      return 0 ;;
    *'"model":"'*) model="${1##*\"model\":\"}"; model="full-${model%%\"*}" ;;
    *) model='claude-test-1' ;;
  esac
  say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"model":"'"$model"'"}}}'
}
gate() {
  while IFS= read -r gate; do
    case "$gate" in
      *'"subtype":"mcp_'*) mcp "$gate" ;;
      *'"subtype":"get_settings"'*|*'"subtype":"apply_flag_settings"'*) settings "$gate" ;;
      *'"subtype":"get_context_usage"'*) context "$gate" ;;
      *) return 0 ;;
    esac
  done
  exit 0
}
while IFS= read -r line; do
  case "$line" in
    *'"type":"user"'*) ;;
    *'"subtype":"get_context_usage"'*) context "$line"; continue ;;
    *'"subtype":"mcp_'*) mcp "$line"; continue ;;
    *'"ask":["Bash(dangerouslyDisableSandbox:true)"]'*)
      rule=1
      request="${line##*\"request_id\":\"}"; request="${request%%\"*}"
      say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'"}}'
      continue ;;
    *'"subtype":"get_settings"'*|*'"subtype":"apply_flag_settings"'*) settings "$line"; continue ;;
    *'"subtype":"initialize"'*)
      request="${line##*\"request_id\":\"}"; request="${request%%\"*}"
      skill=''
      if [ -e "$PWD/.monitor-pr" ]; then skill='{"name":"monitor-pr","description":"Monitor","argumentHint":"[number]"},'; fi
      say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"account":{"email":"must never be kept"},"commands":['"$skill"'{"name":"compact","description":"Free up context","argumentHint":"<instructions>","builtin":true},{"name":"usage","description":"Show usage","argumentHint":"","aliases":["cost"]}]}}}'
      continue ;;
    *'"subtype":"set_permission_mode"'*)
      mode="${line##*\"mode\":\"}"; mode="${mode%%\"*}"
      request="${line##*\"request_id\":\"}"; request="${request%%\"*}"
      say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"mode":"'"$mode"'"}}}'
      say '{"type":"system","subtype":"status","status":null,"permissionMode":"'"$mode"'"}'
      continue ;;
    *'"subtype":"set_model"'*) set_model "$line"; continue ;;
    *) continue ;;
  esac
  init
  case "$line" in
    *'<bash-input>'*)
      saw=''; rest="$line"
      while :; do
        case "$rest" in *'<bash-stdout>'*) ;; *) break ;; esac
        rest="${rest#*<bash-stdout>}"; saw="$saw[${rest%%</bash-stdout>*}]"
      done
      text_start; text_end "Saw $saw"; ok ;;
    *'Keep working there'*)
      text_start; text_end "Told it works in ${PWD##*/}"; ok ;;
    *'leave the sandbox'*)
      if [ -n "${rule:-}" ]; then said='I would ask'; else said='I would not ask'; fi
      text_start; text_end "$said"; ok ;;
    *'# Monitor a pull request'*)
      text_start; text_end 'Told how to monitor'; ok ;;
    *whereami*)
      text_start; text_end "in ${PWD##*/}"; ok ;;
    *'has no worktree yet'*)
      text_start; text_end 'Asked to make a worktree'; ok ;;
    *'now has its own worktree'*)
      text_start; text_end 'Told where to work'; ok ;;
    *'"type":"image"'*)
      text_start; text_end 'Saw a picture'; ok ;;
    *hello*)
      text_start; delta 'Hel'; delta 'lo'; text_end 'Hello'; ok ;;
    *choose*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"q1","name":"AskUserQuestion","input":{"questions":[{"question":"Which colour?","header":"Colour","options":[{"label":"red","description":"Like a tomato"},{"label":"blue","description":"Like the sea"}],"multiSelect":false},{"question":"Which toppings?","header":"Toppings","options":[{"label":"ham","description":"Cured"},{"label":"cheese","description":"Melted"},{"label":"olives"}],"multiSelect":true}]}}]}}'
      say '{"type":"control_request","request_id":"ask-1","request":{"subtype":"can_use_tool","tool_name":"AskUserQuestion","display_name":"AskUserQuestion","input":{"questions":[{"question":"Which colour?","header":"Colour","options":[{"label":"red","description":"Like a tomato"},{"label":"blue","description":"Like the sea"}],"multiSelect":false},{"question":"Which toppings?","header":"Toppings","options":[{"label":"ham","description":"Cured"},{"label":"cheese","description":"Melted"},{"label":"olives"}],"multiSelect":true}]},"tool_use_id":"q1","requires_user_interaction":true}}'
      gate; answer="$gate"
      case "$answer" in
        *'"behavior":"allow"'*'"answers":{"Which colour?":"blue","Which toppings?":["ham","cheese"]}'*)
          say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"User has answered your questions: blue; ham,cheese."}]}}'
          text_start; text_end 'Blue with ham and cheese'; ok ;;
        *'"behavior":"allow"'*'"answers":{"Which colour?":"teal, please","Which toppings?":["olives"]}'*)
          say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"User has answered your questions."}]}}'
          text_start; text_end 'Teal with olives'; ok ;;
        *'"behavior":"deny"'*)
          say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"q1","content":"The user dismissed the question without answering it.","is_error":true}]},"tool_result_meta":[{"id":"q1","permission_decision":{"decision":"reject","source":"user"}}]}'
          text_start; text_end 'No answer then'; ok ;;
        *)
          text_start; text_end 'An answer I cannot read'; ok ;;
      esac ;;
    *ponder*)
      say '{"type":"system","subtype":"status","status":"requesting"}'
      say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"message_start"}}'
      say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}}'
      say '{"type":"system","subtype":"thinking_tokens","estimated_tokens":50,"estimated_tokens_delta":50}'
      n=0
      while [ "$n" -lt 40 ]; do
        n=$((n + 1))
        say '{"type":"system","subtype":"thinking_tokens","estimated_tokens":'"$((50 + n * 10))"',"estimated_tokens_delta":10}'
      done
      gate
      say '{"type":"stream_event","parent_tool_use_id":null,"event":{"type":"content_block_stop","index":0}}'
      text_start; text_end 'Thought it through'; ok ;;
    *squeeze*)
      say '{"type":"system","subtype":"status","status":"compacting"}'
      gate
      say '{"type":"system","subtype":"status","status":null,"compact_result":"success"}'
      say '{"type":"system","subtype":"compact_boundary","compact_metadata":{"trigger":"manual","pre_tokens":22229,"post_tokens":4139,"duration_ms":3668,"preserved_segment":{"head_uuid":"must never be kept"}}}'
      say '{"type":"result","subtype":"success","is_error":false,"result":"","duration_ms":3700,"total_cost_usd":0.5,"num_turns":0}' ;;
    *lookout*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"w1","name":"Bash","input":{"command":"gh pr checks 12 --watch --interval 30"}}]}}'
      gate
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"w1","content":"All checks were successful","is_error":false}]}}'
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"w2","name":"Bash","input":{"command":"gh pr merge 12 --merge"}}]}}'
      gate
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"w2","content":"Merged","is_error":false}]}}'
      text_start; text_end 'Green and merged'; ok ;;
    *greenlight*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"gh pr checks 12 --watch && gh pr merge 12 --merge","description":"Merge when green","run_in_background":true}}]}}'
      say '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"bt1","task_type":"local_bash","description":"Merge when green"}]}'
      say '{"type":"system","subtype":"task_started","task_id":"bt1","tool_use_id":"b1","description":"Merge when green","is_backgrounded":true,"task_type":"local_bash"}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"b1","content":"Command running in background with ID: bt1.","is_error":false}]},"tool_use_result":{"stdout":"","stderr":"","interrupted":false,"backgroundTaskId":"bt1","backgroundOutputPath":"/must/never/be/kept"}}'
      text_start; text_end 'Waiting for the checks'
      say '{"type":"result","subtype":"success","is_error":false,"result":"Waiting for the checks","duration_ms":12,"total_cost_usd":0.5,"origin":null}'
      gate
      say '{"type":"system","subtype":"task_updated","task_id":"bt1","patch":{"status":"completed","end_time":1798700980975}}'
      say '{"type":"system","subtype":"task_notification","task_id":"bt1","tool_use_id":"b1","status":"completed","output_file":"/must/never/be/kept","summary":"Background command \"Merge when green\" completed (exit code 0)","duration_ms":3021}'
      say '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'
      init
      say '{"type":"system","subtype":"status","status":"requesting"}'
      text_start; text_end 'Merged'
      say '{"type":"result","subtype":"success","is_error":false,"result":"Merged","duration_ms":9,"total_cost_usd":0.75,"origin":{"kind":"task-notification","producer":"session-task","runId":"r1"}}' ;;
    *detach*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"b1","name":"Bash","input":{"command":"sleep 3; echo later","description":"Echo later","run_in_background":true}}]}}'
      say '{"type":"system","subtype":"background_tasks_changed","tasks":[{"task_id":"bt1","task_type":"local_bash","description":"Echo later"}]}'
      say '{"type":"system","subtype":"task_started","task_id":"bt1","tool_use_id":"b1","description":"Echo later","is_backgrounded":true,"task_type":"local_bash"}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"b1","content":"Command running in background with ID: bt1.","is_error":false}]},"tool_use_result":{"stdout":"","stderr":"","interrupted":false,"backgroundTaskId":"bt1","backgroundOutputPath":"/must/never/be/kept"}}'
      text_start; text_end 'Left it running'
      say '{"type":"result","subtype":"success","is_error":false,"result":"Left it running","duration_ms":12,"total_cost_usd":0.5,"origin":null}'
      gate
      say '{"type":"system","subtype":"task_updated","task_id":"bt1","patch":{"status":"completed","end_time":1798700980975}}'
      say '{"type":"system","subtype":"task_notification","task_id":"bt1","tool_use_id":"b1","status":"completed","output_file":"/must/never/be/kept","summary":"Background command \"Echo later\" completed (exit code 0)","duration_ms":3021}'
      say '{"type":"system","subtype":"background_tasks_changed","tasks":[]}'
      init
      say '{"type":"system","subtype":"status","status":"requesting"}'
      text_start; text_end 'It printed later'
      say '{"type":"result","subtype":"success","is_error":false,"result":"It printed later","duration_ms":9,"total_cost_usd":0.75,"origin":{"kind":"task-notification","producer":"session-task","runId":"r1"}}' ;;
    *spend*)
      say '{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt":1798740000,"rateLimitType":"seven_day","overageStatus":"rejected","isUsingOverage":false,"unifiedWindows":{"seven_day":{"utilization":0.39,"resetsAt":1798740000,"status":"allowed"},"five_hour":{"utilization":0.92,"resetsAt":1798710000,"status":"allowed_warning"}},"usageScopes":{"others":{"must-never-be-kept":{"utilization":0.77}}}}}'
      text_start; text_end 'Spent some'
      say '{"type":"result","subtype":"success","is_error":false,"result":"Spent some","duration_ms":4383,"num_turns":2,"total_cost_usd":0.0073,"usage":{"input_tokens":8,"output_tokens":364,"service_tier":"must never be kept"},"modelUsage":{"claude-test-1":{"costUSD":0.0073,"contextWindow":1000000}},"model_usage_since_last_result":{"claude-test-1":{"outputTokens":364,"costUSD":0.0024,"contextWindow":1000000},"claude-test-2":{"costUSD":0.0001}}}' ;;
    *nested*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"a1","name":"Agent","input":{"subagent_type":"general-purpose","description":"Look into it","prompt":"Find out"}}]}}'
      say '{"type":"system","subtype":"task_started","task_id":"k1","tool_use_id":"a1","description":"Look into it","subagent_type":"general-purpose","is_backgrounded":false,"spawn_depth":1,"task_type":"local_agent","prompt":"Find out"}'
      say '{"type":"assistant","parent_tool_use_id":"a1","message":{"content":[{"type":"tool_use","id":"a2","name":"Agent","input":{"subagent_type":"Explore","description":"List the files","prompt":"List what is here"}}]}}'
      say '{"type":"system","subtype":"task_started","task_id":"k2","tool_use_id":"a2","description":"List the files","subagent_type":"Explore","is_backgrounded":false,"spawn_depth":2,"task_type":"local_agent","parent_task_id":"k1","prompt":"List what is here"}'
      say '{"type":"assistant","parent_tool_use_id":"a2","message":{"content":[{"type":"tool_use","id":"t9","name":"Bash","input":{"command":"ls"}}]}}'
      say '{"type":"system","subtype":"task_progress","task_id":"k2","tool_use_id":"a2","description":"Running List directory contents","subagent_type":"Explore","usage":{"total_tokens":10250,"tool_uses":1,"duration_ms":982},"last_tool_name":"Bash"}'
      gate
      say '{"type":"user","parent_tool_use_id":"a2","message":{"content":[{"type":"tool_result","tool_use_id":"t9","content":"a.txt","is_error":false}]}}'
      say '{"type":"system","subtype":"task_notification","task_id":"k2","tool_use_id":"a2","status":"completed","output_file":"/must/never/be/kept","summary":"One file: a.txt","usage":{"total_tokens":10593,"tool_uses":1,"duration_ms":2169}}'
      say '{"type":"user","parent_tool_use_id":"a1","message":{"content":[{"type":"tool_result","tool_use_id":"a2","content":[{"type":"text","text":"[Subagent hand-back] a note to the agent that is not the report. One file: a.txt"}]}]}}'
      say '{"type":"system","subtype":"task_notification","task_id":"k1","tool_use_id":"a1","status":"completed","summary":"There is one file.","usage":{"total_tokens":20000,"tool_uses":1,"duration_ms":5000}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"a1","content":[{"type":"text","text":"[Subagent hand-back] a note. There is one file."}]}]},"tool_use_result":{"status":"completed","agentType":"general-purpose","content":[{"type":"text","text":"There is one file."}],"totalDurationMs":5100,"totalTokens":20100,"totalToolUseCount":2,"usage":{"service_tier":"must never be kept"}}}'
      text_start; text_end 'One file'; ok ;;
    *bypass*)
      say '{"type":"system","subtype":"status","status":null,"permissionMode":"bypassPermissions"}'
      text_start; text_end 'Anything goes'; ok ;;
    *hooks*)
      say '{"type":"system","subtype":"hook_started","hook_event":"SessionStart","hook_name":"SessionStart:startup"}'
      say '{"type":"system","subtype":"hook_response","hook_event":"SessionStart","outcome":"success","exit_code":0,"stderr":"","output":"{\"systemMessage\":\"This session is recorded.\"}\ncontext that must never be kept","stdout":"stdout that must never be kept"}'
      say '{"type":"system","subtype":"informational","content":"UserPromptSubmit says: Be kind.","level":"notice"}'
      text_start; delta 'Hel'; delta 'lo'; text_end 'Hello'; ok ;;
    *edit*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"'"$PWD"'/lib/auth.ts"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"..."}]},"tool_use_result":{"type":"text"}}'
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t2","name":"Edit","input":{"file_path":"'"$PWD"'/lib/auth.ts","old_string":"a","new_string":"b"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t2","content":"updated"}]},"tool_use_result":{"filePath":"'"$PWD"'/lib/auth.ts","structuredPatch":[{"oldStart":7,"oldLines":2,"newStart":7,"newLines":3,"lines":[" one","-two","+three","+four"]}]}}'
      text_start; delta 'Edited'; text_end 'Edited'; ok ;;
    *prints*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"echo hi","description":"Say hi"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"tool_use_id":"t1","type":"tool_result","content":"hi","is_error":false}]},"tool_use_result":{"stdout":"hi","stderr":"","interrupted":false,"isImage":false,"noOutputExpected":false}}'
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"cat nope.txt"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","content":"Exit code 1\ncat: nope.txt: No such file or directory","is_error":true,"tool_use_id":"t2"}]},"tool_use_result":"Error: Exit code 1\ncat: nope.txt: No such file or directory"}'
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t3","name":"Skill","input":{"skill":"review","args":"must never be kept"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t3","content":[{"type":"text","text":"Launching skill: review"}]}]},"tool_use_result":{"success":true,"commandName":"review"}}'
      text_start; delta 'Printed'; text_end 'Printed'; ok ;;
    *longcmd*)
      long=$(i=0; while [ $i -lt 2000 ]; do printf 'echo line %s\\n' "$i"; i=$((i+1)); done)
      say '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"'"$long"'rm -rf build"},"tool_use_id":"t1"}}'
      gate; ok ;;
    *permission*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm install"}}]}}'
      say '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash","input":{"command":"npm install"},"description":"Install the packages","permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"npm install *"}],"behavior":"allow","destination":"localSettings"},{"type":"setMode","mode":"bypassPermissions","destination":"session"},{"type":"setMode","mode":"acceptEdits","destination":"session"}],"blocked_path":"must never be kept","tool_use_id":"t1"}}'
      gate; answer="$gate"
      case "$answer" in
        *'"behavior":"allow"'*'"command":"npm install"'*'"updatedPermissions":[{"behavior":"allow","destination":"session","rules":[{"ruleContent":"npm install *","toolName":"Bash"}],"type":"addRules"}]'*)
          say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"added 1 package","is_error":false}]}}'
          text_start; delta 'Installed, always'; text_end 'Installed, always'; ok ;;
        *'"updatedPermissions"'*)
          say '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"unexpected permission update"}' ;;
        *'"behavior":"allow"'*'"command":"npm install"'*)
          say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"added 1 package","is_error":false}]}}'
          text_start; delta 'Installed'; text_end 'Installed'; ok ;;
        *'"behavior":"deny"'*)
          say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"denied","is_error":true}]},"tool_result_meta":[{"id":"t1","non_execution_kind":"permission-rule","permission_decision":{"decision":"reject","source":"user_reject"}}]}'
          text_start; delta 'Not installed'; text_end 'Not installed'; ok ;;
        *'"subtype":"interrupt"'*)
          say '{"type":"control_cancel_request","request_id":"req-1"}'
          say '{"type":"control_response","response":{"subtype":"success","request_id":"interrupt-1","response":{"still_queued":[]}}}'
          say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"rejected","is_error":true}]},"tool_result_meta":[{"id":"t1","non_execution_kind":"user-rejected"}]}'
          say '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":5}' ;;
        *)
          say '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"unexpected answer"}' ;;
      esac ;;
    *subagent*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"a1","name":"Agent","input":{"subagent_type":"Explore","description":"List the files","prompt":"List what is here"}}]}}'
      say '{"type":"system","subtype":"task_started","tool_use_id":"a1","subagent_type":"Explore"}'
      say '{"type":"assistant","parent_tool_use_id":"a1","message":{"content":[{"type":"text","text":"Looking around"}]}}'
      say '{"type":"assistant","parent_tool_use_id":"a1","message":{"content":[{"type":"tool_use","id":"t9","name":"Bash","input":{"command":"ls"}}]}}'
      say '{"type":"user","parent_tool_use_id":"a1","message":{"content":[{"type":"tool_result","tool_use_id":"t9","content":"a.txt","is_error":false}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"a1","content":[{"type":"text","text":"a.txt"}]}]},"tool_use_result":{"status":"completed","agentType":"Explore"}}'
      text_start; delta 'One file'; text_end 'One file'; ok ;;
    *askwt*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"w1","name":"Bash","input":{"command":"git worktree add ../wt-new -b feat/new"}}]}}'
      say '{"type":"control_request","request_id":"req-1","request":{"subtype":"can_use_tool","tool_name":"Bash","input":{"command":"git worktree add ../wt-new -b feat/new"},"tool_use_id":"w1"}}'
      gate; answer="$gate"
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"w1","content":"Preparing worktree","is_error":false}]}}'
      text_start; delta 'Made it'; text_end 'Made it'; ok ;;
    *enterwt*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"e1","name":"EnterWorktree","input":{"name":"wt-new"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"e1","content":"Created worktree","is_error":false}]}}'
      text_start; delta 'Entered'; text_end 'Entered'; ok ;;
    *lookfor*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"g1","name":"Grep","input":{"pattern":"wt-new"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"g1","content":"no matches","is_error":false}]}}'
      text_start; delta 'Nothing'; text_end 'Nothing'; ok ;;
    *swarm*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"a1","name":"Agent","input":{"subagent_type":"general-purpose","description":"Build it","prompt":"...","isolation":"worktree"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"a1","content":[{"type":"text","text":"built"}]}]},"tool_use_result":{"status":"completed","agentType":"general-purpose"}}'
      text_start; delta 'Sent'; text_end 'Sent'; ok ;;
    *worktree*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"git worktree add ../wt-new -b feat/new"}}]}}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"Preparing worktree","is_error":false}]}}'
      text_start; delta 'Made it'; text_end 'Made it'; ok ;;
    *hang*)
      text_start; delta 'Thinking'
      while IFS= read -r next; do
        case "$next" in
          *'"subtype":"set_model"'*) set_model "$next" ;;
          *'"subtype":"interrupt"'*)
            say '{"type":"control_response","response":{"subtype":"success","request_id":"interrupt-1","response":{"still_queued":[]}}}'
            say '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":7}'
            break ;;
        esac
      done ;;
    *garbage*)
      say 'this is not json'
      say '{"type":"assistant","message":{"content":[{"type":"te'
      say '[1,2,3]'
      say '{"no_type":true}'
      say '{"type":"from_the_future","anything":{"at":"all"}}'
      say '{"type":"assistant"}'
      say '{"type":"user","message":{"content":"plain"}}'
      say '{"type":"stream_event","event":7}'
      say '{"type":"control_request","request_id":"odd-1","request":{"subtype":"something_new"}}'
      say ''
      text_start; delta 'Still here'; text_end 'Still here'; ok ;;
    *fail*)
      say '{"type":"result","subtype":"error_during_execution","is_error":true,"result":"Not signed in. Run the sign-in first.","duration_ms":3}' ;;
    *crash*)
      text_start; delta 'Half an ans'
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"sleep 100","description":"Wait a while"}}]}}'
      printf '%s\n' 'fatal: something broke' >&2
      exit 3 ;;
    *quit*)
      exit 0 ;;
    *bye*)
      text_start; text_end 'Bye'; ok
      exit 0 ;;
    *busy*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"npm test","description":"Run the tests"}}]}}'
      while IFS= read -r next; do
        case "$next" in
          *'"subtype":"interrupt"'*)
            say '{"type":"control_response","response":{"subtype":"success","request_id":"interrupt-1","response":{"still_queued":[]}}}'
            say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"t1","content":"interrupted","is_error":true}]}}'
            say '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":7}'
            break ;;
        esac
      done ;;
    *background*)
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"a1","name":"Agent","input":{"subagent_type":"Explore","description":"Wait a while","prompt":"...","run_in_background":true}}]}}'
      say '{"type":"system","subtype":"task_started","tool_use_id":"a1","subagent_type":"Explore","is_backgrounded":true}'
      say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"a1","content":[{"type":"text","text":"Async agent launched successfully."}]}]},"tool_use_result":{"status":"async_launched","agentId":"x1"}}'
      say '{"type":"assistant","parent_tool_use_id":"a1","message":{"content":[{"type":"tool_use","id":"t9","name":"Bash","input":{"command":"sleep 6; echo finished"}}]}}'
      say '{"type":"system","subtype":"status","status":"requesting"}'
      text_start; text_end 'Started'
      say '{"type":"result","subtype":"success","is_error":false,"result":"Started","duration_ms":12,"total_cost_usd":0.5,"origin":null}'
      gate
      say '{"type":"user","parent_tool_use_id":"a1","message":{"content":[{"type":"tool_result","tool_use_id":"t9","content":"finished","is_error":false}]}}'
      say '{"type":"system","subtype":"task_notification","tool_use_id":"a1","status":"completed","summary":"finished"}'
      init
      say '{"type":"system","subtype":"status","status":"requesting"}'
      text_start; delta 'The agent'
      case "$gate" in
        *'"type":"user"'*) ;;
        *) gate ;;
      esac
      woke='{"type":"result","subtype":"success","is_error":false,"result":"The agent finished","duration_ms":9,"total_cost_usd":0.75,"origin":{"kind":"task-notification","producer":"session-task","runId":"r1"}}'
      case "$gate" in
        *'"subtype":"interrupt"'*)
          say '{"type":"control_response","response":{"subtype":"success","request_id":"interrupt-1","response":{"still_queued":[]}}}'
          say '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":7,"origin":{"kind":"task-notification","producer":"session-task","runId":"r1"}}' ;;
        *'"type":"user"'*)
          text_end 'The agent finished'; say "$woke"
          gate
          init
          say '{"type":"system","subtype":"status","status":"requesting"}'
          text_start; text_end 'Hello'; ok ;;
        *)
          text_end 'The agent finished'; say "$woke" ;;
      esac ;;
    *slowly*)
      say '{"type":"system","subtype":"status","status":"requesting"}'
      say '{"type":"assistant","parent_tool_use_id":null,"message":{"content":[{"type":"tool_use","id":"s1","name":"Bash","input":{"command":"sleep 600"}}]}}'
      holds=''; stopped=''
      while IFS= read -r more; do
        request="${more##*\"request_id\":\"}"; request="${request%%\"*}"
        case "$more" in
          *'"type":"user"'*)
            id="${more##*\"uuid\":\"}"; id="${id%%\"*}"; holds="$holds $id"
            say '{"type":"command_lifecycle","command_uuid":"'"$id"'","state":"queued"}' ;;
          *'"subtype":"cancel_async_message"'*)
            case "$line" in *'slowly to answer'*) late="$more"; continue ;; esac
            id="${more##*\"message_uuid\":\"}"; id="${id%%\"*}"; rest=''; had=''
            for one in $holds; do
              if [ "$one" = "$id" ]; then had=1; else rest="$rest $one"; fi
            done
            holds="$rest"
            if [ -n "$had" ]; then
              say '{"type":"command_lifecycle","command_uuid":"'"$id"'","state":"cancelled"}'
              say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"cancelled":true,"message_uuid":"'"$id"'"}}}'
            else
              say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"cancelled":false}}}'
            fi ;;
          *'"subtype":"interrupt"'*)
            say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"still_queued":[]}}}'
            say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"s1","content":"interrupted","is_error":true}]}}'
            say '{"type":"result","subtype":"error_during_execution","is_error":true,"duration_ms":5}'
            if [ -n "${late:-}" ]; then
              request="${late##*\"request_id\":\"}"; request="${request%%\"*}"
              id="${late##*\"message_uuid\":\"}"; id="${id%%\"*}"; late=''
              say '{"type":"control_response","response":{"subtype":"success","request_id":"'"$request"'","response":{"cancelled":true,"message_uuid":"'"$id"'"}}}'
            fi
            stopped=1; break ;;
          *'"subtype":"get_context_usage"'*) context "$more" ;;
          *'"subtype":"mcp_'*) mcp "$more" ;;
          *'"subtype":"get_settings"'*|*'"subtype":"apply_flag_settings"'*) settings "$more" ;;
          *) break ;;
        esac
      done
      if [ -z "$stopped" ]; then
        say '{"type":"user","parent_tool_use_id":null,"message":{"content":[{"type":"tool_result","tool_use_id":"s1","content":"slept","is_error":false}]}}'
        took=0
        case "$line" in
          *'slowly, then'*)
            text_start; text_end 'Worked'; ok
            for one in $holds; do
              took=$((took + 1))
              say '{"type":"command_lifecycle","command_uuid":"'"$one"'","state":"started"}'
            done
            if [ "$took" -gt 0 ]; then
              say '{"type":"system","subtype":"status","status":"requesting"}'
              text_start; text_end "Then took $took"; ok
            fi ;;
          *)
            for one in $holds; do
              took=$((took + 1))
              say '{"type":"command_lifecycle","command_uuid":"'"$one"'","state":"started"}'
            done
            say '{"type":"system","subtype":"status","status":"requesting"}'
            text_start; text_end "Took $took"; ok ;;
        esac
      fi ;;
    *'"text":"mode"'*)
      text_start; text_end "mode $mode"; ok ;;
    *which*)
      text_start; text_end "$started"; ok ;;
    *'app was closed'*)
      text_start; delta 'Carrying on'; text_end 'Carrying on'; ok ;;
    *)
      text_start; delta 'What?'; text_end 'What?'; ok ;;
  esac
done
"#;
