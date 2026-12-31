//! These tests start real, short-lived processes on real ptys. Nothing here
//! asserts on a fixed sleep: every wait is "until it happens, or fail after
//! `PATIENCE`". Every test ends with its process exited (asserted through the
//! `exited` event), so none outlives the test.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::time::Duration;

use tokio::sync::broadcast;
use tokio::time::timeout;
use workspace_protocol::agents::AgentState;
use workspace_protocol::terminal::CreateTerminal;
use workspace_protocol::Event;

use super::*;

const PATIENCE: Duration = Duration::from_secs(20);

struct Fixture {
    service: Service,
    events: broadcast::Receiver<Event>,
    dir: tempfile::TempDir,
}

fn fixture() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let events = ctx.events.subscribe();
    Fixture {
        service: Service::new(ctx),
        events,
        dir,
    }
}

fn context(dir: &tempfile::TempDir) -> Context {
    Context {
        events: EventBus::new(),
        data_dir: dir.path().join("data"),
    }
}

impl Fixture {
    fn cwd(&self) -> String {
        // Canonical, because the temp dir is behind a symlink on macOS.
        self.dir
            .path()
            .canonicalize()
            .unwrap()
            .to_string_lossy()
            .into_owned()
    }

    fn sh(&self, script: &str) -> CreateTerminal {
        CreateTerminal {
            cwd: Some(self.cwd()),
            program: Some("/bin/sh".into()),
            args: vec!["-c".into(), script.into()],
            ..Default::default()
        }
    }

    /// The next `terminal` event of `kind` for terminal `id`.
    async fn event(&mut self, kind: &str, id: &str) -> Event {
        let wait = async {
            loop {
                let event = self.events.recv().await.expect("event bus stays open");
                if event.topic == "terminal" && event.kind == kind && event.payload["id"] == id {
                    return event;
                }
            }
        };
        timeout(PATIENCE, wait)
            .await
            .unwrap_or_else(|_| panic!("no terminal/{kind} event for {id} within {PATIENCE:?}"))
    }

    /// Waits for the exit and returns the exit code from the event.
    async fn exit_code(&mut self, id: &str) -> Option<i64> {
        let event = self.event("exited", id).await;
        assert!(
            event.payload.get("exit_code").is_some(),
            "exited payload has an exit_code key: {}",
            event.payload
        );
        event.payload["exit_code"].as_i64()
    }
}

/// Everything the terminal has printed so far plus what it prints next, until
/// `done` is satisfied. Panics with what was seen if that takes too long.
async fn output_until(attachment: &mut Attachment, done: impl Fn(&str) -> bool) -> String {
    let mut seen = std::mem::take(&mut attachment.scrollback);
    let wait = async {
        loop {
            if done(&String::from_utf8_lossy(&seen)) {
                return;
            }
            match attachment.output.recv().await {
                Some(Output::Data(bytes)) => seen.extend_from_slice(&bytes),
                Some(Output::Reset(bytes)) => seen = bytes,
                Some(Output::Exited(_)) => {}
                None => std::future::pending().await,
            }
        }
    };
    let finished = timeout(PATIENCE, wait).await.is_ok();
    let text = String::from_utf8_lossy(&seen).into_owned();
    assert!(finished, "expected output did not arrive; saw {text:?}");
    text
}

#[tokio::test]
async fn runs_a_program_and_reports_output_exit_code_and_events() {
    let mut fx = fixture();
    let created = fx.service.create(fx.sh("printf hello")).unwrap();
    assert_eq!(created.title, "sh");
    assert_eq!(created.cwd, fx.cwd());
    assert!(!created.shell, "a named program is not the user's shell");

    let event = fx.event("created", &created.id).await;
    assert_eq!(
        event.payload,
        serde_json::json!({ "id": created.id, "title": "sh", "cwd": fx.cwd() })
    );
    assert_eq!(fx.exit_code(&created.id).await, Some(0));

    // A client attaching after the process ended still gets what it printed.
    let attachment = fx.service.attach(&created.id).unwrap();
    assert_eq!(String::from_utf8_lossy(&attachment.scrollback), "hello");
    assert_eq!(attachment.exit, Some(Some(0)));

    let listed = fx.service.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, created.id);
    assert!(!listed[0].running);
    assert_eq!(listed[0].exit_code, Some(0));
}

#[tokio::test]
async fn records_a_non_zero_exit_code() {
    let mut fx = fixture();
    let created = fx.service.create(fx.sh("exit 3")).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, Some(3));
    let info = fx.service.get(&created.id).unwrap();
    assert!(!info.running);
    assert_eq!(info.exit_code, Some(3));
}

#[tokio::test]
async fn output_arrives_before_the_exit_for_attached_clients() {
    let mut fx = fixture();
    // Held open by `read` until we attach, so the output is seen live.
    let created = fx
        .service
        .create(fx.sh("read line; printf 'got:%s' \"$line\"; exit 4"))
        .unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    assert_eq!(attachment.exit, None);
    fx.service.write(&created.id, b"abc\n").unwrap();

    let mut seen = attachment.scrollback.clone();
    let exit = timeout(PATIENCE, async {
        loop {
            match attachment.output.recv().await.unwrap() {
                Output::Data(bytes) => seen.extend_from_slice(&bytes),
                Output::Reset(bytes) => seen = bytes,
                Output::Exited(code) => return code,
            }
        }
    })
    .await
    .expect("exit within the timeout");
    assert_eq!(exit, Some(4));
    let text = String::from_utf8_lossy(&seen);
    assert!(text.contains("got:abc"), "saw {text:?}");
    assert_eq!(fx.exit_code(&created.id).await, Some(4));
}

#[tokio::test]
async fn input_reaches_the_process_and_kill_ends_it_with_a_null_exit_code() {
    let mut fx = fixture();
    let created = fx
        .service
        .create(CreateTerminal {
            cwd: Some(fx.cwd()),
            program: Some("cat".into()),
            title: Some("  echo chamber  ".into()),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(created.title, "echo chamber");
    assert!(created.running);

    let mut attachment = fx.service.attach(&created.id).unwrap();
    fx.service.write(&created.id, b"ping\n").unwrap();
    // Once echoed by the pty, once printed back by cat.
    let text = output_until(&mut attachment, |text| text.matches("ping").count() >= 2).await;
    assert!(text.contains("ping"), "saw {text:?}");
    assert!(fx.service.get(&created.id).unwrap().running);

    fx.service.kill(&created.id).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, None);
    let info = fx.service.get(&created.id).unwrap();
    assert!(!info.running, "a killed terminal stays listed as exited");
    assert_eq!(info.exit_code, None);

    // Killing or writing to a terminal that already ended is not an error.
    fx.service.kill(&created.id).unwrap();
    fx.service.write(&created.id, b"too late\n").unwrap();
}

#[tokio::test]
async fn a_terminal_says_when_it_last_printed_or_was_typed_into() {
    let fx = fixture();
    let started = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64;
    // Waits for a line without printing anything, then prints.
    let quiet = fx
        .service
        .create(fx.sh("stty -echo; read line; echo done; read line"))
        .unwrap();
    assert_eq!(fx.service.last_activity_ms(&quiet.id), None);
    assert_eq!(fx.service.last_activity_ms("no-such-terminal"), None);

    // Typing counts, at once.
    fx.service.write(&quiet.id, b"go\n").unwrap();
    let typed = fx.service.last_activity_ms(&quiet.id).unwrap();
    assert!(typed >= started);

    // So does what the process prints.
    let mut attachment = fx.service.attach(&quiet.id).unwrap();
    output_until(&mut attachment, |text| text.contains("done")).await;
    assert!(fx.service.last_activity_ms(&quiet.id).unwrap() >= typed);
}

#[tokio::test]
async fn kill_ends_a_process_that_ignores_hang_up() {
    let mut fx = fixture();
    let created = fx
        .service
        .create(fx.sh("trap '' HUP; printf ready; while :; do sleep 1; done"))
        .unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("ready")).await;

    fx.service.kill(&created.id).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, None);
}

/// True while a process with this id exists (running or not yet reaped).
#[cfg(unix)]
fn process_exists(pid: &str) -> bool {
    std::process::Command::new("kill")
        .args(["-0", pid])
        .stderr(std::process::Stdio::null())
        .status()
        .expect("kill can be run")
        .success()
}

#[cfg(unix)]
#[tokio::test]
async fn remove_also_ends_what_the_process_started() {
    let mut fx = fixture();
    // The shell ignores the hang-up, and so does the child it started (an
    // ignored signal is inherited). Killing only the shell would leave the
    // child running with no terminal and nobody to stop it.
    let created = fx
        .service
        .create(fx.sh("trap '' HUP; sleep 600 & echo \"child:$!:\"; wait"))
        .unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    let text = output_until(&mut attachment, |text| text.contains(":\r\n")).await;
    let pid = text.split(':').nth(1).unwrap().to_owned();
    assert!(
        process_exists(&pid),
        "the child {pid} is running; saw {text:?}"
    );

    fx.service.remove(&created.id).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, None);
    let gone = timeout(PATIENCE, async {
        while process_exists(&pid) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    if gone.is_err() {
        // Do not leave it behind when the test fails.
        let _ = std::process::Command::new("kill")
            .args(["-9", &pid])
            .status();
        panic!("the child process {pid} outlived its terminal");
    }
}

/// Starts a command that runs a `sleep` in a process group of its own, as
/// Codex does with each shell command, and returns the terminal's id and the
/// sleep's process id.
#[cfg(unix)]
async fn with_a_child_in_its_own_group(fx: &Fixture) -> (String, String) {
    let created = fx
        .service
        .create(fx.sh("set -m; sleep 600 & echo \"child:$!:\"; wait"))
        .unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    let text = output_until(&mut attachment, |text| text.contains(":\r\n")).await;
    let pid = text.split(':').nth(1).unwrap().to_owned();
    assert!(process_exists(&pid), "{pid} is running; saw {text:?}");
    (created.id, pid)
}

/// Fails, and ends the process, when it is still there after a while.
#[cfg(unix)]
async fn ends(pid: &str) {
    let gone = timeout(PATIENCE, async {
        while process_exists(pid) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await;
    if gone.is_err() {
        let _ = std::process::Command::new("kill")
            .args(["-9", pid])
            .status();
        panic!("the child process {pid} outlived its terminal");
    }
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn stopping_a_command_ends_a_child_in_a_process_group_of_its_own() {
    let mut fx = fixture();
    let (id, pid) = with_a_child_in_its_own_group(&fx).await;
    fx.service.kill(&id).unwrap();
    assert_eq!(fx.exit_code(&id).await, None);
    ends(&pid).await;
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn shutdown_ends_commands_and_what_they_started_before_it_returns() {
    let fx = fixture();
    let (_, pid) = with_a_child_in_its_own_group(&fx).await;
    let pid: i32 = pid.parse().unwrap();
    assert!(family::member(pid).is_some());
    fx.service.shutdown();
    // Killed, and collected or not yet.
    let killed = family::member(pid);
    family::wait_until_gone(
        killed.as_slice(),
        std::time::Instant::now() + Duration::from_secs(5),
    );
    assert_eq!(family::member(pid), None);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[test]
fn a_family_is_everything_a_process_started_and_not_itself() {
    let mut parent = std::process::Command::new("/bin/sh")
        .args(["-c", "sh -c 'sleep 600; :' & wait"])
        .spawn()
        .unwrap();
    let pid = i32::try_from(parent.id()).unwrap();
    // The inner shell and its sleep, once both have started.
    let deadline = std::time::Instant::now() + PATIENCE;
    while family::descendants(pid).len() < 2 && std::time::Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(10));
    }
    let found = family::descendants(pid);
    assert_eq!(found.len(), 2);
    assert!(!found.contains(&family::member(pid).unwrap()));

    family::kill(&found);
    parent.wait().unwrap();
    family::wait_until_gone(&found, std::time::Instant::now() + PATIENCE);
    assert!(family::descendants(pid).is_empty());
    assert!(family::descendants(0).is_empty());
    assert_eq!(family::member(pid), None);
}

#[tokio::test]
async fn a_burst_of_output_reaches_an_attached_client_whole_and_in_order() {
    let mut fx = fixture();
    // Held by `read` until the client is attached, so all of it is live.
    let created = fx.service.create(fx.sh("read go; seq 1 20000")).unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    fx.service.write(&created.id, b"\n").unwrap();

    let mut seen = std::mem::take(&mut attachment.scrollback);
    let mut pieces = 0;
    timeout(PATIENCE, async {
        loop {
            match attachment.output.recv().await.unwrap() {
                Output::Data(bytes) => seen.extend_from_slice(&bytes),
                Output::Reset(bytes) => seen = bytes,
                Output::Exited(_) => return,
            }
            pieces += 1;
        }
    })
    .await
    .expect("the burst ends in time");

    // Compared line by line: under load the pty layer now and then writes a
    // line ending as "\r\r\n", which no terminal shows differently.
    let text = String::from_utf8_lossy(&seen);
    let lines: Vec<&str> = text
        .lines()
        .map(|line| line.trim_end_matches('\r'))
        .collect();
    let expected: Vec<String> = (1..=20000).map(|n| n.to_string()).collect();
    // The echoed newline that released `read` comes first.
    assert_eq!(lines.first(), Some(&""));
    assert!(
        lines[1..] == expected[..],
        "{} lines arrived in {pieces} pieces, expected 20000",
        lines.len() - 1
    );
    assert_eq!(fx.exit_code(&created.id).await, Some(0));
}

#[tokio::test]
async fn a_client_that_falls_behind_the_scrollback_is_reset_instead_of_given_a_gap() {
    let mut fx = fixture();
    let created = fx.service.create(fx.sh("read go; seq 1 80000")).unwrap();
    let mut slow = fx.service.attach(&created.id).unwrap();
    fx.service.write(&created.id, b"\n").unwrap();
    // The client reads nothing while about twice the scrollback is printed.
    assert_eq!(fx.exit_code(&created.id).await, Some(0));

    let Some(Output::Reset(bytes)) = slow.output.recv().await else {
        panic!("expected a reset for a client that missed output");
    };
    // What it gets is exactly what a client attaching now would get.
    assert_eq!(bytes.len(), SCROLLBACK_BYTES);
    let text = String::from_utf8_lossy(&bytes);
    assert!(
        text.trim_end().ends_with("\n80000"),
        "ends with the last line"
    );
    assert_eq!(bytes, fx.service.attach(&created.id).unwrap().scrollback);
    assert_eq!(slow.output.recv().await, Some(Output::Exited(Some(0))));

    // Once the terminal is removed there is nothing more to wait for.
    fx.service.remove(&created.id).unwrap();
    assert_eq!(timeout(PATIENCE, slow.output.recv()).await, Ok(None));
}

#[tokio::test]
async fn a_client_gets_the_modes_a_program_set_long_ago() {
    let mut fx = fixture();
    // Bracketed paste and mouse reports once, then more than the scrollback.
    let script = "printf '\\033[?2004h\\033[?1003h'; seq 1 80000";
    let created = fx.service.create(fx.sh(script)).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, Some(0));
    let replay = fx.service.attach(&created.id).unwrap().scrollback;
    let start = String::from_utf8_lossy(&replay[..32]).into_owned();
    assert!(start.starts_with("\x1b[?1003h\x1b[?2004h"), "{start:?}");
}

#[tokio::test]
async fn remove_kills_the_process_and_forgets_the_terminal() {
    let mut fx = fixture();
    let created = fx
        .service
        .create(CreateTerminal {
            cwd: Some(fx.cwd()),
            program: Some("cat".into()),
            ..Default::default()
        })
        .unwrap();
    fx.service.remove(&created.id).unwrap();
    assert!(fx.service.list().is_empty());
    assert_eq!(fx.exit_code(&created.id).await, None);
    assert!(matches!(
        fx.service.remove(&created.id),
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
async fn dropping_the_service_kills_its_processes() {
    let mut fx = fixture();
    let created = fx
        .service
        .create(CreateTerminal {
            cwd: Some(fx.cwd()),
            program: Some("cat".into()),
            ..Default::default()
        })
        .unwrap();
    let Fixture {
        service,
        events,
        dir,
    } = fx;
    drop(service);
    fx = Fixture {
        service: Service::new(Context {
            events: EventBus::new(),
            data_dir: dir.path().join("other"),
        }),
        events,
        dir,
    };
    assert_eq!(fx.exit_code(&created.id).await, None);
}

#[tokio::test]
async fn sets_term_passes_env_and_starts_in_the_requested_directory() {
    let mut fx = fixture();
    let mut request = fx.sh("printf '%s|%s|%s' \"$TERM\" \"$WORKSPACE_TEST\" \"$(pwd -P)\"");
    request.env = BTreeMap::from([("WORKSPACE_TEST".into(), "it works".into())]);
    let created = fx.service.create(request).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, Some(0));
    let attachment = fx.service.attach(&created.id).unwrap();
    assert_eq!(
        String::from_utf8_lossy(&attachment.scrollback),
        format!("xterm-256color|it works|{}", fx.cwd())
    );
}

#[tokio::test]
async fn says_which_terminal_it_is_and_has_a_locale() {
    let mut fx = fixture();
    let request = fx
        .sh("printf '%s|%s|%s' \"$TERM_PROGRAM\" \"$COLORTERM\" \"${LC_ALL:-${LC_CTYPE:-$LANG}}\"");
    let created = fx.service.create(request).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, Some(0));
    let attachment = fx.service.attach(&created.id).unwrap();
    let printed = String::from_utf8_lossy(&attachment.scrollback).into_owned();
    let fields: Vec<&str> = printed.split('|').collect();
    assert_eq!(fields[..2], ["Workspace", "truecolor"], "{printed}");
    // The daemon's own locale if it has one, otherwise a UTF-8 one.
    assert!(!fields[2].is_empty(), "{printed}");
}

#[tokio::test]
async fn starts_at_the_requested_size_and_resizes() {
    let mut fx = fixture();
    let mut request = fx.sh("stty size; read line; stty size");
    request.cols = Some(100);
    request.rows = Some(30);
    let created = fx.service.create(request).unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("30 100")).await;

    fx.service.resize(&created.id, 132, 50).unwrap();
    fx.service.write(&created.id, b"\n").unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("50 132")).await;
    assert_eq!(fx.exit_code(&created.id).await, Some(0));

    assert!(matches!(
        fx.service.resize(&created.id, 0, 24),
        Err(Error::Invalid(_))
    ));
    assert!(matches!(
        fx.service.resize("nope", 80, 24),
        Err(Error::NotFound(_))
    ));
}

#[tokio::test]
async fn opens_the_default_shell_as_a_login_shell_when_no_program_is_given() {
    let mut fx = fixture();
    // Point the shell and its home at fixtures, so the developer's own shell
    // and startup files are never involved.
    let created = fx
        .service
        .create(CreateTerminal {
            cwd: Some(fx.cwd()),
            env: BTreeMap::from([
                ("SHELL".into(), "/bin/sh".into()),
                ("HOME".into(), fx.cwd()),
                ("ENV".into(), String::new()),
            ]),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(created.title, "sh");
    assert!(created.shell);
    assert!(fx.service.list()[0].shell);

    let mut attachment = fx.service.attach(&created.id).unwrap();
    // `$0` of a login shell starts with a dash.
    fx.service
        .write(&created.id, b"printf 'argv0=<%s>\\n' \"$0\"; exit 7\n")
        .unwrap();
    let text = output_until(&mut attachment, |text| text.contains("argv0=<-")).await;
    assert!(text.contains("argv0=<-sh>"), "saw {text:?}");
    assert_eq!(fx.exit_code(&created.id).await, Some(7));
}

#[tokio::test]
async fn spawner_runs_the_requested_program_and_returns_the_terminal_id() {
    let mut fx = fixture();
    let spawner: &dyn Spawner = &fx.service;
    let id = spawner
        .spawn(SpawnRequest {
            cwd: fx.dir.path().canonicalize().unwrap(),
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "printf \"$AGENT\"; exit 5".into()],
            env: vec![("AGENT".into(), "claude".into())],
            title: Some("Claude Code".into()),
            reports: false,
        })
        .await
        .unwrap();

    let created = fx.event("created", &id).await;
    assert_eq!(created.payload["title"], "Claude Code");
    assert_eq!(fx.exit_code(&id).await, Some(5));
    let attachment = fx.service.attach(&id).unwrap();
    assert_eq!(String::from_utf8_lossy(&attachment.scrollback), "claude");
    assert_eq!(fx.service.get(&id).unwrap().title, "Claude Code");
}

#[tokio::test]
async fn lists_terminals_oldest_first() {
    let mut fx = fixture();
    let mut ids = Vec::new();
    for _ in 0..4 {
        ids.push(fx.service.create(fx.sh("exit 0")).unwrap().id);
    }
    let listed: Vec<_> = fx.service.list().into_iter().map(|info| info.id).collect();
    assert_eq!(listed, ids);

    // Exits arrive in any order; wait for all four.
    let mut running: std::collections::HashSet<_> = ids.into_iter().collect();
    timeout(PATIENCE, async {
        while !running.is_empty() {
            let event = fx.events.recv().await.unwrap();
            if event.kind == "exited" {
                running.remove(event.payload["id"].as_str().unwrap());
            }
        }
    })
    .await
    .expect("every terminal exits");
    assert!(fx.service.list().iter().all(|info| !info.running));
}

#[tokio::test]
async fn rejects_bad_requests_without_starting_anything() {
    let fx = fixture();
    let invalid = |request: CreateTerminal| {
        let result = fx.service.create(request);
        assert!(
            matches!(result, Err(Error::Invalid(_))),
            "expected Invalid, got {result:?}"
        );
    };

    let missing = format!("{}/does-not-exist", fx.cwd());
    invalid(CreateTerminal {
        cwd: Some(missing),
        ..fx.sh("exit 0")
    });
    invalid(CreateTerminal {
        cwd: Some("relative/path".into()),
        ..fx.sh("exit 0")
    });
    invalid(CreateTerminal {
        program: Some("workspace-no-such-program".into()),
        ..fx.sh("exit 0")
    });
    invalid(CreateTerminal {
        program: Some(String::new()),
        ..fx.sh("exit 0")
    });
    invalid(CreateTerminal {
        program: None,
        ..fx.sh("exit 0")
    });
    invalid(CreateTerminal {
        cols: Some(0),
        ..fx.sh("exit 0")
    });
    invalid(CreateTerminal {
        rows: Some(5000),
        ..fx.sh("exit 0")
    });
    invalid(CreateTerminal {
        env: BTreeMap::from([("A=B".into(), "c".into())]),
        ..fx.sh("exit 0")
    });

    assert!(fx.service.list().is_empty());
    assert!(matches!(fx.service.get("nope"), Err(Error::NotFound(_))));
    assert!(matches!(fx.service.kill("nope"), Err(Error::NotFound(_))));
    assert!(matches!(
        fx.service.write("nope", b"x"),
        Err(Error::NotFound(_))
    ));
    assert!(matches!(fx.service.attach("nope"), Err(Error::NotFound(_))));
}

// ---------------------------------------------------------------------------
// Coming back after a restart. "Restart" here is what the daemon does: the
// service is shut down and dropped, and a new one is built on the same data
// directory. Output is written with `flush`, never by waiting for the
// background save, except in the one test that is about that.

/// A fixture whose service can be restarted on the same data directory, and
/// whose shells are `/bin/sh` with a home inside the fixture.
struct Restartable {
    fx: Fixture,
    ctx: Context,
}

fn restartable() -> Restartable {
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let events = ctx.events.subscribe();
    let service = Service::with_options(ctx.clone(), options(&dir));
    Restartable {
        fx: Fixture {
            service,
            events,
            dir,
        },
        ctx,
    }
}

fn shell_env(dir: &tempfile::TempDir) -> Vec<(String, String)> {
    let home = dir.path().canonicalize().unwrap();
    vec![
        ("SHELL".into(), "/bin/sh".into()),
        ("HOME".into(), home.to_string_lossy().into_owned()),
        ("ENV".into(), String::new()),
    ]
}

fn options(dir: &tempfile::TempDir) -> Options {
    Options {
        save_debounce: None,
        restored_shell_env: shell_env(dir),
        ..Options::default()
    }
}

impl Restartable {
    /// Ends the service the way the daemon does when it stops (or, with
    /// `shutdown` false, the way a daemon that is simply dropped does) and
    /// builds a new one on the same data directory.
    fn restart(&mut self, shutdown: bool) {
        let elsewhere = Context {
            events: EventBus::new(),
            data_dir: self.fx.dir.path().join("elsewhere"),
        };
        let old = std::mem::replace(&mut self.fx.service, Service::new(elsewhere));
        if shutdown {
            old.shutdown();
        }
        drop(old);
        self.fx.service = Service::with_options(self.ctx.clone(), options(&self.fx.dir));
    }

    fn shell(&self) -> CreateTerminal {
        CreateTerminal {
            cwd: Some(self.fx.cwd()),
            env: shell_env(&self.fx.dir).into_iter().collect(),
            ..Default::default()
        }
    }

    fn saved_files(&self) -> Vec<String> {
        let mut names: Vec<String> = match std::fs::read_dir(self.ctx.data_dir.join("terminal")) {
            Ok(entries) => entries
                .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
                .collect(),
            Err(_) => Vec::new(),
        };
        names.sort();
        names
    }

    /// Waits until the process terminal `id` had before the restart is gone.
    /// How it went is not asserted: the service going away hangs up on it and
    /// kills it, and which of the two it notices first is a matter of timing.
    async fn old_process_ended(&mut self, id: &str) {
        self.fx.event("exited", id).await;
    }

    fn saved_log(&self, id: &str) -> String {
        let path = self.ctx.data_dir.join(format!("terminal/{id}.log"));
        String::from_utf8_lossy(&std::fs::read(path).unwrap()).into_owned()
    }

    fn saved_meta(&self, id: &str) -> serde_json::Value {
        let path = self.ctx.data_dir.join(format!("terminal/{id}.json"));
        serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap()
    }
}

#[tokio::test]
async fn a_running_shell_comes_back_running_under_the_same_id_with_its_scrollback() {
    let mut rx = restartable();
    let created = rx.fx.service.create(rx.shell()).unwrap();
    let mut attachment = rx.fx.service.attach(&created.id).unwrap();
    rx.fx
        .service
        .write(&created.id, b"echo before-$((40+2))\n")
        .unwrap();
    output_until(&mut attachment, |text| text.contains("before-42")).await;
    rx.fx.service.flush();

    rx.restart(true);
    // The old shell died with the old service.
    rx.old_process_ended(&created.id).await;

    let listed = rx.fx.service.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, created.id);
    assert_eq!(listed[0].title, created.title);
    assert_eq!(listed[0].cwd, created.cwd);
    assert!(listed[0].running, "the shell is running again");
    assert!(listed[0].shell);

    // What it showed before is replayed, then a line saying what happened,
    // and the new shell works.
    let mut attachment = rx.fx.service.attach(&created.id).unwrap();
    assert_eq!(attachment.exit, None);
    rx.fx
        .service
        .write(&created.id, b"echo after-$((1+1)); pwd\n")
        .unwrap();
    let cwd = rx.fx.cwd();
    let text = output_until(&mut attachment, |text| {
        text.contains("after-2") && text.contains(&format!("{cwd}\r\n"))
    })
    .await;
    let before = text.find("before-42").expect("old output is replayed");
    let note = text.find("[restored: new shell]").expect("a note says so");
    let after = text.find("after-2").unwrap();
    assert!(before < note && note < after, "saw {text:?}");

    rx.fx.service.remove(&created.id).unwrap();
    assert_eq!(rx.fx.exit_code(&created.id).await, None);
}

#[tokio::test]
async fn a_restored_shell_starts_at_home_when_its_directory_is_gone() {
    let mut rx = restartable();
    let gone = rx.fx.dir.path().canonicalize().unwrap().join("gone");
    std::fs::create_dir(&gone).unwrap();
    let mut request = rx.shell();
    request.cwd = Some(gone.to_string_lossy().into_owned());
    let created = rx.fx.service.create(request).unwrap();
    let mut attachment = rx.fx.service.attach(&created.id).unwrap();
    // The sum is only in what the shell prints, not in the echo of the input.
    rx.fx
        .service
        .write(&created.id, b"echo here-$((1+1))\n")
        .unwrap();
    output_until(&mut attachment, |text| text.contains("here-2")).await;
    rx.fx.service.flush();
    assert!(rx.saved_log(&created.id).contains("here-2"));

    rx.restart(true);
    rx.old_process_ended(&created.id).await;
    std::fs::remove_dir(&gone).unwrap();
    rx.restart(true);
    rx.old_process_ended(&created.id).await;

    let info = rx.fx.service.get(&created.id).unwrap();
    assert!(info.running);
    let home = dirs::home_dir().unwrap();
    assert_eq!(info.cwd, home.to_string_lossy());
    let attachment = rx.fx.service.attach(&created.id).unwrap();
    let text = String::from_utf8_lossy(&attachment.scrollback).into_owned();
    let old = text
        .find("here-2")
        .expect("old output survives two restarts");
    let note = text
        .find("is gone)]")
        .expect("a note says why it is at home");
    assert!(old < note, "saw {text:?}");

    rx.fx.service.remove(&created.id).unwrap();
    assert_eq!(rx.fx.exit_code(&created.id).await, None);
}

/// A client is told about output only after it is marked as unsaved, so a
/// flush made the moment a client has seen something always writes it. The
/// first thing a new terminal shows is the case with no earlier mark to
/// hide a missing one.
#[tokio::test]
async fn output_a_client_has_seen_is_written_by_the_next_flush() {
    let mut rx = restartable();
    for round in 0..20 {
        let created = rx
            .fx
            .service
            .create(rx.fx.sh(&format!("printf seen-{round}; read line")))
            .unwrap();
        let mut attachment = rx.fx.service.attach(&created.id).unwrap();
        let wanted = format!("seen-{round}");
        output_until(&mut attachment, |text| text.contains(&wanted)).await;
        rx.fx.service.flush();
        assert_eq!(rx.saved_log(&created.id), wanted);
        rx.fx.service.remove(&created.id).unwrap();
        assert_eq!(rx.fx.exit_code(&created.id).await, None);
    }
}

#[tokio::test]
async fn a_shell_that_had_shown_nothing_still_says_why_it_is_at_home() {
    let mut rx = restartable();
    // As saved by a daemon that stopped before the shell printed anything.
    let dir = rx.ctx.data_dir.join("terminal");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(
        dir.join("quiet.json"),
        br#"{"id":"quiet","title":"sh","cwd":"/no/such/folder","shell":true,"seq":0}"#,
    )
    .unwrap();

    rx.restart(true);
    let info = rx.fx.service.get("quiet").unwrap();
    assert!(info.running);
    assert_eq!(info.cwd, dirs::home_dir().unwrap().to_string_lossy());
    let attachment = rx.fx.service.attach("quiet").unwrap();
    let text = String::from_utf8_lossy(&attachment.scrollback).into_owned();
    assert!(
        text.starts_with("\x1b[2m[restored: new shell (\"/no/such/folder\" is gone)]"),
        "saw {text:?}"
    );

    rx.fx.service.remove("quiet").unwrap();
    assert_eq!(rx.fx.exit_code("quiet").await, None);
}

#[tokio::test]
async fn ended_terminals_and_commands_come_back_ended_and_are_never_run_again() {
    let mut rx = restartable();
    // A command that ended by itself, a shell that ended, and a command that
    // is still running when the daemon stops.
    let ended = rx
        .fx
        .service
        .create(rx.fx.sh("printf done; exit 3"))
        .unwrap();
    assert_eq!(rx.fx.exit_code(&ended.id).await, Some(3));
    let shell = rx.fx.service.create(rx.shell()).unwrap();
    rx.fx.service.write(&shell.id, b"exit 4\n").unwrap();
    assert_eq!(rx.fx.exit_code(&shell.id).await, Some(4));
    let marker = rx.fx.dir.path().join("ran");
    let busy = rx
        .fx
        .service
        .create(rx.fx.sh(&format!(
            "echo x >> '{}'; printf busy; exec sleep 600",
            marker.display()
        )))
        .unwrap();
    let mut attachment = rx.fx.service.attach(&busy.id).unwrap();
    output_until(&mut attachment, |text| text.contains("busy")).await;
    rx.fx.service.flush();

    rx.restart(true);
    rx.old_process_ended(&busy.id).await;

    let listed = rx.fx.service.list();
    let ids: Vec<&str> = listed.iter().map(|info| info.id.as_str()).collect();
    assert_eq!(ids, [&ended.id, &shell.id, &busy.id], "the order is kept");
    assert!(listed.iter().all(|info| !info.running));
    assert_eq!(listed[0].exit_code, Some(3));
    assert_eq!(listed[1].exit_code, Some(4));
    assert!(listed[1].shell);
    assert_eq!(listed[2].exit_code, None, "cut off counts as killed");
    assert_eq!(listed[2].title, busy.title);
    assert_eq!(listed[2].cwd, busy.cwd);

    let attachment = rx.fx.service.attach(&ended.id).unwrap();
    assert_eq!(String::from_utf8_lossy(&attachment.scrollback), "done");
    assert_eq!(attachment.exit, Some(Some(3)));
    let attachment = rx.fx.service.attach(&busy.id).unwrap();
    assert!(String::from_utf8_lossy(&attachment.scrollback).starts_with("busy"));
    assert_eq!(attachment.exit, Some(None));
    assert_eq!(
        std::fs::read_to_string(&marker).unwrap(),
        "x\n",
        "the command ran once, before the restart"
    );

    // An ended terminal takes input, resizing and killing without complaint.
    rx.fx.service.write(&busy.id, b"ignored\n").unwrap();
    rx.fx.service.resize(&busy.id, 100, 30).unwrap();
    rx.fx.service.kill(&busy.id).unwrap();

    // New terminals go after the restored ones.
    let new = rx.fx.service.create(rx.fx.sh("exit 0")).unwrap();
    assert_eq!(rx.fx.exit_code(&new.id).await, Some(0));
    assert_eq!(rx.fx.service.list().last().unwrap().id, new.id);

    // And all of it is the same after another restart.
    rx.restart(true);
    let again = rx.fx.service.list();
    assert_eq!(again.len(), 4);
    assert_eq!(again[..3], listed[..]);
    assert_eq!(again[3].id, new.id);
}

#[tokio::test]
async fn a_removed_terminal_is_forgotten() {
    let mut rx = restartable();
    let ended = rx.fx.service.create(rx.fx.sh("printf bye")).unwrap();
    assert_eq!(rx.fx.exit_code(&ended.id).await, Some(0));
    let running = rx.fx.service.create(rx.fx.sh("exec sleep 600")).unwrap();
    assert_eq!(rx.saved_files().len(), 4, "{:?}", rx.saved_files());

    rx.fx.service.remove(&ended.id).unwrap();
    rx.fx.service.remove(&running.id).unwrap();
    assert_eq!(rx.fx.exit_code(&running.id).await, None);
    // Its exit, which comes after the removal, does not bring it back.
    rx.fx.service.flush();
    assert_eq!(rx.saved_files(), Vec::<String>::new());

    rx.restart(true);
    assert!(rx.fx.service.list().is_empty());

    // The same for a terminal that was itself restored.
    let ended = rx.fx.service.create(rx.fx.sh("printf bye")).unwrap();
    assert_eq!(rx.fx.exit_code(&ended.id).await, Some(0));
    rx.restart(true);
    assert_eq!(rx.fx.service.list().len(), 1);
    rx.fx.service.remove(&ended.id).unwrap();
    rx.restart(true);
    assert!(rx.fx.service.list().is_empty());
}

#[tokio::test]
async fn saved_state_that_cannot_be_read_is_left_out_and_never_stops_the_start() {
    let mut rx = restartable();
    let good = rx.fx.service.create(rx.fx.sh("printf kept")).unwrap();
    assert_eq!(rx.fx.exit_code(&good.id).await, Some(0));

    let dir = rx.ctx.data_dir.join("terminal");
    std::fs::write(dir.join("broken.json"), b"{ not json").unwrap();
    std::fs::write(dir.join("empty.json"), b"").unwrap();
    // Names another terminal's files: an id is only believed from its own file.
    std::fs::write(
        dir.join("liar.json"),
        format!(
            r#"{{"id":"{}","title":"t","cwd":"/","shell":false,"seq":9}}"#,
            good.id
        ),
    )
    .unwrap();
    std::fs::write(
        dir.join("escape.json"),
        br#"{"id":"../escape","title":"t","cwd":"/","shell":false,"seq":9}"#,
    )
    .unwrap();

    rx.restart(true);
    let listed = rx.fx.service.list();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].id, good.id);
    let attachment = rx.fx.service.attach(&good.id).unwrap();
    assert_eq!(String::from_utf8_lossy(&attachment.scrollback), "kept");

    // A data directory that is not a directory at all: start with nothing.
    let blocked = tempfile::tempdir().unwrap();
    let data_dir = blocked.path().join("data");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::write(data_dir.join("terminal"), b"in the way").unwrap();
    let service = Service::with_options(
        Context {
            events: rx.ctx.events.clone(),
            data_dir,
        },
        options(&blocked),
    );
    assert!(service.list().is_empty());
    // It still runs terminals; they just cannot be saved.
    let created = service.create(rx.fx.sh("exit 0")).unwrap();
    assert_eq!(rx.fx.exit_code(&created.id).await, Some(0));
}

#[tokio::test]
async fn shutdown_does_not_record_the_kills_that_follow_as_exits() {
    let mut rx = restartable();
    let command = rx.fx.service.create(rx.fx.sh("exec sleep 600")).unwrap();
    assert_eq!(rx.saved_meta(&command.id)["ended"], false);

    rx.fx.service.shutdown();
    rx.fx.service.kill(&command.id).unwrap();
    assert_eq!(rx.fx.exit_code(&command.id).await, None);
    assert!(!rx.fx.service.get(&command.id).unwrap().running);
    assert_eq!(
        rx.saved_meta(&command.id)["ended"],
        false,
        "on disk it was still running when the daemon stopped"
    );

    // Without a shutdown, a kill is an exit like any other.
    rx.restart(false);
    let killed = rx.fx.service.create(rx.fx.sh("exec sleep 600")).unwrap();
    rx.fx.service.kill(&killed.id).unwrap();
    assert_eq!(rx.fx.exit_code(&killed.id).await, None);
    assert_eq!(rx.saved_meta(&killed.id)["ended"], true);
    assert_eq!(
        rx.saved_meta(&killed.id)["exit_code"],
        serde_json::Value::Null
    );
}

#[tokio::test]
async fn dropping_the_service_without_a_shutdown_still_leaves_terminals_to_restore() {
    let mut rx = restartable();
    let command = rx.fx.service.create(rx.fx.sh("exec sleep 600")).unwrap();
    rx.restart(false);
    rx.old_process_ended(&command.id).await;
    assert_eq!(rx.saved_meta(&command.id)["ended"], false);
}

#[tokio::test]
async fn what_is_saved_names_no_program_arguments_or_environment() {
    let rx = restartable();
    let mut request = rx.fx.sh("printf shown; exec sleep 600");
    request
        .env
        .insert("API_TOKEN".into(), "s3cret-value".into());
    let created = rx.fx.service.create(request).unwrap();
    let mut attachment = rx.fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("shown")).await;
    rx.fx.service.flush();

    let meta = rx.saved_meta(&created.id);
    let mut keys: Vec<&str> = meta
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    assert_eq!(
        keys,
        ["cwd", "ended", "exit_code", "id", "seq", "shell", "title"]
    );
    let dir = rx.ctx.data_dir.join("terminal");
    for name in rx.saved_files() {
        let text = String::from_utf8_lossy(&std::fs::read(dir.join(&name)).unwrap()).into_owned();
        assert!(!text.contains("s3cret-value"), "{name} holds the secret");
        assert!(!text.contains("sleep 600"), "{name} holds the command");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(dir.join(&name))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o077, 0, "{name} is readable by others");
        }
    }

    let mut rx = rx;
    rx.fx.service.remove(&created.id).unwrap();
    assert_eq!(rx.fx.exit_code(&created.id).await, None);
}

#[tokio::test]
async fn respawn_starts_a_process_in_a_restored_terminal_under_the_same_id() {
    let mut rx = restartable();
    let agent = rx
        .fx
        .service
        .create(rx.fx.sh("printf first-run; exec sleep 600"))
        .unwrap();
    let mut attachment = rx.fx.service.attach(&agent.id).unwrap();
    output_until(&mut attachment, |text| text.contains("first-run")).await;
    let other = rx.fx.service.create(rx.fx.sh("exit 0")).unwrap();
    assert_eq!(rx.fx.exit_code(&other.id).await, Some(0));
    rx.fx.service.flush();

    rx.restart(true);
    rx.old_process_ended(&agent.id).await;
    assert!(!rx.fx.service.get(&agent.id).unwrap().running);

    let cwd = rx.fx.dir.path().canonicalize().unwrap();
    let request = move |script: &str| SpawnRequest {
        cwd: cwd.clone(),
        program: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        env: Vec::new(),
        title: None,
        reports: false,
    };
    Spawner::respawn(
        &rx.fx.service,
        &agent.id,
        request("printf second-run; read line; exit 6"),
    )
    .unwrap();

    let listed = rx.fx.service.list();
    assert_eq!(listed.len(), 2);
    assert_eq!(listed[0].id, agent.id, "it keeps its place in the list");
    assert!(listed[0].running);
    assert_eq!(listed[0].title, agent.title, "and its title");
    assert_eq!(rx.saved_meta(&agent.id)["ended"], false);

    // A terminal that is running cannot be started again.
    let refused = Spawner::respawn(&rx.fx.service, &agent.id, request("exit 0"));
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");

    let mut attachment = rx.fx.service.attach(&agent.id).unwrap();
    let text = output_until(&mut attachment, |text| text.contains("second-run")).await;
    let first = text.find("first-run").expect("old output is kept");
    let note = text.find("[restored: continuing]").expect("a note says so");
    assert!(first < note && note < text.find("second-run").unwrap());
    rx.fx.service.write(&agent.id, b"go\n").unwrap();
    assert_eq!(rx.fx.exit_code(&agent.id).await, Some(6));
    assert_eq!(rx.saved_meta(&agent.id)["exit_code"], 6);

    // An id no terminal has is started as a new terminal under that id.
    Spawner::respawn(&rx.fx.service, "lost-terminal", request("exit 2")).unwrap();
    assert_eq!(rx.fx.exit_code("lost-terminal").await, Some(2));
    assert_eq!(rx.fx.service.list().last().unwrap().id, "lost-terminal");
    // And an id that could not name a file is refused.
    let refused = Spawner::respawn(&rx.fx.service, "../outside", request("exit 0"));
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
}

#[tokio::test]
async fn output_is_saved_shortly_after_it_arrives_without_anyone_asking() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let mut fx = Fixture {
        events: ctx.events.subscribe(),
        service: Service::with_options(
            ctx.clone(),
            Options {
                save_debounce: Some(Duration::from_millis(5)),
                ..Options::default()
            },
        ),
        dir,
    };
    let created = fx
        .service
        .create(fx.sh("printf written-by-itself; exec sleep 600"))
        .unwrap();
    let log = ctx.data_dir.join(format!("terminal/{}.log", created.id));
    let saved = async {
        loop {
            if std::fs::read(&log).is_ok_and(|bytes| bytes == b"written-by-itself") {
                return;
            }
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    timeout(PATIENCE, saved)
        .await
        .expect("the output reaches the disk by itself");

    fx.service.remove(&created.id).unwrap();
    assert_eq!(fx.exit_code(&created.id).await, None);
}

#[test]
fn the_restored_note_follows_old_output_once() {
    let note = "restored: new shell";
    let line = "\x1b[2m[restored: new shell]\x1b[0m\r\n";
    // Nothing shown before: no line, unless it has something to explain.
    assert!(with_note(Vec::new(), note, false).is_empty());
    assert_eq!(with_note(Vec::new(), note, true), line.as_bytes());
    let once = with_note(b"old".to_vec(), note, false);
    let text = String::from_utf8_lossy(&once).into_owned();
    assert!(text.starts_with("old"), "{text:?}");
    assert!(text.ends_with(&format!("\r\n{line}")), "{text:?}");
    // Leaving an alternate screen that is not on would move the cursor to the
    // top, and the line and the prompt would be written over the old output.
    assert!(!text.contains("1049"), "{text:?}");
    let cut_off = with_note(b"\x1b[?1049h~".to_vec(), note, false);
    assert!(String::from_utf8_lossy(&cut_off).contains("~\x1b[0m\x1b[?1049l\r\n"));
    // Restarted again before the new process printed anything.
    assert_eq!(with_note(once.clone(), note, false), once);
    assert_eq!(with_note(once.clone(), note, true), once);
    assert_eq!(
        with_note(line.as_bytes().to_vec(), note, true),
        line.as_bytes()
    );
}

// ---------- what runs in a terminal ----------

/// The system can say what runs in a pty here. Elsewhere these tests have
/// nothing to check.
fn can_tell() -> bool {
    cfg!(any(target_os = "macos", target_os = "linux"))
}

/// A service that samples often, so the tests do not wait on the real pace.
fn sampled() -> Fixture {
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let events = ctx.events.subscribe();
    Fixture {
        service: Service::with_options(
            ctx,
            Options {
                activity_poll: Some(Duration::from_millis(40)),
                ..Options::default()
            },
        ),
        events,
        dir,
    }
}

impl Fixture {
    /// An interactive `sh` with job control, nothing of the developer's own.
    fn plain_shell(&self) -> CreateTerminal {
        CreateTerminal {
            cwd: Some(self.cwd()),
            program: Some("/bin/sh".into()),
            env: BTreeMap::from([
                ("HOME".into(), self.cwd()),
                ("ENV".into(), String::new()),
                ("PS1".into(), "ready> ".into()),
            ]),
            ..Default::default()
        }
    }

    /// Waits until the listed terminal satisfies `done`.
    async fn info_when(&self, id: &str, done: impl Fn(&TerminalInfo) -> bool) -> TerminalInfo {
        let wait = async {
            loop {
                let info = self.service.get(id).unwrap();
                if done(&info) {
                    return info;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        timeout(PATIENCE, wait).await.unwrap_or_else(|_| {
            panic!(
                "terminal {id} never got there within {PATIENCE:?}: {:?}",
                self.service.get(id)
            )
        })
    }
}

#[tokio::test]
async fn a_terminal_says_what_runs_in_its_foreground_and_stops_saying_it_after() {
    if !can_tell() {
        return;
    }
    let mut fx = sampled();
    let created = fx.service.create(fx.plain_shell()).unwrap();
    assert_eq!(created.command, None);
    let mut attachment = fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("ready> ")).await;

    fx.service.write(&created.id, b"sleep 30\n").unwrap();
    let event = fx.event("activity", &created.id).await;
    assert_eq!(event.payload["command"], "sleep 30", "{event:?}");
    let busy = fx.service.get(&created.id).unwrap();
    assert_eq!(busy.command.as_deref(), Some("sleep 30"));
    assert!(fx.service.list()[0].command.is_some());

    // Ctrl-C: the shell is back at its prompt.
    fx.service.write(&created.id, b"\x03").unwrap();
    let idle = fx
        .info_when(&created.id, |info| info.command.is_none())
        .await;
    assert!(idle.running);
    let event = fx.event("activity", &created.id).await;
    assert!(event.payload["command"].is_null(), "{event:?}");

    fx.service.write(&created.id, b"exit\n").unwrap();
    fx.exit_code(&created.id).await;
}

/// Between a shell making a copy of itself and the copy becoming the program,
/// the job looks like a second shell. On a busy machine that can last.
#[tokio::test]
async fn a_job_that_has_not_become_its_program_yet_has_no_name() {
    if !can_tell() {
        return;
    }
    let mut fx = sampled();
    let created = fx.service.create(fx.plain_shell()).unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("ready> ")).await;

    // A copy that waits for a line before it goes on.
    let job = b"(echo wait''ing; read line; exec sleep 30)\n";
    fx.service.write(&created.id, job).unwrap();
    output_until(&mut attachment, |text| text.contains("waiting")).await;
    // Several samples.
    tokio::time::sleep(Duration::from_millis(400)).await;
    fx.service.write(&created.id, b"go\n").unwrap();
    let event = fx.event("activity", &created.id).await;
    assert_eq!(event.payload["command"], "sleep 30", "{event:?}");
}

#[tokio::test]
async fn a_terminal_follows_its_shell_into_another_folder() {
    if !can_tell() {
        return;
    }
    let mut fx = sampled();
    let inner = fx.dir.path().join("inner");
    std::fs::create_dir(&inner).unwrap();
    let inner = inner.canonicalize().unwrap();
    let created = fx.service.create(fx.plain_shell()).unwrap();
    // Known from the start, without waiting for a sample.
    assert_eq!(created.live_cwd.as_deref(), Some(fx.cwd().as_str()));
    assert_eq!(created.cwd, fx.cwd());

    fx.service.write(&created.id, b"cd inner\n").unwrap();
    let event = fx.event("activity", &created.id).await;
    assert_eq!(event.payload["live_cwd"], inner.to_string_lossy().as_ref());
    assert!(event.payload["command"].is_null());
    let moved = fx.service.get(&created.id).unwrap();
    assert_eq!(moved.live_cwd.as_deref(), inner.to_str());
    // Where it started does not change.
    assert_eq!(moved.cwd, fx.cwd());

    fx.service.write(&created.id, b"exit\n").unwrap();
    fx.exit_code(&created.id).await;
    // Ended: where it last was is still known, and nothing runs.
    let ended = fx.service.get(&created.id).unwrap();
    assert_eq!(ended.live_cwd.as_deref(), inner.to_str());
    assert_eq!(ended.command, None);
}

#[tokio::test]
async fn nothing_is_said_while_nothing_changes() {
    if !can_tell() {
        return;
    }
    let mut fx = sampled();
    // A command the terminal was started for is its own process: the title
    // names it, and it is not repeated as a command.
    let created = fx.service.create(fx.sh("exec sleep 600")).unwrap();
    let shell = fx.service.create(fx.plain_shell()).unwrap();
    let mut attachment = fx.service.attach(&shell.id).unwrap();
    output_until(&mut attachment, |text| text.contains("ready> ")).await;

    // Many samples' worth of time.
    let quiet = timeout(Duration::from_millis(600), async {
        loop {
            let event = fx.events.recv().await.expect("event bus stays open");
            if event.topic == "terminal" && event.kind == "activity" {
                return event;
            }
        }
    })
    .await;
    assert!(
        quiet.is_err(),
        "an activity event with no change: {quiet:?}"
    );
    assert_eq!(fx.service.get(&created.id).unwrap().command, None);
    assert_eq!(fx.service.get(&shell.id).unwrap().command, None);

    fx.service.remove(&created.id).unwrap();
    fx.exit_code(&created.id).await;
    fx.service.remove(&shell.id).unwrap();
    fx.exit_code(&shell.id).await;
}

#[tokio::test]
async fn nobody_asks_when_sampling_is_off() {
    if !can_tell() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let mut fx = Fixture {
        events: ctx.events.subscribe(),
        service: Service::with_options(
            ctx,
            Options {
                activity_poll: None,
                ..Options::default()
            },
        ),
        dir,
    };
    let created = fx.service.create(fx.plain_shell()).unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("ready> ")).await;
    fx.service.write(&created.id, b"sleep 30\n").unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(fx.service.get(&created.id).unwrap().command, None);
    fx.service.remove(&created.id).unwrap();
    fx.exit_code(&created.id).await;
}

#[tokio::test]
async fn nothing_is_said_about_a_terminal_after_it_was_removed() {
    if !can_tell() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let mut fx = Fixture {
        events: ctx.events.subscribe(),
        service: Service::with_options(
            ctx,
            Options {
                activity_poll: None,
                ..Options::default()
            },
        ),
        dir,
    };
    let created = fx.service.create(fx.sh("exec sleep 600")).unwrap();
    let shared = lock(&fx.service.terminals)[&created.id].shared.clone();
    // A sampler that was already looking at it when it was removed: this
    // process stands in for a job in its foreground, seen twice.
    let job = i32::try_from(std::process::id()).ok();
    shared.sample(job, None);
    fx.service.remove(&created.id).unwrap();
    shared.sample(job, None);
    shared.sample(job, None);
    fx.exit_code(&created.id).await;
    shared.sample(job, None);
    while let Ok(event) = fx.events.try_recv() {
        assert!(
            !(event.topic == "terminal" && event.kind == "activity"),
            "said after the removal: {event:?}"
        );
    }
}

#[tokio::test]
async fn a_pipeline_keeps_its_name_when_its_first_program_ends() {
    if !can_tell() {
        return;
    }
    let mut fx = sampled();
    let created = fx.service.create(fx.plain_shell()).unwrap();
    let mut attachment = fx.service.attach(&created.id).unwrap();
    output_until(&mut attachment, |text| text.contains("ready> ")).await;

    // `sleep 1` leads the group and ends; `sleep 30` keeps it in front.
    fx.service
        .write(&created.id, b"sleep 1 | sleep 30\n")
        .unwrap();
    let event = fx.event("activity", &created.id).await;
    assert_eq!(event.payload["command"], "sleep 1", "{event:?}");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(
        fx.service.get(&created.id).unwrap().command.as_deref(),
        Some("sleep 1")
    );

    fx.service.write(&created.id, b"\x03").unwrap();
    fx.info_when(&created.id, |info| info.command.is_none())
        .await;
    fx.service.write(&created.id, b"exit\n").unwrap();
    fx.exit_code(&created.id).await;
}

#[tokio::test]
async fn a_folder_passed_through_is_not_reported() {
    if !can_tell() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let mut fx = Fixture {
        events: ctx.events.subscribe(),
        service: Service::with_options(
            ctx,
            Options {
                activity_poll: None,
                ..Options::default()
            },
        ),
        dir,
    };
    let created = fx.service.create(fx.sh("exec sleep 600")).unwrap();
    let shared = lock(&fx.service.terminals)[&created.id].shared.clone();
    let started = created.live_cwd.clone();
    // This process is somewhere else than the terminal: one sample of it is
    // a folder passed through, a second one is a move.
    let elsewhere = i32::try_from(std::process::id()).ok();
    let own = lock(&fx.service.terminals)[&created.id]
        .process
        .as_ref()
        .and_then(|process| process.pid);
    shared.sample(elsewhere, own);
    assert_eq!(fx.service.get(&created.id).unwrap().live_cwd, started);
    shared.sample(own, own);
    shared.sample(elsewhere, own);
    assert_eq!(fx.service.get(&created.id).unwrap().live_cwd, started);
    shared.sample(elsewhere, own);
    let moved = fx.service.get(&created.id).unwrap().live_cwd;
    assert_ne!(moved, started);
    assert!(moved.is_some());

    fx.service.remove(&created.id).unwrap();
    fx.exit_code(&created.id).await;
}

// ---------------------------------------------------------------------------
// Limits, and starts that fail.

/// Writes a terminal as an earlier daemon saved it: one that had ended.
fn save_ended(dir: &std::path::Path, id: &str, seq: u64) {
    std::fs::create_dir_all(dir).unwrap();
    let meta = serde_json::json!({
        "id": id, "title": id, "cwd": "/", "shell": false, "seq": seq, "ended": true,
        "exit_code": 0,
    });
    std::fs::write(dir.join(format!("{id}.json")), meta.to_string()).unwrap();
}

#[tokio::test]
async fn at_the_limit_only_a_terminal_that_is_there_can_be_started() {
    let mut rx = restartable();
    let dir = rx.ctx.data_dir.join("terminal");
    for seq in 0..MAX_TERMINALS as u64 + 1 {
        save_ended(&dir, &format!("t{seq}"), seq);
    }
    rx.restart(true);
    assert_eq!(rx.fx.service.list().len(), MAX_TERMINALS);

    let refused = rx.fx.service.create(rx.fx.sh("exit 0"));
    assert!(
        matches!(&refused, Err(Error::Invalid(message)) if message.contains("too many terminals")),
        "{refused:?}"
    );
    assert_eq!(rx.fx.service.list().len(), MAX_TERMINALS);

    // Starting one of them again adds none.
    let request = SpawnRequest {
        cwd: rx.fx.dir.path().canonicalize().unwrap(),
        program: "/bin/sh".into(),
        args: vec!["-c".into(), "exit 4".into()],
        env: Vec::new(),
        title: None,
        reports: false,
    };
    Spawner::respawn(&rx.fx.service, "t3", request).unwrap();
    assert_eq!(rx.fx.exit_code("t3").await, Some(4));

    // Closing one makes room.
    rx.fx.service.remove("t0").unwrap();
    let created = rx.fx.service.create(rx.fx.sh("exit 0")).unwrap();
    assert_eq!(rx.fx.exit_code(&created.id).await, Some(0));
}

/// An agent that asks whether it is understood, prints what it read back, and
/// then says what each line it is sent tells it to.
fn reporting_agent(cwd: PathBuf, reports: bool) -> SpawnRequest {
    let script = r#"
        stty raw -echo
        printf '\033]7501;?\033\\'
        printf 'got:'; dd bs=1 count=10 2>/dev/null | od -An -c | tr -d ' \n'
        stty -raw
        while read -r line; do printf '\033]7501;state=%s\033\\' "$line"; done"#;
    SpawnRequest {
        cwd,
        program: "/bin/sh".into(),
        args: vec!["-c".into(), script.into()],
        env: Vec::new(),
        title: None,
        reports,
    }
}

#[tokio::test]
async fn an_agent_is_answered_and_what_it_says_is_kept_until_it_ends() {
    let mut fx = fixture();
    let cwd = PathBuf::from(fx.cwd());
    let id = Spawner::spawn(&fx.service, reporting_agent(cwd, true))
        .await
        .unwrap();
    // Nobody is attached: the daemon itself answers.
    let mut attachment = fx.service.attach(&id).unwrap();
    output_until(&mut attachment, |seen| seen.contains(r"got:033]7501;?033\")).await;
    assert_eq!(fx.service.report(&id), None, "it said nothing yet");

    fx.service
        .write(&id, b"blocked:kind=question:msg=UmVkIG9yIGJsdWU/\n")
        .unwrap();
    fx.event("status", &id).await;
    let waits = fx.service.report(&id).unwrap();
    assert_eq!(waits.state, AgentState::Needs);
    assert!(waits.question && waits.at_ms > 0);
    assert_eq!(waits.message.as_deref(), Some("Red or blue?"));

    // Saying the same again is no news; the next event is the next state's.
    fx.service
        .write(&id, b"blocked:kind=question:msg=UmVkIG9yIGJsdWU/\n")
        .unwrap();
    fx.service.write(&id, b"working\n").unwrap();
    fx.event("status", &id).await;
    assert_eq!(fx.service.report(&id).unwrap().state, AgentState::Working);

    fx.service.write(&id, b"blocked\n").unwrap();
    fx.event("status", &id).await;
    fx.service.kill(&id).unwrap();
    fx.event("exited", &id).await;
    assert_eq!(fx.service.report(&id), None, "nothing waits any more");
}

/// A script run as an agent.
fn agent_script(cwd: PathBuf, script: &str) -> SpawnRequest {
    SpawnRequest {
        args: vec!["-c".into(), script.into()],
        ..reporting_agent(cwd, true)
    }
}

#[tokio::test]
async fn a_flood_of_reports_makes_few_events_and_the_last_report_is_told() {
    let mut fx = fixture();
    let script = r#"
        flood=$(i=0; while [ $i -lt 2000 ]; do
            printf '\033]7501;state=blocked\033\\\033]7501;state=working\033\\'; i=$((i+1)); done)
        printf '%s' "$flood"
        printf '\033]7501;state=blocked:kind=question\033\\'
        read -r line"#;
    let cwd = PathBuf::from(fx.cwd());
    let started = std::time::Instant::now();
    let id = Spawner::spawn(&fx.service, agent_script(cwd, script))
        .await
        .unwrap();
    let mut events = 0;
    // Whoever reads the report at the last event has the last report.
    loop {
        fx.event("status", &id).await;
        events += 1;
        if fx.service.report(&id).is_some_and(|report| report.question) {
            break;
        }
    }
    let most = started.elapsed().as_millis() / 250 + 1;
    assert!(events <= most, "{events} events, at most {most}");
    fx.service.write(&id, b"\n").unwrap();
    fx.event("exited", &id).await;
}

#[tokio::test]
async fn an_agent_that_asks_all_the_time_is_answered_seldom() {
    let fx = fixture();
    // Asks 500 times, and only then reads what came back.
    let script = r#"
        stty raw -echo
        i=0; while [ $i -lt 500 ]; do printf '\033]7501;?\033\\'; i=$((i+1)); done
        printf 'asked '; sleep 0.3
        stty min 0 time 5
        printf 'got:%s:' "$(dd bs=8192 count=1 2>/dev/null | wc -c | tr -d ' ')"
        sleep 30"#;
    let started = std::time::Instant::now();
    let id = Spawner::spawn(&fx.service, agent_script(PathBuf::from(fx.cwd()), script))
        .await
        .unwrap();
    let mut attachment = fx.service.attach(&id).unwrap();
    let seen = output_until(&mut attachment, |seen| {
        seen.split("got:")
            .nth(1)
            .is_some_and(|got| got.contains(':'))
    })
    .await;
    let got = seen.split("got:").nth(1).unwrap().split(':').next();
    let bytes: u64 = got.unwrap().parse().unwrap();
    let answers = bytes / super::status::ANSWER.len() as u64;
    assert!(
        (1..=started.elapsed().as_secs() + 1).contains(&answers),
        "{answers} answers"
    );
}

#[tokio::test]
async fn a_program_that_is_no_agent_is_not_answered() {
    let fx = fixture();
    let id = Spawner::spawn(&fx.service, reporting_agent(PathBuf::from(fx.cwd()), false))
        .await
        .unwrap();
    let mut attachment = fx.service.attach(&id).unwrap();
    output_until(&mut attachment, |seen| seen.contains("got:")).await;
    // What it reads first is what a person types.
    fx.service.write(&id, b"0123456789\n").unwrap();
    output_until(&mut attachment, |seen| seen.contains("0123456789")).await;
    fx.service.write(&id, b"blocked\n").unwrap();
    output_until(&mut attachment, |seen| seen.contains("state=blocked")).await;
    assert_eq!(fx.service.report(&id), None);
}

#[tokio::test]
async fn a_respawn_that_fails_leaves_the_terminal_as_it_was() {
    let mut rx = restartable();
    let ended = rx
        .fx
        .service
        .create(rx.fx.sh("printf old; exit 3"))
        .unwrap();
    assert_eq!(rx.fx.exit_code(&ended.id).await, Some(3));
    let before = rx.fx.service.list();

    let request = SpawnRequest {
        cwd: rx.fx.dir.path().canonicalize().unwrap(),
        program: "workspace-no-such-program".into(),
        args: Vec::new(),
        env: Vec::new(),
        title: Some("Another".into()),
        reports: false,
    };
    let refused = Spawner::respawn(&rx.fx.service, &ended.id, request);
    assert!(
        matches!(&refused, Err(Error::Invalid(message)) if message.contains("workspace-no-such-program")),
        "{refused:?}"
    );
    assert_eq!(rx.fx.service.list(), before);
    let attachment = rx.fx.service.attach(&ended.id).unwrap();
    assert_eq!(String::from_utf8_lossy(&attachment.scrollback), "old");
}

#[tokio::test]
async fn a_shell_that_cannot_be_started_again_comes_back_ended_with_its_output() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let saved = ctx.data_dir.join("terminal");
    std::fs::create_dir_all(&saved).unwrap();
    std::fs::write(
        saved.join("shell.json"),
        br#"{"id":"shell","title":"zsh","cwd":"/","shell":true,"seq":0}"#,
    )
    .unwrap();
    std::fs::write(saved.join("shell.log"), "what it showed").unwrap();

    let service = Service::with_options(
        ctx,
        Options {
            save_debounce: None,
            // Refused, so the start fails.
            restored_shell_env: vec![("NOT=A NAME".into(), String::new())],
            ..Options::default()
        },
    );
    let info = service.get("shell").unwrap();
    assert!(!info.running);
    assert_eq!(info.title, "zsh");
    let attachment = service.attach("shell").unwrap();
    assert!(String::from_utf8_lossy(&attachment.scrollback).starts_with("what it showed"));
}

#[cfg(unix)]
#[tokio::test]
async fn a_process_killed_from_outside_ends_with_a_null_exit_code() {
    let mut fx = fixture();
    let created = fx.service.create(fx.sh("kill -9 $$")).unwrap();
    let exited = fx.event("exited", &created.id).await.payload;
    assert_eq!(exited["exit_code"], serde_json::json!(null));
    assert_eq!(exited["crashed"], true);
    // One that is stopped here did not crash.
    let stopped = fx.service.create(fx.sh("sleep 600")).unwrap();
    fx.service.kill(&stopped.id).unwrap();
    let payload = fx.event("exited", &stopped.id).await.payload;
    assert_eq!(
        payload,
        serde_json::json!({ "id": stopped.id, "exit_code": null })
    );
    let info = fx.service.get(&created.id).unwrap();
    assert!(!info.running);
    assert_eq!(info.exit_code, None);
}

#[tokio::test]
async fn an_argument_with_a_nul_is_refused_and_no_folder_means_home() {
    let mut fx = fixture();
    let mut request = fx.sh("exit 0");
    request.args.push("a\0b".into());
    let refused = fx.service.create(request);
    assert!(matches!(refused, Err(Error::Invalid(_))), "{refused:?}");
    assert!(fx.service.list().is_empty());

    let request = CreateTerminal {
        cwd: None,
        ..fx.sh("exit 0")
    };
    let created = fx.service.create(request).unwrap();
    assert_eq!(created.cwd, dirs::home_dir().unwrap().to_string_lossy());
    assert_eq!(fx.exit_code(&created.id).await, Some(0));
}

#[tokio::test]
async fn a_terminal_whose_output_cannot_be_read_is_left_out() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    let saved = ctx.data_dir.join("terminal");
    save_ended(&saved, "good", 0);
    save_ended(&saved, "bad", 1);
    std::fs::create_dir(saved.join("bad.log")).unwrap();
    let service = Service::with_options(ctx, options(&dir));
    let ids: Vec<_> = service.list().into_iter().map(|info| info.id).collect();
    assert_eq!(ids, ["good"]);
}

/// The place in the list is read from a file, which may hold any number.
#[tokio::test]
async fn a_saved_place_in_the_list_that_is_too_large_never_stops_the_start() {
    let mut rx = restartable();
    let dir = rx.ctx.data_dir.join("terminal");
    save_ended(&dir, "first", 0);
    save_ended(&dir, "last", u64::MAX);
    rx.restart(true);
    let ids: Vec<_> = rx.fx.service.list().into_iter().map(|i| i.id).collect();
    assert_eq!(ids, ["first", "last"]);
    let created = rx.fx.service.create(rx.fx.sh("exit 0")).unwrap();
    assert_eq!(rx.fx.exit_code(&created.id).await, Some(0));
}

/// The daemon is going away: what is on disk is what it comes back to.
#[tokio::test]
async fn after_shutdown_nothing_on_disk_changes() {
    let mut rx = restartable();
    let ended = rx.fx.service.create(rx.fx.sh("printf bye")).unwrap();
    assert_eq!(rx.fx.exit_code(&ended.id).await, Some(0));
    let files = rx.saved_files();
    assert_eq!(files.len(), 2);

    rx.fx.service.shutdown();
    rx.fx.service.shutdown();
    let late = rx.fx.service.create(rx.fx.sh("printf late")).unwrap();
    assert_eq!(rx.fx.exit_code(&late.id).await, Some(0));
    rx.fx.service.flush();
    rx.fx.service.remove(&ended.id).unwrap();
    assert_eq!(rx.saved_files(), files);
}

/// Looking at what runs passes over a terminal that came back ended.
#[tokio::test]
async fn an_ended_terminal_does_not_keep_the_others_from_being_looked_at() {
    if !can_tell() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let ctx = context(&dir);
    save_ended(&ctx.data_dir.join("terminal"), "ended", 0);
    let mut fx = Fixture {
        events: ctx.events.subscribe(),
        service: Service::with_options(
            ctx,
            Options {
                activity_poll: Some(Duration::from_millis(40)),
                ..Options::default()
            },
        ),
        dir,
    };
    let created = fx.service.create(fx.plain_shell()).unwrap();
    fx.service.write(&created.id, b"sleep 30\n").unwrap();
    fx.info_when(&created.id, |info| {
        info.command.as_deref() == Some("sleep 30")
    })
    .await;
    assert_eq!(fx.service.get("ended").unwrap().command, None);
    fx.service.remove(&created.id).unwrap();
    fx.exit_code(&created.id).await;
}
