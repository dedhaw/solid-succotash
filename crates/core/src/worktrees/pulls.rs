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
//! Nothing here fails a request. When `gh` cannot answer (not installed, not
//! signed in, no GitHub remote, too slow) the repository comes back with
//! `unavailable` set to the reason.

use std::collections::HashMap;
use std::ffi::OsString;
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::future::join_all;
use serde_json::Value;
use tokio::process::Command;
use workspace_protocol::worktrees::{
    PullChecks, PullRequest, PullReview, PullState, Repo, RepoPulls, WorktreePull,
};

use super::{list_entries, message, Service};
use crate::Result;

/// What is asked about an open pull request.
const OPEN_FIELDS: &str = "number,title,url,state,isDraft,headRefName,headRefOid,\
isCrossRepository,mergeable,reviewDecision,statusCheckRollup,autoMergeRequest";

/// What is asked about a merged or closed one: enough to recognise it.
const PAST_FIELDS: &str = "number,title,url,state,isDraft,headRefName,headRefOid,isCrossRepository";

/// How many pull requests each of the two questions returns at most.
const LIMIT: &str = "100";

/// The longest reason shown to the user.
const MAX_REASON_CHARS: usize = 200;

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
    /// How long an answer from `gh` is reused.
    pub keep: Duration,
    /// How long a failure is reused. Shorter, so the pull requests appear
    /// soon after the user signs in or installs `gh`, but long enough that a
    /// panel asking on every event does not start `gh` each time.
    pub keep_unavailable: Duration,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            program: "gh".into(),
            leading: Vec::new(),
            timeout: Duration::from_secs(20),
            keep: Duration::from_secs(30),
            keep_unavailable: Duration::from_secs(10),
        }
    }
}

/// What `gh` last said about each repository, by repository id.
pub(super) struct Lookup {
    options: Options,
    repos: Mutex<HashMap<String, Arc<Slot>>>,
}

/// Held while `gh` runs for a repository, so calls that arrive meanwhile wait
/// for that answer instead of starting `gh` again.
type Slot = tokio::sync::Mutex<Option<Answer>>;

struct Answer {
    at: Instant,
    /// The pull requests, or why they could not be read.
    found: Found,
}

type Found = std::result::Result<Arc<Vec<Pull>>, String>;

/// A pull request and what ties it to a branch.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Pull {
    /// Name of the branch it would merge, in the repository it comes from.
    head_ref: String,
    /// The commit that branch was at when `gh` answered.
    head_oid: String,
    /// It comes from a fork, where the branch name is somebody else's.
    cross_repository: bool,
    pull: PullRequest,
}

impl Lookup {
    pub(super) fn new(options: Options) -> Self {
        Self {
            options,
            repos: Mutex::new(HashMap::new()),
        }
    }

    /// Drops what is kept about a repository that was removed.
    pub(super) fn forget(&self, repo: &str) {
        self.lock().remove(repo);
    }

    /// How many repositories something is kept about.
    #[cfg(test)]
    pub(super) fn kept(&self) -> usize {
        self.lock().len()
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Arc<Slot>>> {
        self.repos
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// The repository's pull requests: the kept answer if it is recent
    /// enough, else a new one from `gh`.
    ///
    /// `fresh` refuses an answer from before this call, but accepts one that
    /// a lookup already running when it arrived brings back.
    async fn pulls(&self, repo: &Repo, fresh: bool) -> Found {
        let asked = Instant::now();
        let slot = self.lock().entry(repo.id.clone()).or_default().clone();
        let mut slot = slot.lock().await;
        if let Some(answer) = slot.as_ref() {
            let usable = if fresh {
                answer.at >= asked
            } else {
                let keep = match answer.found {
                    Ok(_) => self.options.keep,
                    Err(_) => self.options.keep_unavailable,
                };
                answer.at.elapsed() < keep
            };
            if usable {
                return answer.found.clone();
            }
        }
        let found = fetch(&self.options, Path::new(&repo.path))
            .await
            .map(Arc::new);
        *slot = Some(Answer {
            at: Instant::now(),
            found: found.clone(),
        });
        found
    }
}

impl Service {
    /// The pull request of each worktree's branch, for one repository or for
    /// every registered one. A worktree without one is left out.
    ///
    /// Fails only for an unknown repository id. A repository whose pull
    /// requests cannot be looked up comes back with `unavailable` set, so
    /// one that is not on GitHub cannot hide the others.
    ///
    /// Answers from `gh` are reused for a short while; `fresh` asks again.
    pub async fn pulls(&self, repo: Option<&str>, fresh: bool) -> Result<Vec<RepoPulls>> {
        let repos = match repo {
            Some(id) => vec![self.repo(id)?],
            None => self.repos(),
        };
        Ok(join_all(repos.iter().map(|repo| self.pulls_of(repo, fresh))).await)
    }

    async fn pulls_of(&self, repo: &Repo, fresh: bool) -> RepoPulls {
        let answer = |pulls, unavailable| RepoPulls {
            repo: repo.id.clone(),
            pulls,
            unavailable,
        };
        let entries = match list_entries(Path::new(&repo.path)).await {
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
        match self.pulls.pulls(repo, fresh).await {
            Ok(pulls) => answer(
                on_branch
                    .into_iter()
                    .filter_map(|(path, branch, head)| {
                        let pull = pick(&pulls, &branch, head.as_deref())?.clone();
                        Some(WorktreePull { path, branch, pull })
                    })
                    .collect(),
                None,
            ),
            Err(reason) => answer(Vec::new(), Some(reason)),
        }
    }
}

/// The pull request to show for a worktree on `branch` at commit `head`.
///
/// 1. An open pull request from that branch of this repository.
/// 2. An open one from a fork whose head is exactly this commit (the local
///    branch name of a checked-out fork pull request is anybody's guess).
/// 3. A merged or closed one whose head is exactly this commit, from that
///    branch or from a fork. Once the branch moves on, the old pull request
///    no longer describes it and nothing is shown.
///
/// Within a rule the highest number (the newest) wins, except that in the
/// third a merged pull request beats a closed one.
fn pick<'a>(pulls: &'a [Pull], branch: &str, head: Option<&str>) -> Option<&'a PullRequest> {
    let open = |pull: &&Pull| pull.pull.state == PullState::Open;
    let at_head = |pull: &&Pull| head.is_some_and(|head| !head.is_empty() && pull.head_oid == head);
    let newest = |pull: &&Pull| pull.pull.number;

    pulls
        .iter()
        .filter(open)
        .filter(|pull| !pull.cross_repository && pull.head_ref == branch)
        .max_by_key(newest)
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
    let (open, past) = tokio::join!(
        run(options, dir, "open", OPEN_FIELDS),
        run(options, dir, "all", PAST_FIELDS),
    );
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

/// `gh pr list --state <state> --limit 100 --json <fields>` in `dir`. Its
/// stdout, or the reason there is none.
async fn run(
    options: &Options,
    dir: &Path,
    state: &str,
    fields: &str,
) -> std::result::Result<String, String> {
    let mut command = Command::new(&options.program);
    command
        .args(&options.leading)
        .args(["pr", "list", "--state", state, "--limit", LIMIT])
        .args(["--json", fields])
        .current_dir(dir)
        // The Mac app is started with a minimal PATH; gh is usually installed
        // where a shell would find it (Homebrew), and it needs git as well.
        .env(
            "PATH",
            crate::path::search_path(std::env::var_os("PATH"), dirs::home_dir()),
        )
        // A daemon started from a git hook would inherit these, and gh's own
        // git calls would then look at the wrong repository.
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .env_remove("GIT_COMMON_DIR")
        .env_remove("GIT_PREFIX")
        // Would point every registered repository at one GitHub repository.
        .env_remove("GH_REPO")
        // Never wait for an answer, and print nothing but the JSON.
        .env("GH_PROMPT_DISABLED", "1")
        .env("GH_NO_UPDATE_NOTIFIER", "1")
        .env("NO_COLOR", "1")
        .env("CLICOLOR", "0")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);

    let child = command.spawn().map_err(|error| {
        if error.kind() != std::io::ErrorKind::NotFound {
            format!("could not run gh: {error}")
        } else if dir.is_dir() {
            "gh is not installed".to_string()
        } else {
            // A missing working directory is reported the same way as a
            // missing program.
            format!("{} is not a directory", dir.display())
        }
    })?;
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

/// Why `gh` failed, as one line for the user, from what it printed.
fn reason(stderr: &str, code: Option<i32>) -> String {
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
fn checks(rollup: Option<&Value>) -> PullChecks {
    let Some(items) = rollup.and_then(Value::as_array) else {
        return PullChecks::None;
    };
    let mut pending = false;
    for item in items {
        let text = |key: &str| {
            item.get(key)
                .and_then(Value::as_str)
                .unwrap_or_default()
                .to_ascii_uppercase()
        };
        let is_context = match item.get("__typename").and_then(Value::as_str) {
            Some(kind) => kind == "StatusContext",
            None => item.get("state").is_some() && item.get("status").is_none(),
        };
        if is_context {
            match text("state").as_str() {
                "FAILURE" | "ERROR" => return PullChecks::Failing,
                "PENDING" | "EXPECTED" => pending = true,
                _ => {}
            }
        } else {
            if matches!(
                text("conclusion").as_str(),
                "FAILURE" | "TIMED_OUT" | "CANCELLED" | "ACTION_REQUIRED" | "STARTUP_FAILURE"
            ) {
                return PullChecks::Failing;
            }
            if text("status") != "COMPLETED" {
                pending = true;
            }
        }
    }
    if pending {
        PullChecks::Pending
    } else if items.is_empty() {
        PullChecks::None
    } else {
        PullChecks::Passing
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `gh pr list --state open --json <OPEN_FIELDS>` from gh 2.108, for a
    /// pull request of this project. Checks are cut to three; the state,
    /// `mergeable`, `reviewDecision` and `autoMergeRequest` values were
    /// edited to cover more than one real answer did.
    const OPEN: &str = r#"[
      {"autoMergeRequest":{"authorEmail":null,"commitBody":null,"commitHeadline":null,"mergeMethod":"MERGE","enabledAt":"2026-12-31T06:33:00Z","enabledBy":{"login":"someone"}},
       "headRefName":"chore/run-local-watch","headRefOid":"7f7487ede2f47cbadb07fe9362fd9b328451f4f8",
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
        assert!(!pulls[0].pull.draft);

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
        // Told apart by their fields when gh does not say which kind it is.
        assert_eq!(rollup(r#"[{"state":"FAILURE"}]"#), PullChecks::Failing);
        assert_eq!(rollup(r#"[{"status":"QUEUED"}]"#), PullChecks::Pending);
    }

    fn pull(number: u64, state: PullState, head_ref: &str, head_oid: &str, fork: bool) -> Pull {
        Pull {
            head_ref: head_ref.into(),
            head_oid: head_oid.into(),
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
        pick(pulls, branch, head).map(|pull| pull.number)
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
}
