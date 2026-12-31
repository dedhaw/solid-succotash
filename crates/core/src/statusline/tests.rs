//! Service tests: temporary git repositories, settings files in a temporary
//! "home", and small shell commands standing in for a status line. Nothing
//! here reads or runs what this machine's user has configured.

use std::path::{Path, PathBuf};
use std::process::Command as StdCommand;

use serde_json::json;
use workspace_protocol::statusline::Model;

use super::*;
use crate::{Error, EventBus};

/// Runs git for test setup, ignoring the user's and the system's git config.
fn git(dir: &Path, args: &[&str]) {
    let output = StdCommand::new("git")
        .arg("-C")
        .arg(dir)
        .args([
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .output()
        .expect("git runs");
    assert!(
        output.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&output.stderr)
    );
}

struct Fixture {
    _tmp: tempfile::TempDir,
    /// Canonical, because git reports canonical paths.
    root: PathBuf,
    /// A registered, trusted repository with one commit.
    repo: PathBuf,
    sources: Sources,
    service: Service,
}

impl Fixture {
    async fn new() -> Self {
        Self::with_timeout(Duration::from_secs(10)).await
    }

    async fn with_timeout(timeout: Duration) -> Self {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: root.join("data"),
        };
        let sources = Sources {
            user_dir: Some(root.join("home/.claude")),
            state_file: Some(root.join("home/.claude.json")),
            managed_file: Some(root.join("managed/managed-settings.json")),
        };
        let worktrees = Arc::new(worktrees::Service::new(ctx.clone()));
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git(&repo, &["init", "--quiet", "--initial-branch=main"]);
        std::fs::write(repo.join("README.md"), "hello\n").unwrap();
        git(&repo, &["add", "."]);
        git(&repo, &["commit", "--quiet", "-m", "first"]);
        worktrees.add_repo(repo.to_str().unwrap()).await.unwrap();

        let fixture = Self {
            service: Service::with_sources(ctx, worktrees, sources.clone(), timeout),
            sources,
            repo,
            root,
            _tmp: tmp,
        };
        fixture.trust(&fixture.repo);
        fixture
    }

    fn write(&self, path: PathBuf, value: serde_json::Value) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, value.to_string()).unwrap();
    }

    /// Records that the user accepted Claude Code's trust dialog for `dir`.
    fn trust(&self, dir: &Path) {
        self.write(
            self.sources.state_file.clone().unwrap(),
            json!({ "projects": { dir.to_str().unwrap(): { "hasTrustDialogAccepted": true } } }),
        );
    }

    /// Sets the user's status line command.
    fn user_command(&self, command: &str) {
        self.write(
            self.sources.user_dir.clone().unwrap().join("settings.json"),
            json!({ "statusLine": { "type": "command", "command": command } }),
        );
    }

    async fn run(&self) -> StatusLine {
        self.request(self.for_repo()).await
    }

    fn for_repo(&self) -> StatusLineRequest {
        StatusLineRequest {
            worktree: self.repo.to_string_lossy().into_owned(),
            ..Default::default()
        }
    }

    async fn request(&self, request: StatusLineRequest) -> StatusLine {
        self.service.run(request).await.unwrap()
    }
}

#[tokio::test]
async fn no_configured_status_line_is_an_empty_answer_with_a_reason() {
    let fixture = Fixture::new().await;
    let answer = fixture.run().await;
    assert_eq!(answer.reason, Some(Reason::NotConfigured));
    assert!(answer.message.is_some());
    assert_eq!(answer.source, None);
    assert_eq!((answer.text.as_str(), answer.raw.as_str()), ("", ""));
    assert!(answer.lines.is_empty());
    assert!(!answer.truncated);
}

#[tokio::test]
async fn the_users_command_runs_and_its_output_is_parsed() {
    let fixture = Fixture::new().await;
    fixture.write(
        fixture
            .sources
            .user_dir
            .clone()
            .unwrap()
            .join("settings.json"),
        json!({ "statusLine": {
            "type": "command",
            "command": r"printf '\033[32mmain\033[0m | ci ok\nUsage 18%%\n'",
            "refreshInterval": 15
        }}),
    );

    let answer = fixture.run().await;
    assert_eq!(answer.reason, None, "{:?}", answer.message);
    assert_eq!(answer.source, Some(Source::User));
    assert_eq!(answer.refresh_interval, Some(15));
    assert_eq!(answer.text, "main | ci ok\nUsage 18%");
    assert_eq!(answer.raw, "\u{1b}[32mmain\u{1b}[0m | ci ok\nUsage 18%\n");
    assert_eq!(answer.lines.len(), 2);
    let segments: Vec<&str> = answer.lines[0]
        .segments
        .iter()
        .map(|segment| segment.text.as_str())
        .collect();
    assert_eq!(segments, ["main", "ci ok"]);
    assert_eq!(answer.lines[0].spans[0].fg.as_deref(), Some("green"));
}

#[tokio::test]
async fn the_command_runs_in_the_worktree_and_reads_claude_codes_json_on_stdin() {
    let fixture = Fixture::new().await;
    // Echo the input back, then say where we are and how wide.
    fixture.user_command(r#"cat; printf '\n%s\n%s\n' "$PWD" "$COLUMNS""#);

    let answer = fixture
        .request(StatusLineRequest {
            session_id: Some("ses-1".into()),
            model: Some(Model {
                id: Some("claude-fable-5-2".into()),
                display_name: Some("Fable 5.2".into()),
            }),
            columns: Some(90),
            extra: Some(
                json!({
                    "cost": { "total_cost_usd": 3.2 },
                    "context_window": { "used_percentage": 42 },
                    // Not the client's to choose.
                    "cwd": "/somewhere/else",
                    "workspace": { "current_dir": "/somewhere/else", "git_worktree": "wt" },
                })
                .as_object()
                .unwrap()
                .clone(),
            ),
            ..fixture.for_repo()
        })
        .await;

    assert_eq!(answer.reason, None, "{:?}", answer.message);
    let mut lines = answer.raw.lines();
    let input: serde_json::Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    let repo = fixture.repo.to_str().unwrap();
    assert_eq!(
        input,
        json!({
            "cwd": repo,
            "session_id": "ses-1",
            "model": { "id": "claude-fable-5-2", "display_name": "Fable 5.2" },
            "workspace": {
                "current_dir": repo,
                "project_dir": repo,
                "added_dirs": [],
                "git_worktree": "wt",
            },
            "cost": { "total_cost_usd": 3.2 },
            "context_window": { "used_percentage": 42 },
        })
    );
    assert_eq!(lines.next(), Some(repo));
    assert_eq!(lines.next(), Some("90"));
}

#[tokio::test]
async fn a_request_with_only_the_worktree_still_gives_the_command_valid_input() {
    let fixture = Fixture::new().await;
    fixture.user_command("cat");
    let answer = fixture.run().await;
    let input: serde_json::Value = serde_json::from_str(&answer.raw).unwrap();
    let repo = fixture.repo.to_str().unwrap();
    assert_eq!(
        input,
        json!({
            "cwd": repo,
            "workspace": { "current_dir": repo, "project_dir": repo, "added_dirs": [] },
        })
    );
}

#[tokio::test]
async fn a_linked_worktree_uses_its_own_project_settings_and_the_main_checkouts_trust() {
    let fixture = Fixture::new().await;
    fixture.user_command("echo user");
    let linked = fixture.root.join("linked");
    git(
        &fixture.repo,
        &[
            "worktree",
            "add",
            "--quiet",
            "-b",
            "feature",
            linked.to_str().unwrap(),
        ],
    );
    fixture.write(
        linked.join(".claude/settings.json"),
        json!({ "statusLine": { "type": "command", "command": "basename \"$PWD\"" } }),
    );

    let answer = fixture
        .request(StatusLineRequest {
            worktree: linked.to_string_lossy().into_owned(),
            ..Default::default()
        })
        .await;
    assert_eq!(answer.reason, None, "{:?}", answer.message);
    assert_eq!(answer.source, Some(Source::Project));
    assert_eq!(answer.text, "linked");

    // The main checkout has no project settings, so the user's command runs.
    assert_eq!(fixture.run().await.text, "user");
}

#[tokio::test]
async fn nothing_runs_in_a_repository_claude_code_was_not_told_to_trust() {
    let fixture = Fixture::new().await;
    let marker = fixture.root.join("ran");
    fixture.user_command(&format!("touch '{}'; echo hi", marker.display()));
    // Trust is for some other folder.
    fixture.trust(&fixture.root.join("elsewhere"));

    let answer = fixture.run().await;
    assert_eq!(answer.reason, Some(Reason::Untrusted));
    assert_eq!(answer.source, Some(Source::User));
    assert!(answer.lines.is_empty());
    assert!(!marker.exists(), "the command must not have run");

    fixture.trust(&fixture.repo);
    assert_eq!(fixture.run().await.text, "hi");
    assert!(marker.exists());
}

#[tokio::test]
async fn settings_can_switch_the_status_line_off() {
    let fixture = Fixture::new().await;
    fixture.write(
        fixture
            .sources
            .user_dir
            .clone()
            .unwrap()
            .join("settings.json"),
        json!({
            "disableAllHooks": true,
            "statusLine": { "type": "command", "command": "echo hi" }
        }),
    );
    let answer = fixture.run().await;
    assert_eq!(answer.reason, Some(Reason::Disabled));
    assert!(answer.lines.is_empty());
}

#[tokio::test]
async fn only_worktrees_of_registered_repositories_are_accepted() {
    let fixture = Fixture::new().await;
    let marker = fixture.root.join("ran");
    fixture.user_command(&format!("touch '{}'", marker.display()));

    let stranger = fixture.root.join("stranger");
    std::fs::create_dir_all(&stranger).unwrap();
    git(&stranger, &["init", "--quiet"]);
    std::fs::create_dir_all(fixture.repo.join("sub")).unwrap();

    for path in [
        stranger,
        fixture.repo.join("sub"),
        fixture.root.clone(),
        fixture.root.join("missing"),
    ] {
        let error = fixture
            .service
            .run(StatusLineRequest {
                worktree: path.to_string_lossy().into_owned(),
                ..Default::default()
            })
            .await
            .unwrap_err();
        assert!(
            matches!(error, Error::NotFound(_)),
            "{}: {error:?}",
            path.display()
        );
    }
    assert!(!marker.exists());
}

#[tokio::test]
async fn a_command_that_takes_too_long_times_out_with_what_it_printed() {
    // On a busy machine the shell may not reach its `echo` within the first
    // limit, so a longer one is tried before the test gives up.
    let mut printed = Vec::new();
    for limit in [100, 2_000, 20_000] {
        let fixture = Fixture::with_timeout(Duration::from_millis(limit)).await;
        fixture.user_command("echo early; sleep 600");
        let answer = stopped(fixture.run()).await;
        assert_eq!(answer.reason, Some(Reason::TimedOut));
        assert_eq!(answer.source, Some(Source::User));
        printed.push(answer.text.clone());
        if answer.text == "early" {
            return;
        }
    }
    panic!("what the command printed was never kept: {printed:?}");
}

/// The answer of a run whose command would go on for minutes, or for ever.
/// Getting one at all is what shows the command was stopped: how long that
/// takes depends on the machine, so only a wait of minutes fails.
async fn stopped(run: impl std::future::Future<Output = StatusLine>) -> StatusLine {
    tokio::time::timeout(Duration::from_secs(300), run)
        .await
        .expect("the command is stopped, not waited for")
}

#[tokio::test]
#[ignore = "slow"]
async fn a_command_that_takes_too_long_is_stopped_with_everything_it_started() {
    // On a busy machine the shell may not have started its child within the
    // first limit, so a longer one is tried before the test gives up.
    for limit in [300, 3_000, 30_000] {
        let fixture = Fixture::with_timeout(Duration::from_millis(limit)).await;
        let file = fixture.root.join("child");
        fixture.user_command(&format!(
            "sleep 600 & echo \"$! started\" > '{}'; wait",
            file.display()
        ));

        let answer = stopped(fixture.run()).await;
        assert_eq!(answer.reason, Some(Reason::TimedOut));
        assert!(answer.message.unwrap().contains(&format!("{limit} ms")));

        let said = std::fs::read_to_string(&file).unwrap_or_default();
        if let Some((child, _)) = said.split_once(" started") {
            // Whether it is gone, not whether it did something meanwhile: how
            // soon the daemon gets to stopping it depends on the machine.
            return until_gone(child).await;
        }
    }
    panic!("the command never started its child");
}

/// Waits until a process is gone. `kill -0` asks for it without a signal.
async fn until_gone(pid: &str) {
    for _ in 0..12_000 {
        let there = StdCommand::new("/bin/sh")
            .args(["-c", "kill -0 \"$0\" 2>/dev/null", pid])
            .status()
            .unwrap();
        if !there.success() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    panic!("process {pid}, which the command started, was not stopped");
}

#[tokio::test]
async fn a_failing_command_is_reported_with_what_it_printed() {
    let fixture = Fixture::new().await;
    fixture.user_command(r"echo partial; printf '\033[31mboom\033[0m\nmore\n' >&2; exit 3");
    let answer = fixture.run().await;
    assert_eq!(answer.reason, Some(Reason::Failed));
    assert_eq!(
        answer.message.as_deref(),
        Some("the status line command exited with code 3: boom")
    );
    assert_eq!(answer.text, "partial");

    fixture.user_command("definitely-not-a-command-xyz");
    let answer = fixture.run().await;
    assert_eq!(answer.reason, Some(Reason::Failed));
    assert!(answer.lines.is_empty());
}

#[tokio::test]
async fn a_command_that_prints_nothing_is_empty_not_an_error() {
    let fixture = Fixture::new().await;
    fixture.user_command("true");
    let answer = fixture.run().await;
    assert_eq!(answer.reason, Some(Reason::Empty));
    assert_eq!(answer.source, Some(Source::User));

    // One that ignores its input and exits at once is fine too.
    fixture.user_command("exec echo ok <&-");
    assert_eq!(fixture.run().await.text, "ok");
}

#[tokio::test]
async fn endless_output_is_cut_and_the_command_stopped() {
    let fixture = Fixture::new().await;
    fixture.user_command("yes 'a line of status'");
    let answer = stopped(fixture.run()).await;
    assert!(answer.truncated);
    assert_eq!(answer.reason, None);
    assert!(answer.raw.len() <= MAX_OUTPUT_BYTES);
    assert!(answer.raw.ends_with('\n'));
    assert_eq!(answer.lines[0].text, "a line of status");
}

#[tokio::test]
async fn a_command_that_ends_badly_without_a_word_still_says_how_it_ended() {
    let fixture = Fixture::new().await;
    for (command, message) in [
        ("exit 3", "the status line command exited with code 3"),
        (
            "kill -9 $$",
            "the status line command was ended by a signal",
        ),
    ] {
        fixture.user_command(command);
        let answer = fixture.run().await;
        assert_eq!(answer.reason, Some(Reason::Failed));
        assert_eq!(answer.message.as_deref(), Some(message));
    }
}

#[tokio::test]
async fn a_command_that_cannot_be_started_is_reported() {
    let fixture = Fixture::new().await;
    // Longer than any system takes as one argument.
    fixture.user_command(&format!("echo {}", "x".repeat(8 * 1024 * 1024)));
    let answer = fixture.run().await;
    assert_eq!(answer.reason, Some(Reason::Failed));
    assert_eq!(answer.source, Some(Source::User));
    let message = answer.message.unwrap();
    assert!(
        message.starts_with("could not run the status line command: "),
        "{message}"
    );
}

/// A status line may leave a helper running. One that keeps the error output
/// open must not hold up the answer.
#[tokio::test]
async fn a_helper_left_running_does_not_hold_up_the_answer() {
    let fixture = Fixture::new().await;
    let hold = fixture.root.join("hold");
    std::fs::write(&hold, "").unwrap();
    // The helper runs until the file is gone, at the latest with the fixture.
    fixture.user_command(&format!(
        "(while [ -e '{}' ]; do sleep 0.05; done) >/dev/null & echo ready",
        hold.display()
    ));
    let answer = stopped(fixture.run()).await;
    assert!(hold.exists());
    std::fs::remove_file(&hold).unwrap();
    assert_eq!(answer.reason, None);
    assert_eq!(answer.text, "ready");
}

#[tokio::test]
async fn a_model_with_neither_id_nor_name_is_left_out_of_the_input() {
    let fixture = Fixture::new().await;
    fixture.user_command("cat");
    let mut request = fixture.for_repo();
    request.model = Some(Model {
        id: None,
        display_name: None,
    });
    let answer = fixture.request(request).await;
    let input: serde_json::Value = serde_json::from_str(&answer.text).unwrap();
    assert!(input.get("model").is_none(), "{input}");
}
