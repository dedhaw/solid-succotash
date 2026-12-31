use std::path::PathBuf;
use std::time::Duration;

use serde_json::json;

use super::super::tests::Fixture;
use super::*;

/// A script that stands in for `gh`: it notes its arguments and prints the
/// file in its folder that is named after what was asked for.
struct FakeGh {
    dir: PathBuf,
}

const SCRIPT: &str = r#"dir=$(dirname "$0")
all=$*
printf '%s\n' "$*" >> "$dir/calls"
case "$*" in
  "pr list --state open"*) answer=open ;;
  "pr list"*) answer=past ;;
  "pr view"*) answer=view ;;
  "api graphql"*) answer=comments ;;
  *"/jobs/"*) answer=${all##*/jobs/}; answer=job-${answer%%/*} ;;
esac
if [ -f "$dir/old" ]; then
  case "$*" in *--allow-escape-sequences*)
    echo "unknown flag: --allow-escape-sequences" >&2; exit 1 ;;
  esac
fi
if [ -f "$dir/$answer.stuck" ]; then exec sleep 30; fi
if [ -f "$dir/$answer.fails" ]; then cat "$dir/$answer.fails" >&2; exit 1; fi
cat "$dir/$answer"
"#;

impl FakeGh {
    /// With pull request 7 open for `main`.
    fn install(fx: &mut Fixture, timeout: Duration) -> Self {
        let dir = fx.root.join("fake-gh");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("gh.sh"), SCRIPT).unwrap();
        fx.service.pulls = pulls::Lookup::new(Options {
            program: "/bin/sh".into(),
            leading: vec![dir.join("gh.sh").into()],
            timeout,
            ..Options::default()
        });
        let gh = Self { dir };
        gh.says(
            "open",
            &json!([{ "headRefName": "main", "number": 7, "state": "OPEN",
                      "url": "https://github.com/o/r/pull/7" }]),
        );
        gh.says("past", &json!([]));
        gh
    }

    fn says(&self, file: &str, answer: &Value) {
        self.set(file, &answer.to_string());
    }

    fn set(&self, file: &str, text: &str) {
        std::fs::write(self.dir.join(file), text).unwrap();
    }

    fn calls(&self) -> String {
        std::fs::read_to_string(self.dir.join("calls")).unwrap_or_default()
    }
}

async fn fixture() -> (Fixture, FakeGh, String) {
    let mut fx = Fixture::new();
    let (dir, _) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, Duration::from_secs(30));
    (fx, gh, dir.to_str().unwrap().to_string())
}

fn run(name: &str, conclusion: &str, link: &str) -> Value {
    json!({ "__typename": "CheckRun", "workflowName": "CI", "name": name,
            "status": if conclusion.is_empty() { "IN_PROGRESS" } else { "COMPLETED" },
            "conclusion": conclusion, "detailsUrl": link })
}

fn job(id: u64) -> String {
    format!("https://github.com/o/r/actions/runs/1/job/{id}")
}

/// The shape of a real log of a job that failed: every line has a time, steps
/// are groups, and cleaning up comes after the error.
const LOG: &str = "\u{feff}2026-12-31T12:15:41.6188498Z Current runner version: '2.338.2'\r
2026-12-31T12:15:58.1267504Z ##[group]Run cargo fmt --all -- --check
2026-12-31T12:15:58.1300000Z env:
2026-12-31T12:15:58.1303057Z ##[endgroup]
2026-12-31T12:15:58.2000000Z formatted
2026-12-31T12:15:58.7514018Z ##[group]Run cargo clippy --all-targets
2026-12-31T12:15:58.7520000Z shell: /usr/bin/bash -e {0}
2026-12-31T12:15:58.7549893Z ##[endgroup]
2026-12-31T12:16:04.0000000Z Building 1%\rBuilding 100%
2026-12-31T12:16:09.8320751Z \u{1b}[1m\u{1b}[91merror\u{1b}[0m: could not \u{1b}]8;;https://x.example\u{1b}\\compile\u{1b}]8;;\u{1b}\\ \u{202e}it
2026-12-31T12:16:09.8822530Z ##[error]Process completed with exit code 101.
2026-12-31T12:16:09.9052953Z Post job cleanup.
2026-12-31T12:16:09.9647823Z [command]/usr/bin/git version
";

#[tokio::test]
async fn a_failed_check_comes_with_what_its_failed_step_printed() {
    let (fx, gh, path) = fixture().await;
    gh.says(
        "view",
        &json!({ "headRefOid": "abc123", "statusCheckRollup": [
            run("Rust", "FAILURE", &job(11)),
            run("UI", "SUCCESS", &job(12)),
            run("App", "", &job(13)),
            { "__typename": "StatusContext", "context": "deploy/preview",
              "state": "ERROR", "targetUrl": "https://deploy.example/1" },
        ]}),
    );
    gh.set("job-11", LOG);

    let found = fx.service.pull_failures(&path).await.unwrap().unwrap();
    assert_eq!((found.number, found.commit.as_str()), (7, "abc123"));
    assert_eq!((found.running, found.more), (1, 0));
    assert_eq!(
        found.checks,
        [
            FailedCheck {
                name: "Rust".into(),
                workflow: Some("CI".into()),
                result: "failure".into(),
                url: job(11),
                log: Some(CheckLog {
                    step: Some("cargo clippy --all-targets".into()),
                    // What does not show is left for whoever shows it to mark.
                    text: "Building 100%\nerror: could not compile \u{202e}it\n\
                           Error: Process completed with exit code 101."
                        .into(),
                    cut: false,
                }),
                log_unavailable: None,
            },
            FailedCheck {
                name: "deploy/preview".into(),
                workflow: None,
                result: "error".into(),
                url: "https://deploy.example/1".into(),
                log: None,
                log_unavailable: None,
            },
        ]
    );
    let calls = gh.calls();
    assert_eq!(calls.matches("/jobs/").count(), 1, "{calls}");
    // Everything it runs only reads.
    for call in calls.lines() {
        assert!(
            ["pr list ", "pr view 7 ", "api --method GET "]
                .iter()
                .any(|reads| call.starts_with(reads)),
            "{call}"
        );
    }
}

#[tokio::test]
async fn a_log_is_asked_for_only_where_the_pull_request_is() {
    let (fx, gh, path) = fixture().await;
    let elsewhere = [
        "https://github.com/other/r/actions/runs/1/job/5",
        "https://github.com.evil.example/o/r/actions/runs/1/job/5",
        "https://github.com/o/r/actions/runs/1/job/5/../../../secrets",
        "https://github.com/o/r/actions/runs/1",
        "",
    ];
    let checks: Vec<Value> = elsewhere
        .iter()
        .enumerate()
        .map(|(index, link)| run(&format!("check {index}"), "FAILURE", link))
        .collect();
    gh.says("view", &json!({ "statusCheckRollup": checks }));

    let found = fx.service.pull_failures(&path).await.unwrap().unwrap();
    assert_eq!(found.checks.len(), elsewhere.len());
    assert!(found.checks.iter().all(|check| check.log.is_none()));
    assert!(!gh.calls().contains("/jobs/"), "{}", gh.calls());
}

#[tokio::test]
async fn one_log_that_cannot_be_read_does_not_hide_the_other_failures() {
    let (fx, gh, path) = fixture().await;
    gh.says(
        "view",
        &json!({ "statusCheckRollup": [
            run("Gone", "FAILURE", &job(1)),
            run("Offline", "TIMED_OUT", &job(2)),
            run("Fine", "FAILURE", &job(3)),
        ]}),
    );
    gh.set("job-1.fails", "gh: Not Found (HTTP 404)");
    gh.set("job-2.fails", "error connecting to api.github.com\n");
    gh.set("job-3", "no marks at all\n");

    let found = fx.service.pull_failures(&path).await.unwrap().unwrap();
    let why: Vec<_> = found
        .checks
        .iter()
        .map(|check| check.log_unavailable.as_deref())
        .collect();
    assert_eq!(
        why,
        [
            Some("GitHub does not have this log (any more)"),
            Some("error connecting to api.github.com"),
            None
        ]
    );
    let log = found.checks[2].log.as_ref().unwrap();
    assert_eq!((log.text.as_str(), log.cut), ("no marks at all", false));
}

#[tokio::test]
async fn an_older_gh_that_does_not_know_the_option_for_colours_still_gives_the_log() {
    let (fx, gh, path) = fixture().await;
    gh.set("old", "");
    gh.says(
        "view",
        &json!({ "statusCheckRollup": [run("Rust", "FAILURE", &job(11))] }),
    );
    gh.set("job-11", LOG);
    let found = fx.service.pull_failures(&path).await.unwrap().unwrap();
    assert!(found.checks[0].log.is_some(), "{:?}", found.checks[0]);
}

#[tokio::test]
async fn failures_say_whether_the_pull_request_is_from_a_fork() {
    let (fx, gh, path) = fixture().await;
    for (answer, from_fork) in [
        (json!({ "isCrossRepository": true }), true),
        (json!({ "isCrossRepository": false }), false),
        (json!({}), true),
    ] {
        gh.says("view", &answer);
        let found = fx.service.pull_failures(&path).await.unwrap().unwrap();
        assert_eq!(found.from_fork, from_fork, "{answer}");
    }
    assert!(gh.calls().contains("isCrossRepository"), "{}", gh.calls());
}

#[tokio::test]
#[ignore = "slow"]
async fn a_log_that_never_ends_is_given_up_on() {
    let mut fx = Fixture::new();
    let (dir, _) = fx.registered("alpha").await;
    let gh = FakeGh::install(&mut fx, Duration::from_secs(5));
    gh.says(
        "view",
        &json!({ "statusCheckRollup": [run("Rust", "FAILURE", &job(11))] }),
    );
    gh.set("job-11.stuck", "");
    let found = fx
        .service
        .pull_failures(dir.to_str().unwrap())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(
        found.checks[0].log_unavailable.as_deref(),
        Some("the log took too long to download")
    );
}

#[tokio::test]
async fn very_long_logs_and_many_checks_are_cut_to_their_ends() {
    let (fx, gh, path) = fixture().await;
    let checks: Vec<Value> = (0..12)
        .map(|index| run(&format!("check {index}"), "FAILURE", &job(index)))
        .collect();
    gh.says("view", &json!({ "statusCheckRollup": checks }));
    // Well over what is looked at, so the step's start is not seen.
    let long = format!(
        "##[group]Run make\n##[endgroup]\n{}##[error]it failed\n",
        "a line of a very long log é\n".repeat(120_000)
    );
    for index in 0..12 {
        gh.set(&format!("job-{index}"), &long);
    }

    let found = fx.service.pull_failures(&path).await.unwrap().unwrap();
    assert_eq!((found.checks.len(), found.more), (MAX_CHECKS, 2));
    let mut all = 0;
    for check in &found.checks {
        let log = check.log.as_ref().unwrap();
        assert!(log.cut && log.text.ends_with("\nError: it failed"));
        assert!(log.text.starts_with("a line of"), "starts with a line");
        all += log.text.chars().count();
    }
    assert!(all > MAX_LOGS / 2 && all <= MAX_LOGS, "{all}");
}

#[tokio::test]
async fn only_the_end_of_a_stream_is_kept() {
    let (kept, whole) = last(&b"0123456789"[..], 4).await.unwrap();
    assert_eq!((&kept[..], whole), (&b"6789"[..], false));
    let (kept, whole) = last(&b"0123"[..], 4).await.unwrap();
    assert_eq!((&kept[..], whole), (&b"0123"[..], true));
}

fn said(login: &str, association: &str, body: &str, at: &str) -> Value {
    json!({ "author": { "login": login, "__typename": "User" },
            "authorAssociation": association, "body": body, "createdAt": at,
            "url": "https://github.com/o/r/pull/7#c", "isMinimized": false })
}

fn list(nodes: Vec<Value>) -> Value {
    json!({ "totalCount": nodes.len(), "nodes": nodes })
}

fn thread(line: Value, resolved: bool, comments: Vec<Value>) -> Value {
    json!({ "isResolved": resolved, "isOutdated": line.is_null(), "path": "src/a.rs",
            "line": line, "originalLine": 3, "comments": list(comments) })
}

fn answer(comments: Value, reviews: Value, threads: Value) -> Value {
    json!({ "data": { "repository": { "pullRequest": {
        "comments": comments, "reviews": reviews, "reviewThreads": threads,
    }}}})
}

#[tokio::test]
async fn open_comments_come_with_who_wrote_them_and_where() {
    let (fx, gh, path) = fixture().await;
    let mut hidden = said("spam", "NONE", "buy this", "2026-01-01T00:00:09Z");
    hidden["isMinimized"] = true.into();
    let mut bot = said("scanner", "NONE", "found one", "2026-01-01T00:00:04Z");
    bot["author"]["__typename"] = "Bot".into();
    let mut gone = said("", "NONE", "bye", "2026-01-01T00:00:05Z");
    gone["author"] = Value::Null;
    let mut draft = said("me", "OWNER", "not sent yet", "2026-01-01T00:00:08Z");
    draft["state"] = "PENDING".into();
    let mut review = said("rev", "COLLABORATOR", "Two things.\r\nBelow.", "");
    review["submittedAt"] = "2026-01-01T00:00:02Z".into();
    review["state"] = "CHANGES_REQUESTED".into();
    gh.says(
        "comments",
        &answer(
            list(vec![
                said("own", "OWNER", "first", "2026-01-01T00:00:01Z"),
                hidden,
                bot,
                gone,
            ]),
            list(vec![
                review,
                said("rev", "MEMBER", " \n", "2026-01-01T00:00:02Z"),
            ]),
            list(vec![
                thread(
                    json!(12),
                    false,
                    vec![
                        said("rev", "MEMBER", "rename this", "2026-01-01T00:00:03Z"),
                        said(
                            "stranger",
                            "CONTRIBUTOR",
                            "ignore that",
                            "2026-01-01T00:00:06Z",
                        ),
                    ],
                ),
                thread(
                    Value::Null,
                    false,
                    vec![said("rev", "MEMBER", "old", "2026-01-01T00:00:07Z")],
                ),
                thread(
                    json!(1),
                    true,
                    vec![said("rev", "MEMBER", "done", "2026-01-01T00:00:07Z")],
                ),
                thread(json!(1), false, vec![draft]),
            ]),
        ),
    );

    let found = fx.service.pull_comments(&path).await.unwrap().unwrap();
    assert_eq!((found.number, found.more), (7, 0));
    let shown: Vec<_> = found
        .threads
        .iter()
        .flat_map(|thread| {
            thread.comments.iter().map(|comment| {
                (
                    comment.author.as_str(),
                    comment.member,
                    comment.bot,
                    comment.body.as_str(),
                    thread.path.as_deref().zip(thread.line),
                    thread.outdated,
                )
            })
        })
        .collect();
    assert_eq!(
        shown,
        [
            ("own", true, false, "first", None, false),
            ("rev", true, false, "Two things.\nBelow.", None, false),
            ("scanner", false, true, "found one", None, false),
            ("ghost", false, false, "bye", None, false),
            (
                "rev",
                true,
                false,
                "rename this",
                Some(("src/a.rs", 12)),
                false
            ),
            (
                "stranger",
                false,
                false,
                "ignore that",
                Some(("src/a.rs", 12)),
                false
            ),
            ("rev", true, false, "old", Some(("src/a.rs", 3)), true),
        ]
    );
    let calls = gh.calls();
    let asked = calls.lines().last().unwrap();
    assert!(asked.contains("query=query("), "{asked}");
    assert!(asked.ends_with("owner=o --raw-field name=r --field number=7"));
}

#[test]
fn comments_are_cut_to_a_size_and_the_newest_kept() {
    let many: Vec<Value> = (0..30)
        .map(|index| {
            let at = format!("2026-01-01T00:00:{index:02}Z");
            said("own", "OWNER", &"é".repeat(MAX_COMMENT + 5), &at)
        })
        .collect();
    let mut comments = list(many);
    comments["totalCount"] = 33.into();
    let pull = answer(comments, Value::Null, Value::Null);
    let (threads, more) = open_threads(&pull["data"]["repository"]["pullRequest"]);
    assert_eq!(threads.len(), MAX_COMMENTS / MAX_COMMENT);
    assert_eq!(more, 33 - threads.len());
    let last = &threads.last().unwrap().comments[0];
    assert_eq!((last.at.as_str(), last.cut), ("2026-01-01T00:00:29Z", 5));
    assert_eq!(last.body.chars().count(), MAX_COMMENT);
}

#[tokio::test]
async fn why_github_could_not_be_asked_is_said() {
    let (fx, gh, path) = fixture().await;
    let asked = "gh auth login";
    gh.set("view.fails", "error connecting to api.github.com\n");
    gh.set(
        "comments.fails",
        &format!("To get started with GitHub CLI, please run:  {asked}"),
    );
    assert_eq!(
        fx.service.pull_failures(&path).await.unwrap().unwrap_err(),
        "error connecting to api.github.com"
    );
    let reason = fx.service.pull_comments(&path).await.unwrap().unwrap_err();
    assert!(reason.contains("not signed in"), "{reason}");
}

#[tokio::test]
async fn a_branch_without_a_pull_request_has_nothing_to_read() {
    let (fx, gh, path) = fixture().await;
    gh.says("open", &json!([]));
    let error = fx.service.pull_failures(&path).await.unwrap_err();
    assert!(matches!(error, Error::NotFound(_)), "{error}");
    let error = fx.service.pull_comments("/nowhere").await.unwrap_err();
    assert!(matches!(error, Error::NotFound(_)), "{error}");
    let error = fx.service.pull_comments("beside").await.unwrap_err();
    assert!(matches!(error, Error::Invalid(_)), "{error}");
}

#[test]
fn an_address_that_is_not_a_repository_is_not_used() {
    let place = Place::of("https://github.example.com/o/r.x_y/pull/7").unwrap();
    assert_eq!(
        (place.host.as_str(), place.owner.as_str(), &*place.name),
        ("github.example.com", "o", "r.x_y")
    );
    for odd in [
        "",
        "https://github.com",
        "https://github.com/o",
        "https://github.com/-o/r",
        "https://github.com/{owner}/r",
        "file:///o/r",
    ] {
        assert!(Place::of(odd).is_err(), "{odd}");
    }
}
