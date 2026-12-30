//! These tests start real, short-lived processes on real ptys. Nothing here
//! asserts on a fixed sleep: every wait is "until it happens, or fail after
//! `PATIENCE`". Every test ends with its process exited (asserted through the
//! `exited` event), so none outlives the test.

use std::collections::BTreeMap;
use std::time::Duration;

use tokio::sync::broadcast;
use tokio::time::timeout;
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
    let ctx = Context {
        events: EventBus::new(),
        data_dir: dir.path().join("data"),
    };
    let events = ctx.events.subscribe();
    Fixture {
        service: Service::new(ctx),
        events,
        dir,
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
