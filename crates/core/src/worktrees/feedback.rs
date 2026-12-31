//! What GitHub says about a worktree's pull request in full: the checks that
//! failed, with the end of their logs, and the comments that are still open.
//!
//! Read when a person asks for it, with the same `gh` as the pull requests
//! themselves (`pulls`), and kept nowhere. Only reads: `gh pr view`, one
//! GraphQL query and `gh api --method GET`.
//!
//! All of the text was written by somebody else: whoever can comment on the
//! pull request, and whatever a build printed. It is passed on as data, cut
//! to a size, with who wrote it, and never logged (ADR-007). Whoever shows it
//! or hands it to an agent says so there.

use std::path::Path;
use std::sync::LazyLock;
use std::time::Instant;

use futures_util::future::join_all;
use regex::Regex;
use serde_json::Value;
use tokio::io::{AsyncRead, AsyncReadExt};
use workspace_protocol::worktrees::{
    CheckLog, FailedCheck, PullComment, PullComments, PullFailures, PullRequest, PullThread, Repo,
};

use super::pulls::{self, field, is_context, latest, Options, Outcome};
use super::{absolute, list_entries_within, same_path, Service};
use crate::{Error, Result};

/// The most failed checks described; the rest are counted.
const MAX_CHECKS: usize = 10;

/// The most of one log that is passed on, in characters, and of all of them.
const MAX_LOG: usize = 12_000;
const MAX_LOGS: usize = 30_000;

/// How much of the end of a log is looked at, in bytes. A log can be hundreds
/// of megabytes; what failed is near the end.
const LOG_TAIL: usize = 1024 * 1024;

/// The most of one comment that is passed on, and of all of them.
const MAX_COMMENT: usize = 4_000;
const MAX_COMMENTS: usize = 40_000;

/// The longest name of a check, a file or a person.
const MAX_NAME: usize = 200;

/// The comments, newest last. Constant: what differs goes in as variables.
const COMMENTS_QUERY: &str = "query($owner:String!,$name:String!,$number:Int!){\
repository(owner:$owner,name:$name){pullRequest(number:$number){\
comments(last:50){totalCount nodes{author{login __typename} authorAssociation body createdAt url isMinimized}} \
reviews(last:50){totalCount nodes{author{login __typename} authorAssociation body submittedAt url isMinimized state}} \
reviewThreads(last:100){totalCount nodes{isResolved isOutdated path line originalLine \
comments(first:20){totalCount nodes{author{login __typename} authorAssociation body createdAt url isMinimized state}}}}\
}}}";

/// What was read, or why it could not be, in words for the user.
pub type Read<T> = std::result::Result<T, String>;

impl Service {
    /// The failed checks of the pull request of the worktree at `path`.
    ///
    /// Fails when `path` is no worktree or has no pull request. That GitHub
    /// could not be asked is the inner result.
    pub async fn pull_failures(&self, path: &str) -> Result<Read<PullFailures>> {
        let (repo, pull) = match self.pull_at(path).await? {
            Ok(found) => found,
            Err(reason) => return Ok(Err(reason)),
        };
        Ok(failures(self.pulls.options(), Path::new(&repo.path), &pull).await)
    }

    /// The open comments on the pull request of the worktree at `path`. Fails
    /// as [`Service::pull_failures`] does.
    pub async fn pull_comments(&self, path: &str) -> Result<Read<PullComments>> {
        let (repo, pull) = match self.pull_at(path).await? {
            Ok(found) => found,
            Err(reason) => return Ok(Err(reason)),
        };
        Ok(comments(self.pulls.options(), Path::new(&repo.path), &pull).await)
    }

    async fn pull_at(&self, path: &str) -> Result<Read<(Repo, PullRequest)>> {
        let wanted = absolute(path, "worktree path")?;
        let limit = self.pulls.options().git_timeout;
        for repo in self.repos() {
            let Ok(entries) = list_entries_within(Path::new(&repo.path), limit).await else {
                continue;
            };
            if !entries.iter().any(|entry| same_path(&entry.path, &wanted)) {
                continue;
            }
            let found = self.pulls_of(&repo, false, Instant::now()).await;
            if let Some(reason) = found.unavailable {
                return Ok(Err(reason));
            }
            return found
                .pulls
                .into_iter()
                .find(|pull| same_path(&pull.path, &wanted))
                .map(|found| Ok((repo, found.pull)))
                .ok_or_else(|| Error::NotFound("a pull request for this branch".into()));
        }
        Err(Error::NotFound(format!(
            "{} is not a worktree of a registered repository",
            wanted.display()
        )))
    }
}

/// The repository a pull request is in, from its address.
#[derive(Debug, PartialEq, Eq)]
struct Place {
    host: String,
    owner: String,
    name: String,
}

impl Place {
    fn of(url: &str) -> Read<Self> {
        // Each goes into an argument or an address: nothing but a plain name.
        let part = |text: Option<&str>| {
            text.filter(|text| {
                !text.is_empty()
                    && !text.starts_with('-')
                    && !matches!(*text, "." | "..")
                    && text
                        .chars()
                        .all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c))
            })
            .map(str::to_string)
        };
        let url = url::Url::parse(url).ok();
        let found = url.as_ref().and_then(|url| {
            let mut path = url.path_segments()?;
            Some(Self {
                host: part(url.host_str())?,
                owner: part(path.next())?,
                name: part(path.next())?,
            })
        });
        found.ok_or_else(|| "gh gave no usable address for the pull request".into())
    }

    /// The GitHub Actions job a check's link leads to. None for a check of
    /// another service, or of another repository: its log is not asked for.
    fn job(&self, link: &str) -> Option<u64> {
        let rest = link.strip_prefix(&format!(
            "https://{}/{}/{}/actions/runs/",
            self.host, self.owner, self.name
        ))?;
        let (_, job) = rest.split_once("/job/")?;
        job.split(['?', '#']).next()?.parse().ok()
    }
}

async fn failures(options: &Options, dir: &Path, pull: &PullRequest) -> Read<PullFailures> {
    let place = Place::of(&pull.url)?;
    let args = [
        "pr",
        "view",
        &pull.number.to_string(),
        "--repo",
        &format!("{}/{}/{}", place.host, place.owner, place.name),
        "--json",
        "headRefOid,isCrossRepository,statusCheckRollup",
    ];
    let answer: Value = serde_json::from_str(&pulls::run(options, dir, &args).await?)
        .map_err(|_| "gh printed something other than a pull request".to_string())?;
    let (mut checks, running) = failed(&answer);
    let more = checks.len().saturating_sub(MAX_CHECKS);
    checks.truncate(MAX_CHECKS);

    let logs = checks
        .iter()
        .filter(|check| place.job(&check.url).is_some())
        .count();
    let share = (MAX_LOGS / logs.max(1)).min(MAX_LOG);
    join_all(checks.iter_mut().map(|check| async {
        if let Some(job) = place.job(&check.url) {
            match log(options, dir, &place, job, share).await {
                Ok(log) => check.log = Some(log),
                Err(reason) => check.log_unavailable = Some(reason),
            }
        }
    }))
    .await;
    Ok(PullFailures {
        number: pull.number,
        url: pull.url.clone(),
        commit: field(&answer, "headRefOid").to_string(),
        // Not said: as if it were.
        from_fork: answer["isCrossRepository"] != Value::Bool(false),
        checks,
        more,
        running,
    })
}

/// The checks that failed, without their logs, and how many have not finished.
fn failed(answer: &Value) -> (Vec<FailedCheck>, usize) {
    let items = answer["statusCheckRollup"]
        .as_array()
        .map_or(&[][..], Vec::as_slice);
    let mut running = 0;
    let mut failed = Vec::new();
    for item in latest(items) {
        match pulls::outcome(item) {
            Outcome::Running => running += 1,
            Outcome::Passed | Outcome::Neither => {}
            Outcome::Failed => {
                let (name, result, url) = if is_context(item) {
                    ("context", "state", "targetUrl")
                } else {
                    ("name", "conclusion", "detailsUrl")
                };
                failed.push(FailedCheck {
                    name: one_line(field(item, name)),
                    workflow: Some(one_line(field(item, "workflowName")))
                        .filter(|name| !name.is_empty()),
                    result: field(item, result).to_ascii_lowercase(),
                    url: field(item, url).to_string(),
                    log: None,
                    log_unavailable: None,
                });
            }
        }
    }
    (failed, running)
}

/// The part of a job's log that says what failed.
async fn log(options: &Options, dir: &Path, place: &Place, job: u64, max: usize) -> Read<CheckLog> {
    let host = format!("--hostname={}", place.host);
    let path = format!(
        "repos/{}/{}/actions/jobs/{job}/logs",
        place.owner, place.name
    );
    // gh refuses to print colour codes unless told to. They go nowhere near a
    // terminal here: `clean` takes them out. An older gh prints them without
    // being asked and does not know the option.
    let plain = ["api", "--method", "GET", &host, &path];
    let coloured = [&plain[..], &["--allow-escape-sequences"]].concat();
    let read = match tail(options, dir, &coloured).await {
        Err(reason) if reason.starts_with("unknown flag") => tail(options, dir, &plain).await,
        other => other,
    };
    match read {
        Ok((text, whole)) => Ok(excerpt(&text, whole, max)),
        Err(reason) if reason.contains("HTTP 404") || reason.contains("HTTP 410") => {
            Err("GitHub does not have this log (any more)".into())
        }
        Err(reason) => Err(reason),
    }
}

/// The last [`LOG_TAIL`] bytes `gh` prints, and whether that is all of it.
async fn tail(options: &Options, dir: &Path, args: &[&str]) -> Read<(String, bool)> {
    let mut child = pulls::command(options, dir, args)
        .spawn()
        .map_err(|error| pulls::not_started(&error, dir))?;
    let (Some(stdout), Some(stderr)) = (child.stdout.take(), child.stderr.take()) else {
        return Err("could not read what gh printed".into());
    };
    // Dropping the child on a timeout stops gh (`kill_on_drop`).
    let finished = tokio::time::timeout(options.timeout, async {
        let (printed, said) = tokio::try_join!(last(stdout, LOG_TAIL), last(stderr, 16 * 1024))?;
        Ok::<_, std::io::Error>((printed, said, child.wait().await?))
    })
    .await
    .map_err(|_| "the log took too long to download".to_string())?;
    let ((printed, whole), (said, _), status) =
        finished.map_err(|error| format!("could not run gh: {error}"))?;
    if status.success() {
        Ok((String::from_utf8_lossy(&printed).into_owned(), whole))
    } else {
        Err(pulls::reason(
            &String::from_utf8_lossy(&said),
            status.code(),
        ))
    }
}

/// Reads to the end and keeps the last `max` bytes, never much more than
/// twice that, and says whether they are all.
async fn last(mut from: impl AsyncRead + Unpin, max: usize) -> std::io::Result<(Vec<u8>, bool)> {
    let mut kept = Vec::new();
    let mut whole = true;
    let mut piece = vec![0; 64 * 1024];
    loop {
        let read = from.read(&mut piece).await?;
        kept.extend_from_slice(&piece[..read]);
        if kept.len() > 2 * max || (read == 0 && kept.len() > max) {
            kept.drain(..kept.len() - max);
            whole = false;
        }
        if read == 0 {
            return Ok((kept, whole));
        }
    }
}

/// A line of a log as a person would see it: without the time in front, the
/// colours, and what a progress bar wrote over.
fn clean(line: &str) -> String {
    static TIME: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^\x{feff}?\d{4}-\d\d-\d\dT[\d:.]+Z ?").expect("the pattern is valid")
    });
    // CSI (colours, cursor), OSC (titles, links) and the short ones.
    static ESCAPES: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)?|[ -/]*[0-Z\\^-~])")
            .expect("the pattern is valid")
    });
    let line = TIME.replace(line.trim_end_matches('\r'), "");
    let line = ESCAPES.replace_all(&line, "");
    line.rsplit('\r').next().unwrap_or_default().to_string()
}

/// The step that failed, from a GitHub Actions log, and the end of what it
/// printed: at most `max` characters.
///
/// A step starts with a group named `Run <command>`, which holds its settings
/// up to `##[endgroup]`, and a failed one ends with `##[error]`. After it come
/// steps that clean up. A log without those marks is taken as it is.
fn excerpt(log: &str, whole: bool, max: usize) -> CheckLog {
    const RUN: &str = "##[group]Run ";
    let lines: Vec<String> = log.lines().map(clean).collect();
    let end = lines
        .iter()
        .rposition(|line| line.starts_with("##[error]"))
        .map_or(lines.len(), |at| at + 1);
    let lines = &lines[..end];
    let start = lines.iter().rposition(|line| line.starts_with(RUN));
    let step = start.map(|at| one_line(&lines[at][RUN.len()..]));
    let printed = start.map_or(0, |at| {
        let settings = lines[at..]
            .iter()
            .position(|line| line.starts_with("##[endgroup]"));
        at + settings.unwrap_or(0) + 1
    });
    let text = lines[printed..]
        .iter()
        .filter(|line| {
            !["##[endgroup]", "##[start-action ", "##[end-action "]
                .iter()
                .any(|mark| line.starts_with(mark))
        })
        .map(|line| {
            let line = line.strip_prefix("##[group]").unwrap_or(line);
            match line.strip_prefix("##[error]") {
                Some(rest) => format!("Error: {rest}"),
                None => line.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("\n");
    let text = text.trim_matches('\n');
    let extra = text.chars().count().saturating_sub(max);
    let mut from = text.char_indices().nth(extra).map_or(0, |(at, _)| at);
    // From the start of a line, unless that one line is all there is.
    if extra > 0 {
        from += text[from..].find('\n').map_or(0, |line| line + 1);
    }
    CheckLog {
        step,
        text: text[from..].to_string(),
        cut: extra > 0 || (!whole && start.is_none()),
    }
}

async fn comments(options: &Options, dir: &Path, pull: &PullRequest) -> Read<PullComments> {
    let place = Place::of(&pull.url)?;
    let args = [
        "api",
        "graphql",
        &format!("--hostname={}", place.host),
        "--raw-field",
        &format!("query={COMMENTS_QUERY}"),
        "--raw-field",
        &format!("owner={}", place.owner),
        "--raw-field",
        &format!("name={}", place.name),
        "--field",
        &format!("number={}", pull.number),
    ];
    let answer: Value = serde_json::from_str(&pulls::run(options, dir, &args).await?)
        .map_err(|_| "gh printed something other than comments".to_string())?;
    let (threads, more) = open_threads(&answer["data"]["repository"]["pullRequest"]);
    Ok(PullComments {
        number: pull.number,
        url: pull.url.clone(),
        threads,
        more,
    })
}

/// The comments that are not resolved or hidden, oldest first, and how many
/// threads were left out for their number or size.
fn open_threads(pull: &Value) -> (Vec<PullThread>, usize) {
    /// What a list holds, and how many more GitHub has.
    fn nodes(list: &Value) -> (&[Value], usize) {
        let nodes = list["nodes"].as_array().map_or(&[][..], Vec::as_slice);
        let total = list["totalCount"].as_u64().unwrap_or_default() as usize;
        (nodes, total.saturating_sub(nodes.len()))
    }
    let mut threads = Vec::new();
    let mut more = 0;
    for list in [&pull["comments"], &pull["reviews"]] {
        let (found, unread) = nodes(list);
        more += unread;
        threads.extend(found.iter().filter_map(comment).map(|comment| PullThread {
            path: None,
            line: None,
            outdated: false,
            comments: vec![comment],
            more: 0,
        }));
    }
    let (found, unread) = nodes(&pull["reviewThreads"]);
    more += unread;
    for thread in found {
        let (replies, unread) = nodes(&thread["comments"]);
        let comments: Vec<_> = replies.iter().filter_map(comment).collect();
        if thread["isResolved"].as_bool().unwrap_or_default() || comments.is_empty() {
            continue;
        }
        threads.push(PullThread {
            path: Some(one_line(field(thread, "path"))).filter(|path| !path.is_empty()),
            line: thread["line"]
                .as_u64()
                .or_else(|| thread["originalLine"].as_u64()),
            outdated: thread["isOutdated"].as_bool().unwrap_or_default(),
            comments,
            more: unread,
        });
    }
    // Times are all UTC in one format, so they sort as text.
    threads.sort_by_key(|thread| thread.comments.last().map(|last| last.at.clone()));
    // The newest are kept.
    let mut left = MAX_COMMENTS;
    let kept = threads
        .iter()
        .rev()
        .take_while(|thread| {
            let bodies = thread.comments.iter().map(|comment| &comment.body);
            let size = bodies.map(|body| body.chars().count()).sum();
            let fits = size <= left;
            left = left.saturating_sub(size);
            fits
        })
        .count();
    let dropped = threads.len() - kept;
    (threads.split_off(dropped), more + dropped)
}

/// One comment. None when it says nothing, is hidden, or is not sent yet.
fn comment(node: &Value) -> Option<PullComment> {
    let body = field(node, "body").replace("\r\n", "\n");
    let body = body.trim();
    if body.is_empty()
        || node["isMinimized"].as_bool().unwrap_or_default()
        || field(node, "state") == "PENDING"
    {
        return None;
    }
    let login = one_line(field(&node["author"], "login"));
    Some(PullComment {
        // GitHub shows a deleted account as this one.
        author: if login.is_empty() {
            "ghost".into()
        } else {
            login
        },
        bot: field(&node["author"], "__typename") == "Bot",
        member: matches!(
            field(node, "authorAssociation"),
            "OWNER" | "MEMBER" | "COLLABORATOR"
        ),
        body: body.chars().take(MAX_COMMENT).collect(),
        cut: body.chars().count().saturating_sub(MAX_COMMENT),
        url: field(node, "url").to_string(),
        // A review has the second.
        at: [field(node, "createdAt"), field(node, "submittedAt")].concat(),
    })
}

/// A name that somebody else chose, on one line and not too long.
fn one_line(text: &str) -> String {
    let line = text.split_whitespace().collect::<Vec<_>>().join(" ");
    if line.chars().count() <= MAX_NAME {
        return line;
    }
    let cut: String = line.chars().take(MAX_NAME - 1).collect();
    format!("{cut}…")
}

#[cfg(test)]
#[path = "feedback_tests.rs"]
mod tests;
