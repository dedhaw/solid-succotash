//! The GitHub pull request of each worktree's branch, read with the `gh`
//! command-line tool on the daemon's machine.
//!
//! `gh` is asked twice per repository, at the same time: once for the open
//! pull requests with everything a row shows (checks, review, conflicts), and
//! once for the latest pull requests in any state, of which only the merged
//! and closed ones are used. What it answered is kept for a short while per
//! repository; which worktree gets which pull request is worked out from the
//! current worktree list on every call, so a new worktree shows its pull
//! request without waiting for the kept answer to age.
//!
//! Once `gh` has answered for a repository, a call no longer waits for it:
//! the kept answer is returned and, when it is old, `gh` is asked again in
//! the background. The last good answer also stands in for a while when a
//! later lookup fails, so one bad moment on the network does not take the
//! pull requests off the screen. Only a first lookup and `fresh` wait.
//!
//! Nothing here fails a request. When `gh` cannot answer (not installed, not
//! signed in, no GitHub remote, too slow) and there is no good answer to
//! fall back on, the repository comes back with `unavailable` set to the
//! reason.

use std::collections::hash_map::Entry;
use std::collections::HashMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde_json::Value;
use tokio::process::Command;
use workspace_protocol::agents::PullStepChecks;
use workspace_protocol::worktrees::{
    PullChecks, PullRequest, PullReview, PullState, Repo, RepoPulls, WorktreePull,
};

use super::{git, list_entries_within, message, Service};
use crate::Result;

/// What is asked about an open pull request.
const OPEN_FIELDS: &str = "number,title,url,state,isDraft,headRefName,headRefOid,\
isCrossRepository,mergeable,reviewDecision,statusCheckRollup,autoMergeRequest,headRepositoryOwner";

/// What is asked about a merged or closed one: enough to recognise it.
const PAST_FIELDS: &str = "number,title,url,state,isDraft,headRefName,headRefOid,isCrossRepository";

/// How many pull requests each of the two questions returns at most.
const LIMIT: &str = "100";

/// The longest reason shown to the user.
const MAX_REASON_CHARS: usize = 200;

/// Taken out of `gh`'s environment: each can make it print something other
/// than plain JSON, wait for somebody, or ask about another repository.
const REMOVED_ENV: [&str; 12] = [
    // A daemon started from a git hook would inherit these, and gh's own
    // git calls would then look at the wrong repository.
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_COMMON_DIR",
    "GIT_PREFIX",
    // Would point every registered repository at one GitHub repository.
    "GH_REPO",
    // Colours and terminal formatting, even when writing to a pipe.
    "CLICOLOR_FORCE",
    "GH_FORCE_TTY",
    // A pager would be handed the answer.
    "GH_PAGER",
    "PAGER",
    // Logs every request beside the answer.
    "GH_DEBUG",
    "DEBUG",
];

/// How `gh` is run and how long its answers are kept.
#[derive(Debug, Clone)]
pub(super) struct Options {
    /// The program to run. Always `gh` outside tests.
    pub program: OsString,
    /// Arguments placed before `pr list ...`. Empty outside tests, where it
    /// lets a script stand in for `gh` (`/bin/sh <script> pr list ...`).
    pub leading: Vec<OsString>,
    /// `gh` talks to GitHub: a dead connection must not hold a request open.
    pub timeout: Duration,
    /// How long an answer from `gh` is taken as current. After that it is
    /// still returned, and `gh` is asked again in the background.
    pub keep: Duration,
    /// How long after a failure `gh` is left alone. No shorter than
    /// `timeout`, or a host that never answers would be tried on every call.
    pub keep_unavailable: Duration,
    /// How long the last good answer is returned while later lookups fail.
    pub keep_good: Duration,
    /// The limit for the git commands run here (listing the worktrees,
    /// reading the config). Far shorter than git's usual one: a repository
    /// git hangs in must not hold up the pull requests of the others.
    pub git_timeout: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            program: "gh".into(),
            leading: Vec::new(),
            timeout: Duration::from_secs(20),
            keep: Duration::from_secs(30),
            keep_unavailable: Duration::from_secs(30),
            keep_good: Duration::from_secs(600),
            git_timeout: Duration::from_secs(5),
        }
    }
}

/// What `gh` last said about each repository, by repository id.
pub(super) struct Lookup {
    options: Options,
    /// Shared with the lookups running in the background.
    repos: Arc<Mutex<HashMap<String, Arc<Slot>>>>,
}

#[derive(Default)]
struct Slot {
    /// Held while `gh` runs for the repository, so calls that arrive
    /// meanwhile wait for that answer instead of starting `gh` again.
    running: tokio::sync::Mutex<()>,
    kept: Mutex<Kept>,
}

#[derive(Default)]
struct Kept {
    /// The last pull requests `gh` returned, and when.
    good: Option<(Instant, Arc<Vec<Pull>>)>,
    /// When `gh` last finished, and why it failed if it did.
    last: Option<(Instant, Option<String>)>,
    /// A lookup is running in the background, or about to.
    refreshing: bool,
}

/// The pull requests, or why they could not be read.
type Found = std::result::Result<Arc<Vec<Pull>>, String>;

/// A pull request and what ties it to a branch.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Pull {
    /// Name of the branch it would merge, in the repository it comes from.
    head_ref: String,
    /// The commit that branch was at when `gh` answered.
    head_oid: String,
    /// Who owns the repository it comes from. Empty when `gh` did not say
    /// (it is not asked about merged and closed ones, and a deleted fork has
    /// no owner).
    head_owner: String,
    /// It comes from a fork, where the branch name is somebody else's.
    cross_repository: bool,
    pull: PullRequest,
}

impl Kept {
    /// What to answer from what is kept, if anything: the last good answer
    /// while it is not too old, else the reason the last lookup failed.
    fn answer(&self, options: &Options) -> Option<Found> {
        if let Some((at, pulls)) = &self.good {
            if at.elapsed() < options.keep_good {
                return Some(Ok(pulls.clone()));
            }
        }
        match &self.last {
            Some((_, Some(reason))) => Some(Err(reason.clone())),
            _ => None,
        }
    }

    /// Whether it is time to ask `gh` again.
    fn due(&self, options: &Options) -> bool {
        self.last.as_ref().is_none_or(|(at, failed)| {
            at.elapsed()
                >= match failed {
                    Some(_) => options.keep_unavailable,
                    None => options.keep,
                }
        })
    }
}

impl Slot {
    fn kept(&self) -> MutexGuard<'_, Kept> {
        self.kept
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }
}

fn lock(repos: &Mutex<HashMap<String, Arc<Slot>>>) -> MutexGuard<'_, HashMap<String, Arc<Slot>>> {
    repos
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// Drops what a lookup kept if the repository was removed while it ran:
/// `forget` came before there was anything to forget.
fn drop_if_removed(
    repos: &Mutex<HashMap<String, Arc<Slot>>>,
    repo: &str,
    slot: &Arc<Slot>,
    registered: impl Fn() -> bool,
) {
    if registered() {
        return;
    }
    if let Entry::Occupied(entry) = lock(repos).entry(repo.to_string()) {
        if Arc::ptr_eq(entry.get(), slot) {
            entry.remove();
        }
    }
}

impl Lookup {
    pub(super) fn options(&self) -> &Options {
        &self.options
    }

    pub(super) fn new(options: Options) -> Self {
        Self {
            options,
            repos: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    /// Drops what is kept about a repository that was removed.
    pub(super) fn forget(&self, repo: &str) {
        lock(&self.repos).remove(repo);
    }

    /// How many repositories something is kept about.
    #[cfg(test)]
    pub(super) fn kept(&self) -> usize {
        lock(&self.repos).len()
    }

    /// Waits until no lookup is running in the background.
    #[cfg(test)]
    pub(super) async fn idle(&self) {
        loop {
            let slots: Vec<Arc<Slot>> = lock(&self.repos).values().cloned().collect();
            if !slots.iter().any(|slot| slot.kept().refreshing) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(2)).await;
        }
    }

    /// The repository's pull requests.
    ///
    /// Waits for `gh` only when nothing good is kept, or when `fresh`: that
    /// refuses an answer from before `asked`, but accepts one that a lookup
    /// already running then brings back. Otherwise the kept answer is
    /// returned at once, and when it is old `gh` is asked in the background
    /// (once at a time per repository) for the calls that follow.
    ///
    /// `registered` says whether the repository still is: what was kept is
    /// dropped if it was removed while `gh` ran.
    async fn pulls(
        &self,
        repo: &Repo,
        fresh: bool,
        asked: Instant,
        registered: impl Fn() -> bool + Send + 'static,
    ) -> Found {
        let slot = lock(&self.repos)
            .entry(repo.id.clone())
            .or_default()
            .clone();
        let dir = PathBuf::from(&repo.path);
        if !fresh {
            let mut kept = slot.kept();
            match kept.answer(&self.options) {
                Some(found) if !kept.due(&self.options) => return found,
                Some(Ok(pulls)) => {
                    if !kept.refreshing {
                        kept.refreshing = true;
                        let (options, repos) = (self.options.clone(), self.repos.clone());
                        let (slot, id) = (slot.clone(), repo.id.clone());
                        tokio::spawn(async move {
                            // Kept in the slot, for the calls that follow.
                            let _ = refresh(&options, &slot, &dir, None).await;
                            drop_if_removed(&repos, &id, &slot, registered);
                            slot.kept().refreshing = false;
                        });
                    }
                    return Ok(pulls);
                }
                // Nothing good to show: worth waiting for.
                _ => {}
            }
        }
        let found = refresh(&self.options, &slot, &dir, fresh.then_some(asked)).await;
        drop_if_removed(&self.repos, &repo.id, &slot, registered);
        found
    }
}

/// Asks `gh` and keeps what it said, unless a lookup that finished while
/// this one waited its turn already did: one that ended after `newer_than`
/// when that is given, else one recent enough to be current.
///
/// Returns what there is to answer afterwards, which is the last good answer
/// when `gh` failed and that one is not too old.
async fn refresh(options: &Options, slot: &Slot, dir: &Path, newer_than: Option<Instant>) -> Found {
    let _running = slot.running.lock().await;
    {
        let kept = slot.kept();
        let done = match newer_than {
            Some(asked) => kept.last.as_ref().is_some_and(|(at, _)| *at >= asked),
            None => !kept.due(options),
        };
        if let (true, Some(found)) = (done, kept.answer(options)) {
            return found;
        }
    }
    let found = fetch(options, dir).await.map(Arc::new);
    let at = Instant::now();
    let mut kept = slot.kept();
    match &found {
        Ok(pulls) => {
            kept.good = Some((at, pulls.clone()));
            kept.last = Some((at, None));
        }
        Err(reason) => kept.last = Some((at, Some(reason.clone()))),
    }
    kept.answer(options).unwrap_or(found)
}

impl Service {
    /// The pull request of each worktree's branch, for one repository or for
    /// every registered one. A worktree without one is left out.
    ///
    /// Fails only for an unknown repository id. A repository whose pull
    /// requests cannot be looked up comes back with `unavailable` set, so
    /// one that is not on GitHub cannot hide the others.
    ///
    /// Answers from `gh` are reused for a short while, and an older one is
    /// returned while `gh` is asked again behind it; `fresh` waits for an
    /// answer newer than this call.
    pub async fn pulls(&self, repo: Option<&str>, fresh: bool) -> Result<Vec<RepoPulls>> {
        // Before anything else, so `fresh` means newer than the call itself
        // and calls that arrive together share one lookup.
        let asked = Instant::now();
        let repos = match repo {
            Some(id) => vec![self.repo(id)?],
            None => self.repos(),
        };
        Ok(join_all(repos.iter().map(|repo| self.pulls_of(repo, fresh, asked))).await)
    }

    /// The number of a pull request and how its checks stand, `None` when it
    /// has none. `pull` is its number or the address of its page; without
    /// it, it is the one of the branch checked out in `dir`. The error says
    /// why it could not be read. Nothing is kept: whoever asks decides how
    /// often.
    pub async fn pull_checks(
        &self,
        dir: &Path,
        pull: Option<&str>,
    ) -> std::result::Result<(u64, Option<PullStepChecks>), String> {
        let mut args = vec!["pr", "view"];
        args.extend(pull);
        args.extend(["--json", "number,statusCheckRollup"]);
        let answer: Value =
            serde_json::from_str(run(&self.pulls.options, dir, &args).await?.trim())
                .map_err(|_| "gh printed something other than a pull request".to_string())?;
        let number = answer["number"]
            .as_u64()
            .ok_or("gh printed a pull request without a number")?;
        Ok((number, count(&answer["statusCheckRollup"])))
    }

    pub(super) async fn pulls_of(&self, repo: &Repo, fresh: bool, asked: Instant) -> RepoPulls {
        let answer = |pulls, unavailable| RepoPulls {
            repo: repo.id.clone(),
            pulls,
            unavailable,
        };
        let dir = Path::new(&repo.path);
        let limit = self.pulls.options.git_timeout;
        let entries = match list_entries_within(dir, limit).await {
            Ok(entries) => entries,
            Err(error) => return answer(Vec::new(), Some(message(error))),
        };
        // Only a worktree on a branch can have a pull request.
        let on_branch: Vec<_> = entries
            .into_iter()
            .filter(|entry| !entry.bare && !entry.detached && !entry.prunable)
            .filter_map(|entry| Some((entry.path, entry.branch?, entry.head)))
            .collect();
        if on_branch.is_empty() {
            return answer(Vec::new(), None);
        }
        let registered = {
            let (inner, id) = (self.inner.clone(), repo.id.clone());
            move || inner.lock().iter().any(|repo| repo.id == id)
        };
        let (found, config) = tokio::join!(
            self.pulls.pulls(repo, fresh, asked, registered),
            Config::read(dir, limit),
        );
        match found {
            Ok(pulls) => answer(
                on_branch
                    .into_iter()
                    .filter_map(|(path, branch, head)| {
                        let pushes = config.pushes(&branch);
                        let pull = pick(&pulls, &branch, head.as_deref(), &pushes)?.clone();
                        Some(WorktreePull { path, branch, pull })
                    })
                    .collect(),
                None,
            ),
            Err(reason) => answer(Vec::new(), Some(reason)),
        }
    }
}

/// The `branch.*` and `remote.*` settings of a repository's git config: where
/// each branch pushes.
#[derive(Debug, Default)]
struct Config(HashMap<String, String>);

/// Where a local branch's commits go, as far as its config says.
#[derive(Debug, Default, PartialEq, Eq)]
struct Pushes {
    /// The pull request it was checked out from (`refs/pull/<n>/head`).
    number: Option<u64>,
    /// Owner and branch name of each place it may be pushed to.
    heads: Vec<(String, String)>,
}

impl Config {
    /// One `git config` call. A repository whose config cannot be read has
    /// none: the branches are then matched by name and commit alone.
    async fn read(dir: &Path, limit: Duration) -> Self {
        let args = ["config", "-z", "--get-regexp", r"^(branch|remote)\."];
        match git::output_within(dir, args, limit).await {
            Ok(output) => Self::parse(&output.stdout),
            Err(_) => Self::default(),
        }
    }

    /// `-z` output: `<key>\n<value>\0` for each setting. Git prints the key
    /// with its section and variable in lower case and the name between
    /// them (the branch, the remote) as written.
    fn parse(text: &str) -> Self {
        Self(
            text.split('\0')
                .filter_map(|setting| setting.split_once('\n'))
                .map(|(key, value)| (key.to_string(), value.to_string()))
                .collect(),
        )
    }

    /// Follows what git and `gh pr checkout` write down for a branch:
    ///
    /// - `merge = refs/pull/<n>/head`: checked out from that pull request.
    /// - It is pushed under its own name to `pushRemote`, else to `remote`.
    /// - When both name the same place, it was set up to push to the branch
    ///   `merge` names there, which may be called something else (what
    ///   `gh pr checkout` does for a fork's pull request).
    ///
    /// `merge` alone is not followed: a branch started from `origin/main`
    /// tracks it without being a pull request from `main`. A remote is a
    /// name with a `remote.<name>.url`, or an address itself.
    fn pushes(&self, branch: &str) -> Pushes {
        let get = |name: &str| {
            let value = self.0.get(&format!("branch.{branch}.{name}"))?;
            (!value.is_empty()).then_some(value.as_str())
        };
        let owner = |remote: &str| {
            let url = self.0.get(&format!("remote.{remote}.url"));
            owner_of(url.map_or(remote, String::as_str))
        };
        let (push, remote, merge) = (get("pushremote"), get("remote"), get("merge"));

        let mut pushes = Pushes {
            number: merge
                .and_then(|merge| merge.strip_prefix("refs/pull/")?.strip_suffix("/head"))
                .and_then(|number| number.parse().ok()),
            heads: Vec::new(),
        };
        let Some(owner) = push.or(remote).and_then(owner) else {
            return pushes;
        };
        if let (true, Some(name)) = (
            push.is_some() && push == remote,
            merge.and_then(|merge| merge.strip_prefix("refs/heads/")),
        ) {
            pushes.heads.push((owner.clone(), name.to_string()));
        }
        pushes.heads.push((owner, branch.to_string()));
        pushes
    }
}

/// The owner in a remote's address, for the two shapes GitHub's take:
/// `https://host/owner/repo.git` (any scheme but `file`) and
/// `git@host:owner/repo.git`. None for a path on this machine.
fn owner_of(url: &str) -> Option<String> {
    let path = match url.split_once("://") {
        Some(("file", _)) => return None,
        Some((_, rest)) => rest.split_once('/')?.1,
        None => {
            let (host, path) = url.split_once(':')?;
            if host.is_empty() || host.contains(['/', '\\']) {
                return None;
            }
            path
        }
    };
    let (owner, repo) = path.trim_matches('/').rsplit_once('/')?;
    let owner = owner.rsplit('/').next().unwrap_or_default();
    (!owner.is_empty() && !repo.is_empty()).then(|| owner.to_string())
}

/// The pull request to show for a worktree on `branch` at commit `head`,
/// which its config says is pushed to `pushes`.
///
/// 1. An open pull request from that branch of this repository.
/// 2. An open one the branch's config points at: by number, or from the
///    owner and branch it pushes to (see [`Config::pushes`]). This is what
///    finds a fork's pull request once commits were added locally.
/// 3. An open one from a fork whose head is exactly this commit (the local
///    branch name of a checked-out fork pull request is anybody's guess).
/// 4. A merged or closed one whose head is exactly this commit, from that
///    branch or from a fork. Once the branch moves on, the old pull request
///    no longer describes it and nothing is shown.
///
/// Within a rule the highest number (the newest) wins, except that in the
/// last a merged pull request beats a closed one.
fn pick<'a>(
    pulls: &'a [Pull],
    branch: &str,
    head: Option<&str>,
    pushes: &Pushes,
) -> Option<&'a PullRequest> {
    let open = |pull: &&Pull| pull.pull.state == PullState::Open;
    let at_head = |pull: &&Pull| head.is_some_and(|head| !head.is_empty() && pull.head_oid == head);
    let pushed = |pull: &&Pull| {
        pushes.number == Some(pull.pull.number)
            || pushes.heads.iter().any(|(owner, name)| {
                pull.head_owner.eq_ignore_ascii_case(owner) && pull.head_ref == *name
            })
    };
    let newest = |pull: &&Pull| pull.pull.number;

    pulls
        .iter()
        .filter(open)
        .filter(|pull| !pull.cross_repository && pull.head_ref == branch)
        .max_by_key(newest)
        .or_else(|| pulls.iter().filter(open).filter(pushed).max_by_key(newest))
        .or_else(|| {
            pulls
                .iter()
                .filter(open)
                .filter(|pull| pull.cross_repository)
                .filter(at_head)
                .max_by_key(newest)
        })
        .or_else(|| {
            pulls
                .iter()
                .filter(|pull| !open(pull))
                .filter(|pull| pull.cross_repository || pull.head_ref == branch)
                .filter(at_head)
                .max_by_key(|pull| (pull.pull.state == PullState::Merged, pull.pull.number))
        })
        .map(|pull| &pull.pull)
}

/// Asks `gh` both questions at once and joins the answers: the open pull
/// requests in full, then the merged and closed ones.
async fn fetch(options: &Options, dir: &Path) -> std::result::Result<Vec<Pull>, String> {
    let (open, past) = (
        list_args("open", OPEN_FIELDS),
        list_args("all", PAST_FIELDS),
    );
    let (open, past) = tokio::join!(run(options, dir, &open), run(options, dir, &past));
    let mut pulls = parse(&open?)?;
    pulls.retain(|pull| pull.pull.state == PullState::Open);
    // The second answer lists the open ones too, with less detail.
    pulls.extend(
        parse(&past?)?
            .into_iter()
            .filter(|pull| pull.pull.state != PullState::Open),
    );
    Ok(pulls)
}

/// The arguments of `gh pr list --state <state> --limit 100 --json <fields>`.
fn list_args<'a>(state: &'a str, fields: &'a str) -> [&'a str; 8] {
    [
        "pr", "list", "--state", state, "--limit", LIMIT, "--json", fields,
    ]
}

/// `gh <args>` in `dir`, set up to run unattended and print nothing but what
/// it was asked for.
pub(super) fn command(options: &Options, dir: &Path, args: &[&str]) -> Command {
    let mut command = Command::new(&options.program);
    command
        .args(&options.leading)
        .args(args)
        .current_dir(dir)
        // The Mac app is started with a minimal PATH; gh is usually installed
        // where a shell would find it (Homebrew), and it needs git as well.
        .env(
            "PATH",
            crate::path::search_path(std::env::var_os("PATH"), dirs::home_dir()),
        )
        // Never wait for an answer, and print nothing but the JSON.
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    for name in REMOVED_ENV {
        command.env_remove(name);
    }
    command
}

/// Runs that command. Its stdout, or the reason there is none.
pub(super) async fn run(
    options: &Options,
    dir: &Path,
    args: &[&str],
) -> std::result::Result<String, String> {
    let mut command = command(options, dir, args);
    let child = crate::process::spawn(&mut command).map_err(|error| not_started(&error, dir))?;
    // Dropping the wait on a timeout stops gh (`kill_on_drop`).
    let finished = tokio::time::timeout(options.timeout, child.wait_with_output())
        .await
        .map_err(|_| "gh did not answer in time".to_string())?
        .map_err(|error| format!("could not run gh: {error}"))?;
    if finished.status.success() {
        Ok(String::from_utf8_lossy(&finished.stdout).into_owned())
    } else {
        Err(reason(
            &String::from_utf8_lossy(&finished.stderr),
            finished.status.code(),
        ))
    }
}

/// Why `gh` could not be started, as one line for the user.
pub(super) fn not_started(error: &std::io::Error, dir: &Path) -> String {
    if error.kind() != std::io::ErrorKind::NotFound {
        format!("could not run gh: {error}")
    } else if dir.is_dir() {
        "gh is not installed".to_string()
    } else {
        // A missing working directory is reported the same way as a
        // missing program.
        format!("{} is not a directory", dir.display())
    }
}

/// Why `gh` failed, as one line for the user, from what it printed.
pub(super) fn reason(stderr: &str, code: Option<i32>) -> String {
    if stderr.contains("no git remotes found") {
        return "the repository has no git remote".into();
    }
    if stderr.contains("known GitHub host") {
        return "none of the repository's remotes is on a GitHub host gh is signed in to".into();
    }
    if stderr.contains("gh auth login") {
        return "gh is not signed in to GitHub (run `gh auth login` on the daemon's machine)"
            .into();
    }
    let line = stderr
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .unwrap_or_default();
    if line.is_empty() {
        return match code {
            Some(code) => format!("gh failed with exit code {code}"),
            None => "gh was stopped before it answered".into(),
        };
    }
    if line.chars().count() > MAX_REASON_CHARS {
        let cut: String = line.chars().take(MAX_REASON_CHARS).collect();
        format!("{}...", cut.trim_end())
    } else {
        line.to_string()
    }
}

/// Reads what `gh pr list --json` printed.
///
/// Lenient on purpose, so another version of gh does not break everything:
/// unknown fields are ignored, a missing or oddly typed optional field gets
/// its default, and an entry without a number, a head branch or a state this
/// code knows is skipped.
fn parse(text: &str) -> std::result::Result<Vec<Pull>, String> {
    let entries: Vec<Value> = serde_json::from_str(text.trim())
        .map_err(|_| "gh printed something other than a list of pull requests".to_string())?;
    Ok(entries.iter().filter_map(parse_one).collect())
}

fn parse_one(entry: &Value) -> Option<Pull> {
    let text = |key: &str| entry.get(key).and_then(Value::as_str).unwrap_or_default();
    let flag = |key: &str| entry.get(key).and_then(Value::as_bool).unwrap_or_default();

    let state = match text("state").to_ascii_uppercase().as_str() {
        "OPEN" => PullState::Open,
        "MERGED" => PullState::Merged,
        "CLOSED" => PullState::Closed,
        _ => return None,
    };
    let head_ref = text("headRefName");
    if head_ref.is_empty() {
        return None;
    }
    Some(Pull {
        head_ref: head_ref.to_string(),
        head_oid: text("headRefOid").to_string(),
        head_owner: entry
            .get("headRepositoryOwner")
            .and_then(|owner| owner.get("login"))
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string(),
        cross_repository: flag("isCrossRepository"),
        pull: PullRequest {
            number: entry.get("number")?.as_u64()?,
            title: text("title").to_string(),
            url: text("url").to_string(),
            state,
            draft: flag("isDraft"),
            checks: checks(entry.get("statusCheckRollup")),
            auto_merge: entry
                .get("autoMergeRequest")
                .is_some_and(|request| !request.is_null()),
            conflicts: text("mergeable").eq_ignore_ascii_case("CONFLICTING"),
            review: match text("reviewDecision").to_ascii_uppercase().as_str() {
                "APPROVED" => Some(PullReview::Approved),
                "CHANGES_REQUESTED" => Some(PullReview::ChangesRequested),
                "REVIEW_REQUIRED" => Some(PullReview::ReviewRequired),
                _ => None,
            },
        },
    })
}

/// One answer for all the checks of a pull request's head commit.
///
/// The list mixes two kinds. A check run (GitHub Actions and other apps) has
/// a `status`, and a `conclusion` once it completed. A status context (the
/// older commit status API) has only a `state`.
///
/// A check that was skipped or ended neutral says nothing either way: it
/// does not fail the pull request, and it does not make it `passing` when no
/// other check passed.
fn checks(rollup: Option<&Value>) -> PullChecks {
    let Some(items) = rollup.and_then(Value::as_array) else {
        return PullChecks::None;
    };
    let (mut pending, mut passed) = (false, false);
    for item in latest(items) {
        match outcome(item) {
            Outcome::Failed => return PullChecks::Failing,
            Outcome::Running => pending = true,
            Outcome::Passed => passed = true,
            Outcome::Neither => {}
        }
    }
    if pending {
        PullChecks::Pending
    } else if passed {
        PullChecks::Passing
    } else {
        PullChecks::None
    }
}

/// The checks of a pull request's head commit, counted as `gh pr checks` lists
/// them: a skipped one is one of them, and done. `None` when there are none.
fn count(rollup: &Value) -> Option<PullStepChecks> {
    let items = latest(rollup.as_array()?);
    let of = |wanted: Outcome| items.iter().filter(|item| outcome(item) == wanted).count() as u32;
    (!items.is_empty()).then(|| PullStepChecks {
        total: items.len() as u32,
        pending: of(Outcome::Running),
        failed: of(Outcome::Failed),
    })
}

/// How one entry of the checks list stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Outcome {
    Running,
    Passed,
    Failed,
    /// Skipped, neutral, or something this code does not know.
    Neither,
}

pub(super) fn outcome(item: &Value) -> Outcome {
    let text = |key: &str| field(item, key).to_ascii_uppercase();
    if is_context(item) {
        return match text("state").as_str() {
            "FAILURE" | "ERROR" => Outcome::Failed,
            "PENDING" | "EXPECTED" => Outcome::Running,
            "SUCCESS" => Outcome::Passed,
            _ => Outcome::Neither,
        };
    }
    if text("status") != "COMPLETED" {
        return Outcome::Running;
    }
    match text("conclusion").as_str() {
        "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE" => {
            Outcome::Failed
        }
        "SKIPPED" | "NEUTRAL" => Outcome::Neither,
        _ => Outcome::Passed,
    }
}

pub(super) fn field<'a>(item: &'a Value, key: &str) -> &'a str {
    item.get(key).and_then(Value::as_str).unwrap_or_default()
}

/// Whether an entry of the checks list is a status context rather than a
/// check run. Told apart by their fields when `gh` does not say.
pub(super) fn is_context(item: &Value) -> bool {
    match item.get("__typename").and_then(Value::as_str) {
        Some(kind) => kind == "StatusContext",
        None => item.get("state").is_some() && item.get("status").is_none(),
    }
}

/// The checks list with only the newest entry for each check.
///
/// GitHub lists every run: after a workflow is run again, the cancelled or
/// failed entries of the earlier run stay beside the new ones, and counting
/// them would call a green pull request failing. A check run is the same
/// check when workflow and name match, a status context when its `context`
/// does; the one that started last is kept, or the one later in the list
/// when that cannot be told. `gh pr checks` does the same. An entry with no
/// name at all is always kept.
pub(super) fn latest(items: &[Value]) -> Vec<&Value> {
    // A run that has not started yet has no time, which gh prints as year 1.
    fn started(item: &Value) -> Option<&str> {
        Some(field(item, "startedAt")).filter(|at| !at.is_empty() && !at.starts_with("0001-"))
    }
    let mut kept: Vec<&Value> = Vec::new();
    let mut places: HashMap<(bool, &str, &str), usize> = HashMap::new();
    for item in items {
        let key = if is_context(item) {
            (true, field(item, "context"), "")
        } else {
            (false, field(item, "workflowName"), field(item, "name"))
        };
        if key.1.is_empty() && key.2.is_empty() {
            kept.push(item);
            continue;
        }
        match places.entry(key) {
            Entry::Vacant(place) => {
                place.insert(kept.len());
                kept.push(item);
            }
            Entry::Occupied(place) => {
                let before = &mut kept[*place.get()];
                // Times are all UTC in one format, so they sort as text.
                let older =
                    matches!((started(before), started(item)), (Some(old), Some(new)) if new < old);
                if !older {
                    *before = item;
                }
            }
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `gh pr list --state open --json <OPEN_FIELDS>` from gh 2.108, for a
    /// pull request of this project. Checks are cut to three; the state,
    /// `mergeable`, `reviewDecision` and `autoMergeRequest` values were
    /// edited to cover more than one real answer did, and the owner's id is
    /// made up.
    const OPEN: &str = r#"[
      {"autoMergeRequest":{"authorEmail":null,"commitBody":null,"commitHeadline":null,"mergeMethod":"MERGE","enabledAt":"2026-12-31T06:33:00Z","enabledBy":{"login":"someone"}},
       "headRefName":"chore/run-local-watch","headRefOid":"7f7487ede2f47cbadb07fe9362fd9b328451f4f8",
       "headRepositoryOwner":{"id":"MDQ6VXNlcjE=","login":"dedhaw"},
       "isCrossRepository":false,"isDraft":false,"mergeable":"MERGEABLE","number":108,"reviewDecision":"",
       "state":"OPEN",
       "statusCheckRollup":[
         {"__typename":"CheckRun","completedAt":"2026-12-31T06:33:55Z","conclusion":"SUCCESS","detailsUrl":"https://github.com/dedhaw/solid-succotash/actions/runs/52916673419/job/163826743431","name":"What changed","startedAt":"2026-12-31T06:33:45Z","status":"COMPLETED","workflowName":"CI"},
         {"__typename":"CheckRun","completedAt":"2026-12-31T06:33:39Z","conclusion":"SKIPPED","detailsUrl":"https://github.com/dedhaw/solid-succotash/actions/runs/52916673419/job/163826746056","name":"Desktop shell (macOS)","startedAt":"2026-12-31T06:33:40Z","status":"COMPLETED","workflowName":"CI"},
         {"__typename":"CheckRun","completedAt":"2026-12-31T06:35:04Z","conclusion":"SUCCESS","detailsUrl":"https://github.com/dedhaw/solid-succotash/actions/runs/52916673419/job/163826852425","name":"Rust","startedAt":"2026-12-31T06:34:02Z","status":"COMPLETED","workflowName":"CI"}],
       "title":"make run-local-rerun: restart the app when main gets new commits",
       "url":"https://github.com/dedhaw/solid-succotash/pull/108"},
      {"autoMergeRequest":null,"headRefName":"feat/temp-workspace","headRefOid":"40ac2d262bb81ffe92631ef695824209d0e5c10c",
       "isCrossRepository":false,"isDraft":true,"mergeable":"CONFLICTING","number":107,"reviewDecision":"CHANGES_REQUESTED",
       "state":"OPEN","statusCheckRollup":[],
       "title":"Workspaces: a \"+\" that adds a workspace with no name and no worktree",
       "url":"https://github.com/dedhaw/solid-succotash/pull/107"}
    ]"#;

    /// `gh pr list --state all --json <PAST_FIELDS>`, unedited.
    const PAST: &str = r#"[{"headRefName":"feat/model-selector","headRefOid":"31d4a33933a37809732666abc29a1da5fd6acda4","isCrossRepository":false,"isDraft":false,"number":106,"state":"MERGED","title":"Model selector: pick a model, in sections per CLI","url":"https://github.com/dedhaw/solid-succotash/pull/106"},{"headRefName":"feat/agent-rich-output","headRefOid":"7d9cedf25d3357e35bd21c59e11d592eb6fafd9b","isCrossRepository":false,"isDraft":false,"number":105,"state":"MERGED","title":"Agent chat: hook notices, safe HTML and richer markdown","url":"https://github.com/dedhaw/solid-succotash/pull/105"}]"#;

    #[test]
    fn an_open_pull_request_is_read_with_its_checks_review_and_merge_state() {
        let pulls = parse(OPEN).unwrap();
        assert_eq!(pulls.len(), 2);

        let first = &pulls[0];
        assert_eq!(first.head_ref, "chore/run-local-watch");
        assert_eq!(first.head_oid, "7f7487ede2f47cbadb07fe9362fd9b328451f4f8");
        assert_eq!(first.head_owner, "dedhaw");
        assert!(!first.cross_repository);
        assert_eq!(
            first.pull,
            PullRequest {
                number: 108,
                title: "make run-local-rerun: restart the app when main gets new commits".into(),
                url: "https://github.com/dedhaw/solid-succotash/pull/108".into(),
                state: PullState::Open,
                draft: false,
                checks: PullChecks::Passing,
                auto_merge: true,
                conflicts: false,
                review: None,
            }
        );

        let second = &pulls[1].pull;
        assert!(second.draft && second.conflicts && !second.auto_merge);
        assert_eq!(second.checks, PullChecks::None);
        assert_eq!(second.review, Some(PullReview::ChangesRequested));
    }

    #[test]
    fn a_merged_pull_request_is_read_without_the_fields_that_were_not_asked_for() {
        let pulls = parse(PAST).unwrap();
        assert_eq!(pulls.len(), 2);
        let pull = &pulls[0].pull;
        assert_eq!((pull.number, pull.state), (106, PullState::Merged));
        assert_eq!(pull.checks, PullChecks::None);
        assert_eq!(pull.review, None);
        assert!(!pull.auto_merge && !pull.conflicts && !pull.draft);
    }

    #[test]
    fn parsing_survives_missing_odd_and_unknown_fields_and_skips_unusable_entries() {
        let pulls = parse(
            r#"[
              {"number":1,"state":"open","headRefName":"a","somethingNew":{"x":1},
               "title":null,"isDraft":"yes","statusCheckRollup":null,"reviewDecision":null},
              {"number":2,"state":"OPEN"},
              {"state":"OPEN","headRefName":"b"},
              {"number":4,"state":"LOCKED","headRefName":"c"},
              "not an object"
            ]"#,
        )
        .unwrap();
        assert_eq!(pulls.len(), 1, "{pulls:?}");
        assert_eq!(pulls[0].pull.number, 1);
        assert_eq!(pulls[0].pull.title, "");
        assert_eq!(pulls[0].head_oid, "");
        assert_eq!(pulls[0].head_owner, "");
        assert!(!pulls[0].pull.draft);

        // A fork that was deleted has no owner.
        let orphan =
            parse(r#"[{"number":1,"state":"OPEN","headRefName":"a","headRepositoryOwner":null}]"#);
        assert_eq!(orphan.unwrap()[0].head_owner, "");

        assert_eq!(parse("[]\n").unwrap(), Vec::new());
        assert!(parse("").is_err());
        assert!(parse("{}").is_err());
        assert!(parse("Welcome to GitHub CLI!").is_err());
    }

    fn rollup(items: &str) -> PullChecks {
        checks(Some(&serde_json::from_str(items).unwrap()))
    }

    #[test]
    fn checks_are_failing_before_pending_before_passing() {
        assert_eq!(checks(None), PullChecks::None);
        assert_eq!(checks(Some(&Value::Null)), PullChecks::None);
        assert_eq!(rollup("[]"), PullChecks::None);

        let passed = r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SUCCESS"}"#;
        let skipped = r#"{"__typename":"CheckRun","status":"COMPLETED","conclusion":"SKIPPED"}"#;
        let running = r#"{"__typename":"CheckRun","status":"IN_PROGRESS","conclusion":""}"#;
        let queued = r#"{"__typename":"CheckRun","status":"QUEUED","conclusion":""}"#;
        assert_eq!(
            rollup(&format!("[{passed},{skipped}]")),
            PullChecks::Passing
        );
        assert_eq!(
            rollup(&format!("[{passed},{running}]")),
            PullChecks::Pending
        );
        assert_eq!(rollup(&format!("[{queued}]")), PullChecks::Pending);

        for conclusion in [
            "FAILURE",
            "TIMED_OUT",
            "CANCELLED",
            "ACTION_REQUIRED",
            "STARTUP_FAILURE",
        ] {
            let failed = format!(
                r#"{{"__typename":"CheckRun","status":"COMPLETED","conclusion":"{conclusion}"}}"#
            );
            assert_eq!(
                rollup(&format!("[{passed},{running},{failed}]")),
                PullChecks::Failing,
                "{conclusion}"
            );
        }
    }

    #[test]
    fn commit_statuses_count_as_checks_too() {
        let context = |state: &str| {
            format!(
                r#"{{"__typename":"StatusContext","context":"ci/build","state":"{state}","targetUrl":""}}"#
            )
        };
        assert_eq!(
            rollup(&format!("[{}]", context("SUCCESS"))),
            PullChecks::Passing
        );
        for state in ["PENDING", "EXPECTED"] {
            assert_eq!(
                rollup(&format!("[{},{}]", context("SUCCESS"), context(state))),
                PullChecks::Pending
            );
        }
        for state in ["FAILURE", "ERROR"] {
            assert_eq!(
                rollup(&format!("[{},{}]", context("PENDING"), context(state))),
                PullChecks::Failing
            );
        }
        // A state this code does not know says nothing either way.
        assert_eq!(
            rollup(&format!("[{}]", context("SOMETHING_NEW"))),
            PullChecks::None
        );
        assert_eq!(
            rollup(&format!(
                "[{},{}]",
                context("SOMETHING_NEW"),
                context("SUCCESS")
            )),
            PullChecks::Passing
        );
        // Told apart by their fields when gh does not say which kind it is.
        assert_eq!(rollup(r#"[{"state":"FAILURE"}]"#), PullChecks::Failing);
        assert_eq!(rollup(r#"[{"status":"QUEUED"}]"#), PullChecks::Pending);
    }

    fn pull(number: u64, state: PullState, head_ref: &str, head_oid: &str, fork: bool) -> Pull {
        Pull {
            head_ref: head_ref.into(),
            head_oid: head_oid.into(),
            head_owner: String::new(),
            cross_repository: fork,
            pull: PullRequest {
                number,
                title: String::new(),
                url: String::new(),
                state,
                draft: false,
                checks: PullChecks::None,
                auto_merge: false,
                conflicts: false,
                review: None,
            },
        }
    }

    fn picked(pulls: &[Pull], branch: &str, head: Option<&str>) -> Option<u64> {
        pick(pulls, branch, head, &Pushes::default()).map(|pull| pull.number)
    }

    #[test]
    fn an_open_pull_request_from_the_branch_wins_whatever_commit_it_is_at() {
        use PullState::*;
        let pulls = [
            pull(9, Merged, "feat", "aaa", false),
            pull(3, Open, "feat", "old", false),
            pull(5, Open, "feat", "older", false),
            pull(7, Open, "other", "aaa", false),
            pull(8, Open, "feat", "aaa", true),
        ];
        assert_eq!(picked(&pulls, "feat", Some("aaa")), Some(5));
        assert_eq!(picked(&pulls, "feat", None), Some(5));
        assert_eq!(picked(&pulls, "nothing", Some("zzz")), None);
    }

    #[test]
    fn an_open_pull_request_from_a_fork_needs_the_same_commit() {
        use PullState::*;
        let pulls = [
            pull(4, Open, "main", "fork-head", true),
            pull(2, Merged, "pr-4", "fork-head", false),
        ];
        // The fork's branch is called `main`, which says nothing here.
        assert_eq!(picked(&pulls, "main", Some("ours")), None);
        assert_eq!(picked(&pulls, "pr-4", Some("fork-head")), Some(4));
        assert_eq!(picked(&pulls, "anything", Some("fork-head")), Some(4));
        assert_eq!(picked(&pulls, "anything", None), None);
    }

    #[test]
    fn a_merged_or_closed_pull_request_shows_only_until_the_branch_moves() {
        use PullState::*;
        let pulls = [
            pull(1, Closed, "feat", "aaa", false),
            pull(2, Merged, "feat", "aaa", false),
            pull(3, Closed, "feat", "aaa", false),
            pull(4, Merged, "feat", "bbb", false),
            pull(5, Merged, "other", "ccc", false),
            pull(6, Closed, "theirs", "ddd", true),
        ];
        assert_eq!(
            picked(&pulls, "feat", Some("aaa")),
            Some(2),
            "merged beats a later closed one"
        );
        assert_eq!(picked(&pulls, "feat", Some("bbb")), Some(4));
        assert_eq!(picked(&pulls, "feat", Some("moved-on")), None);
        assert_eq!(picked(&pulls, "feat", None), None);
        assert_eq!(
            picked(&pulls, "feat", Some("ccc")),
            None,
            "another branch's pull request at the same commit is not this one's"
        );
        assert_eq!(picked(&pulls, "mine", Some("ddd")), Some(6));

        let unknown_head = [pull(1, Merged, "feat", "", false)];
        assert_eq!(picked(&unknown_head, "feat", Some("")), None);
    }

    #[test]
    fn the_reason_gh_failed_is_one_short_line() {
        assert_eq!(
            reason("no git remotes found\n", Some(1)),
            "the repository has no git remote"
        );
        assert!(reason(
            "To get started with GitHub CLI, please run:  gh auth login\nAlternatively, populate the GH_TOKEN environment variable with a GitHub API authentication token.\n",
            Some(4)
        )
        .starts_with("gh is not signed in"));
        assert!(reason(
            "none of the git remotes configured for this repository point to a known GitHub host. To tell gh about a new GitHub host, please use `gh auth login`\n",
            Some(1)
        )
        .starts_with("none of the repository's remotes"));
        assert_eq!(
            reason(
                "\nGraphQL: Could not resolve to a Repository\nmore\n",
                Some(1)
            ),
            "GraphQL: Could not resolve to a Repository"
        );
        assert_eq!(reason("", Some(2)), "gh failed with exit code 2");
        assert_eq!(reason(" \n", None), "gh was stopped before it answered");

        let long = reason(&"é".repeat(500), Some(1));
        assert_eq!(long.chars().count(), MAX_REASON_CHARS + 3);
        assert!(long.ends_with("..."));
    }

    #[test]
    fn skipped_checks_alone_are_not_passing() {
        let run = |conclusion: &str| {
            format!(
                r#"{{"__typename":"CheckRun","status":"COMPLETED","conclusion":"{conclusion}"}}"#
            )
        };
        assert_eq!(rollup(&format!("[{}]", run("SKIPPED"))), PullChecks::None);
        assert_eq!(
            rollup(&format!("[{},{}]", run("SKIPPED"), run("NEUTRAL"))),
            PullChecks::None
        );
        assert_eq!(
            rollup(&format!("[{},{}]", run("NEUTRAL"), run("SUCCESS"))),
            PullChecks::Passing
        );
        assert_eq!(
            rollup(&format!("[{},{}]", run("SKIPPED"), run("FAILURE"))),
            PullChecks::Failing
        );
        let queued = r#"{"__typename":"CheckRun","status":"QUEUED","conclusion":""}"#;
        assert_eq!(
            rollup(&format!("[{},{queued}]", run("SKIPPED"))),
            PullChecks::Pending
        );
    }

    fn check_run(workflow: &str, name: &str, conclusion: &str, started: &str) -> String {
        let status = if conclusion.is_empty() {
            "IN_PROGRESS"
        } else {
            "COMPLETED"
        };
        format!(
            r#"{{"__typename":"CheckRun","workflowName":"{workflow}","name":"{name}","status":"{status}","conclusion":"{conclusion}","startedAt":"{started}"}}"#
        )
    }

    #[test]
    fn only_the_newest_run_of_a_check_counts() {
        let early = "2026-12-31T06:00:00Z";
        let late = "2026-12-31T07:00:00Z";

        // Run again after a failure and a cancellation: GitHub shows green.
        let rerun = format!(
            "[{},{},{},{}]",
            check_run("CI", "Rust", "FAILURE", early),
            check_run("CI", "UI", "CANCELLED", early),
            check_run("CI", "Rust", "SUCCESS", late),
            check_run("CI", "UI", "SUCCESS", late),
        );
        assert_eq!(rollup(&rerun), PullChecks::Passing);

        // By when it started, whatever the order in the list.
        let newest_first = format!(
            "[{},{}]",
            check_run("CI", "Rust", "SUCCESS", late),
            check_run("CI", "Rust", "FAILURE", early),
        );
        assert_eq!(rollup(&newest_first), PullChecks::Passing);
        let failed_again = format!(
            "[{},{}]",
            check_run("CI", "Rust", "FAILURE", late),
            check_run("CI", "Rust", "SUCCESS", early),
        );
        assert_eq!(rollup(&failed_again), PullChecks::Failing);

        // Without a time to go by, the later entry in the list is the newer:
        // no time at all, or the year 1 gh prints for a run not started yet.
        for unknown in ["", "0001-01-01T00:00:00Z"] {
            let waiting = format!(
                "[{},{}]",
                check_run("CI", "Rust", "FAILURE", early),
                check_run("CI", "Rust", "", unknown),
            );
            assert_eq!(rollup(&waiting), PullChecks::Pending, "{unknown:?}");
        }

        // The same name in another workflow is another check.
        let two_workflows = format!(
            "[{},{}]",
            check_run("CI", "build", "FAILURE", early),
            check_run("Release", "build", "SUCCESS", late),
        );
        assert_eq!(rollup(&two_workflows), PullChecks::Failing);

        // Commit statuses go by their context, and are never mixed up with a
        // check run of the same name.
        let status = |context: &str, state: &str, started: &str| {
            format!(
                r#"{{"__typename":"StatusContext","context":"{context}","state":"{state}","startedAt":"{started}"}}"#
            )
        };
        let statuses = format!(
            "[{},{},{}]",
            status("ci/build", "FAILURE", early),
            status("ci/build", "SUCCESS", late),
            status("ci/lint", "SUCCESS", early),
        );
        assert_eq!(rollup(&statuses), PullChecks::Passing);
        let mixed = format!(
            "[{},{}]",
            status("build", "FAILURE", early),
            check_run("", "build", "SUCCESS", late),
        );
        assert_eq!(rollup(&mixed), PullChecks::Failing);
    }

    #[test]
    fn gh_is_run_without_what_would_colour_page_or_misdirect_its_answer() {
        let command = command(
            &Options::default(),
            Path::new("/repo"),
            &list_args("open", OPEN_FIELDS),
        );
        let command = command.as_std();
        let set: HashMap<_, _> = command.get_envs().collect();
        // Removed whatever the daemon itself was started with.
        for name in [
            "CLICOLOR_FORCE",
            "GH_FORCE_TTY",
            "GH_PAGER",
            "PAGER",
            "GH_DEBUG",
            "DEBUG",
            "GH_REPO",
            "GIT_DIR",
            "GIT_WORK_TREE",
            "GIT_INDEX_FILE",
            "GIT_COMMON_DIR",
            "GIT_PREFIX",
        ] {
            assert_eq!(
                set.get(std::ffi::OsStr::new(name)),
                Some(&None),
                "{name} is removed"
            );
        }
        for (name, value) in [
            ("GH_PROMPT_DISABLED", "1"),
            ("GH_NO_UPDATE_NOTIFIER", "1"),
            ("NO_COLOR", "1"),
            ("CLICOLOR", "0"),
        ] {
            assert_eq!(
                set.get(std::ffi::OsStr::new(name)),
                Some(&Some(std::ffi::OsStr::new(value))),
                "{name}"
            );
        }
        let args: Vec<_> = command
            .get_args()
            .map(|arg| arg.to_string_lossy())
            .collect();
        assert_eq!(
            args,
            [
                "pr",
                "list",
                "--state",
                "open",
                "--limit",
                "100",
                "--json",
                OPEN_FIELDS
            ]
        );
        assert_eq!(command.get_current_dir(), Some(Path::new("/repo")));
    }

    #[test]
    fn the_owner_is_read_from_a_remote_address() {
        for url in [
            "https://github.com/octo/app.git",
            "https://github.com/octo/app",
            "https://github.com/octo/app/",
            "https://token@github.example.com:8443/octo/app.git",
            "git@github.com:octo/app.git",
            "ssh://git@github.com/octo/app",
            "ssh://git@github.com:22/octo/app.git",
            "work:octo/app",
        ] {
            assert_eq!(owner_of(url).as_deref(), Some("octo"), "{url}");
        }
        for url in [
            "",
            "origin",
            "/home/me/octo/app",
            "../octo/app",
            "./a:b/octo/app",
            "file:///home/me/octo/app",
            "C:\\code\\app",
            "https://github.com/app",
            "git@github.com:app.git",
        ] {
            assert_eq!(owner_of(url), None, "{url}");
        }
    }

    /// What `git config -z --get-regexp` prints for these settings.
    fn config(settings: &[(&str, &str)]) -> Config {
        Config::parse(
            &settings
                .iter()
                .map(|(key, value)| format!("{key}\n{value}\0"))
                .collect::<String>(),
        )
    }

    fn heads(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
        pairs
            .iter()
            .map(|(owner, name)| (owner.to_string(), name.to_string()))
            .collect()
    }

    #[test]
    fn where_a_branch_pushes_is_read_from_its_config() {
        let config = config(&[
            ("remote.origin.url", "git@github.com:octo/app.git"),
            ("remote.mine.url", "https://github.com/me/app.git"),
            ("remote.local.url", "/srv/git/app.git"),
            // Pushed with `git push -u mine`.
            ("branch.feat/x.remote", "mine"),
            ("branch.feat/x.merge", "refs/heads/feat/x"),
            // Started from origin/main, which it tracks.
            ("branch.topic.remote", "origin"),
            ("branch.topic.merge", "refs/heads/main"),
            // `gh pr checkout` of a fork's pull request from its `main`.
            ("branch.them/main.remote", "https://github.com/them/app.git"),
            (
                "branch.them/main.pushremote",
                "https://github.com/them/app.git",
            ),
            ("branch.them/main.merge", "refs/heads/main"),
            // The same when the fork cannot be pushed to.
            ("branch.pr-12.remote", "origin"),
            ("branch.pr-12.merge", "refs/pull/12/head"),
            // Pulls from origin, pushes to a fork.
            ("branch.tri.remote", "origin"),
            ("branch.tri.pushremote", "mine"),
            ("branch.tri.merge", "refs/heads/main"),
            ("branch.offline.remote", "local"),
            ("branch.offline.merge", "refs/heads/offline"),
            ("branch.odd.remote", "."),
            // A setting with no value has no line of its own.
            ("branch.empty.remote", ""),
        ]);

        assert_eq!(
            config.pushes("feat/x"),
            Pushes {
                number: None,
                heads: heads(&[("me", "feat/x")])
            }
        );
        assert_eq!(
            config.pushes("topic").heads,
            heads(&[("octo", "topic")]),
            "the branch it tracks is not where it is pushed"
        );
        assert_eq!(
            config.pushes("them/main").heads,
            heads(&[("them", "main"), ("them", "them/main")])
        );
        assert_eq!(
            config.pushes("pr-12"),
            Pushes {
                number: Some(12),
                heads: heads(&[("octo", "pr-12")])
            }
        );
        assert_eq!(config.pushes("tri").heads, heads(&[("me", "tri")]));
        for nowhere in ["offline", "odd", "empty", "unknown"] {
            assert_eq!(config.pushes(nowhere), Pushes::default(), "{nowhere}");
        }
        assert_eq!(Config::parse("").pushes("main"), Pushes::default());
        assert_eq!(
            Config::parse("no value\0\0").pushes("main"),
            Pushes::default()
        );
    }

    #[test]
    fn a_pull_request_the_branch_pushes_to_is_found_after_the_branch_moved() {
        use PullState::*;
        let from = |owner: &str, pull: Pull| Pull {
            head_owner: owner.into(),
            ..pull
        };
        let pulls = [
            from("them", pull(4, Open, "main", "fork-head", true)),
            from("Other", pull(6, Open, "main", "other-head", true)),
            from("octo", pull(8, Open, "topic", "x", false)),
            from("them", pull(9, Merged, "main", "old", true)),
            pull(12, Open, "patch", "y", true),
        ];
        let pushed = |branch: &str, pushes: Pushes| {
            pick(&pulls, branch, Some("a-local-commit"), &pushes).map(|pull| pull.number)
        };
        let to = |owner: &str, name: &str| Pushes {
            number: None,
            heads: heads(&[(owner, name)]),
        };

        assert_eq!(pushed("them/main", to("them", "main")), Some(4));
        assert_eq!(
            pushed("main", to("OTHER", "main")),
            Some(6),
            "owners ignore case"
        );
        assert_eq!(pushed("main", to("nobody", "main")), None);
        assert_eq!(pushed("them/main", to("them", "them/main")), None);
        assert_eq!(
            pushed("mine", to("them", "old-main")),
            None,
            "only open ones"
        );
        // By the number in `refs/pull/<n>/head`, when the fork has no owner
        // left or cannot be pushed to.
        let numbered = Pushes {
            number: Some(12),
            heads: Vec::new(),
        };
        assert_eq!(pushed("pr-12", numbered), Some(12));
        let merged = Pushes {
            number: Some(9),
            heads: Vec::new(),
        };
        assert_eq!(pushed("pr-9", merged), None);
        // A pull request from the branch itself still comes first.
        assert_eq!(pushed("topic", to("them", "main")), Some(8));
        // And with nothing in the config the commit decides, as before.
        assert_eq!(pushed("anything", Pushes::default()), None);
        assert_eq!(
            pick(&pulls, "anything", Some("fork-head"), &Pushes::default()).map(|pull| pull.number),
            Some(4)
        );
    }

    #[test]
    fn what_is_kept_is_answered_until_too_old_and_asked_again_when_due() {
        let options = Options {
            keep: Duration::from_secs(30),
            keep_unavailable: Duration::from_secs(60),
            keep_good: Duration::from_secs(600),
            ..Options::default()
        };
        let Some(start) = Instant::now().checked_sub(Duration::from_secs(3600)) else {
            // A machine that has been up for less than an hour.
            return;
        };
        let ago = |seconds: u64| start + Duration::from_secs(3600 - seconds);
        let pulls = Arc::new(Vec::new());

        let nothing = Kept::default();
        assert!(nothing.answer(&options).is_none() && nothing.due(&options));

        let current = Kept {
            good: Some((ago(10), pulls.clone())),
            last: Some((ago(10), None)),
            refreshing: false,
        };
        assert!(matches!(current.answer(&options), Some(Ok(_))) && !current.due(&options));

        let old = Kept {
            good: Some((ago(40), pulls.clone())),
            last: Some((ago(40), None)),
            refreshing: false,
        };
        assert!(matches!(old.answer(&options), Some(Ok(_))) && old.due(&options));

        // A failure since: the good answer stands in, and gh is left alone
        // for as long as a failure is kept.
        let failed = |good: u64, last: u64| Kept {
            good: Some((ago(good), pulls.clone())),
            last: Some((ago(last), Some("HTTP 502".into()))),
            refreshing: false,
        };
        assert!(matches!(failed(100, 40).answer(&options), Some(Ok(_))));
        assert!(!failed(100, 40).due(&options));
        assert!(failed(100, 70).due(&options));
        // Until the good answer is too old to show.
        assert_eq!(
            failed(700, 40).answer(&options),
            Some(Err("HTTP 502".into()))
        );

        // Too old with no failure since (nobody asked for a long while):
        // nothing to answer, so the next call waits for gh.
        let stale = Kept {
            good: Some((ago(700), pulls)),
            last: Some((ago(700), None)),
            refreshing: false,
        };
        assert!(stale.answer(&options).is_none() && stale.due(&options));
    }

    #[tokio::test]
    async fn why_gh_could_not_be_started_is_told_apart() {
        let tmp = tempfile::tempdir().unwrap();
        let why = |program: OsString, dir: PathBuf| async move {
            let options = Options {
                program,
                ..Options::default()
            };
            run(&options, &dir, &list_args("open", OPEN_FIELDS))
                .await
                .unwrap_err()
        };

        // A file that is not a program.
        let plain = tmp.path().join("gh");
        std::fs::write(&plain, "not a program").unwrap();
        let reason = why(plain.into(), tmp.path().to_path_buf()).await;
        assert!(reason.starts_with("could not run gh: "), "{reason}");

        // The repository's directory is gone. gh itself is there, so saying
        // it is not installed would send the user the wrong way.
        let gone = tmp.path().join("gone");
        assert_eq!(
            why("/bin/sh".into(), gone.clone()).await,
            format!("{} is not a directory", gone.display())
        );
    }

    #[tokio::test]
    async fn a_config_that_cannot_be_read_in_time_says_nothing_about_a_branch() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path();
        for args in [
            &["init", "--quiet"][..],
            &["config", "remote.origin.url", "https://github.com/o/r"],
            &["config", "branch.main.remote", "origin"],
        ] {
            git::run(dir, args).await.unwrap();
        }
        let config = Config::read(dir, Duration::from_secs(30)).await;
        assert_ne!(config.pushes("main"), Pushes::default());

        crate::worktrees::tests::get_git_stuck(dir);
        let config = Config::read(dir, Duration::from_millis(50)).await;
        assert_eq!(config.pushes("main"), Pushes::default());
    }
}
