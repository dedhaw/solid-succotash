//! Tests of the `workspaced` program itself: its flags, what it refuses, and
//! stopping it. Each one runs the built binary with a home directory, a data
//! directory and a port of its own.

use std::io::{Read, Write};
use std::net::{Ipv4Addr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const PATIENCE: Duration = Duration::from_secs(20);
const TOKEN: &str = "token-for-tests";

/// The program, with nothing taken from the environment the tests run in.
fn workspaced(home: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_workspaced"));
    for name in [
        "WORKSPACE_HOST",
        "WORKSPACE_PORT",
        "WORKSPACE_TOKEN",
        "WORKSPACE_DATA_DIR",
        "XDG_DATA_HOME",
        // It writes a skill there: with this one, into the real folder.
        "CLAUDE_CONFIG_DIR",
        "RUST_LOG",
    ] {
        command.env_remove(name);
    }
    command.env("HOME", home).stdin(Stdio::null());
    command
}

/// Runs the program until it ends by itself. One that is still running after
/// `PATIENCE` is killed, and the test fails.
fn run_to_end(command: &mut Command) -> Output {
    let mut child = command
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let started = Instant::now();
    while child.try_wait().unwrap().is_none() {
        if started.elapsed() > PATIENCE {
            let _ = child.kill();
            panic!("still running: {:?}", child.wait_with_output());
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    child.wait_with_output().unwrap()
}

fn text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}

/// A running daemon, killed if the test ends without stopping it.
struct Daemon {
    child: Child,
    addr: SocketAddr,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Daemon {
    /// Starts the program on a free port and waits until it answers.
    /// `configure` adds arguments and variables.
    fn start(home: &Path, configure: impl Fn(&mut Command)) -> Self {
        // The program does not tell which port it was given for port 0, so
        // one is picked here. It can still be taken when the program gets to
        // it (even by a copy of this listener, in a program another test
        // started at the same moment): it ends then, and another is tried.
        for _ in 0..5 {
            let addr = TcpListener::bind((Ipv4Addr::LOCALHOST, 0))
                .and_then(|listener| listener.local_addr())
                .unwrap();
            let mut command = workspaced(home);
            command
                .args(["--port", &addr.port().to_string()])
                .stdout(Stdio::null())
                .stderr(Stdio::null());
            configure(&mut command);
            let mut daemon = Self {
                child: command.spawn().unwrap(),
                addr,
            };
            let started = Instant::now();
            while daemon.child.try_wait().unwrap().is_none() {
                if daemon.is_up() {
                    return daemon;
                }
                assert!(started.elapsed() < PATIENCE, "it never listened");
                std::thread::sleep(Duration::from_millis(5));
            }
        }
        panic!("it ended every time instead of listening");
    }

    /// Whether the daemon answers. Being able to connect is not enough: see
    /// `start`.
    fn is_up(&self) -> bool {
        self.try_call("GET", "/health", "", "")
            .is_ok_and(|(status, _)| status == 200)
    }

    fn call(&self, method: &str, path: &str, token: &str, body: &str) -> (u16, Value) {
        self.try_call(method, path, token, body).unwrap()
    }

    fn try_call(
        &self,
        method: &str,
        path: &str,
        token: &str,
        body: &str,
    ) -> std::io::Result<(u16, Value)> {
        let mut stream = TcpStream::connect(self.addr)?;
        stream.set_read_timeout(Some(PATIENCE))?;
        let request = format!(
            "{method} {path} HTTP/1.1\r\nhost: {}\r\nconnection: close\r\n\
             authorization: Bearer {token}\r\ncontent-type: application/json\r\n\
             content-length: {}\r\n\r\n{body}",
            self.addr,
            body.len()
        );
        stream.write_all(request.as_bytes())?;
        let mut answer = String::new();
        stream.read_to_string(&mut answer)?;
        let (head, body) = answer
            .split_once("\r\n\r\n")
            .ok_or(std::io::ErrorKind::UnexpectedEof)?;
        let status = head.split(' ').nth(1).unwrap().parse().unwrap();
        Ok((status, serde_json::from_str(body).unwrap_or(Value::Null)))
    }

    /// Sends `signal`, then waits for the program to end. True if it ended well.
    #[cfg(unix)]
    fn stop(mut self, signal: &str) -> bool {
        let sent = Command::new("kill")
            .args([signal, &self.child.id().to_string()])
            .status()
            .unwrap();
        assert!(sent.success());
        let started = Instant::now();
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                return status.success();
            }
            assert!(started.elapsed() < PATIENCE, "it did not stop");
            std::thread::sleep(Duration::from_millis(5));
        }
    }
}

#[test]
fn flags_that_make_no_sense_are_refused_and_nothing_is_created() {
    let home = tempfile::tempdir().unwrap();
    for (args, expected) in [
        (&["--port", "seven"][..], "--port"),
        (&["--port", "70000"], "--port"),
        (&["--host", "localhost"], "--host"),
        (&["--no-such-flag"], "--no-such-flag"),
    ] {
        let output = run_to_end(workspaced(home.path()).args(args));
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        let stderr = text(&output.stderr);
        assert!(stderr.contains(expected), "{args:?}: {stderr}");
    }
    assert_eq!(std::fs::read_dir(home.path()).unwrap().count(), 0);
}

#[test]
fn help_and_version_answer_without_showing_the_token() {
    let home = tempfile::tempdir().unwrap();
    let version = run_to_end(workspaced(home.path()).arg("--version"));
    assert!(version.status.success());
    assert_eq!(
        text(&version.stdout).trim(),
        format!("workspaced {}", env!("CARGO_PKG_VERSION"))
    );

    let help = run_to_end(
        workspaced(home.path())
            .arg("--help")
            .env("WORKSPACE_TOKEN", TOKEN),
    );
    assert!(help.status.success());
    let help = text(&help.stdout);
    assert!(help.contains("WORKSPACE_TOKEN"), "{help}");
    assert!(!help.contains(TOKEN), "{help}");
}

/// Anyone who can reach the daemon could run commands, so without a token it
/// must not even open its data directory, let alone a port.
#[test]
fn it_refuses_to_listen_off_loopback_without_a_token() {
    let home = tempfile::tempdir().unwrap();
    let data = home.path().join("data");
    for host in ["0.0.0.0", "::", "100.64.0.1"] {
        // An empty token is no token.
        for token in [None, Some("")] {
            let mut command = workspaced(home.path());
            command
                .args(["--host", host, "--port", "0", "--data-dir"])
                .arg(&data);
            if let Some(token) = token {
                command.env("WORKSPACE_TOKEN", token);
            }
            let output = run_to_end(&mut command);
            assert_eq!(output.status.code(), Some(1), "{host} {token:?}");
            let stderr = text(&output.stderr);
            assert!(
                stderr.contains(&format!("refusing to listen on {host} without a token")),
                "{stderr}"
            );
        }
    }
    assert!(!data.exists());
}

#[test]
fn a_port_in_use_and_an_unusable_data_directory_are_reported() {
    let home = tempfile::tempdir().unwrap();
    let taken = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let addr = taken.local_addr().unwrap();
    let output = run_to_end(
        workspaced(home.path())
            .args(["--port", &addr.port().to_string(), "--data-dir"])
            .arg(home.path().join("data")),
    );
    assert_eq!(output.status.code(), Some(1));
    let stderr = text(&output.stderr);
    assert!(
        stderr.contains(&format!("could not listen on {addr}")),
        "{stderr}"
    );

    let file = home.path().join("a-file");
    std::fs::write(&file, "").unwrap();
    let output = run_to_end(
        workspaced(home.path())
            .args(["--port", "0", "--data-dir"])
            .arg(file.join("data")),
    );
    assert_eq!(output.status.code(), Some(1));
}

/// Any web page can send requests to loopback, so the default there is not "no
/// token" but one the program makes itself and keeps.
#[test]
fn without_a_token_on_loopback_it_makes_one_and_keeps_it() {
    let home = tempfile::tempdir().unwrap();
    let data = home.path().join("data");
    // An empty token is no token.
    let start = |empty: bool| {
        Daemon::start(home.path(), |command| {
            command.arg("--data-dir").arg(&data);
            if empty {
                command.env("WORKSPACE_TOKEN", "");
            }
        })
    };

    let daemon = start(false);
    let token = std::fs::read_to_string(data.join("daemon-token")).unwrap();
    let token = token.trim();
    assert_eq!(daemon.call("GET", "/api/terminal", "", "").0, 401);
    assert_eq!(daemon.call("GET", "/api/terminal", token, "").0, 200);
    let run = json!({
        "cwd": home.path(), "program": "/bin/sh", "args": ["-c", "touch ran"],
    });
    let (status, _) = daemon.call("POST", "/api/terminal", "", &run.to_string());
    assert_eq!(status, 401);
    drop(daemon);

    let daemon = start(true);
    assert_eq!(daemon.call("GET", "/api/terminal", "", "").0, 401);
    assert_eq!(daemon.call("GET", "/api/terminal", token, "").0, 200);
    assert!(!home.path().join("ran").exists());
}

#[test]
fn the_token_it_makes_is_not_written_to_a_log() {
    let home = tempfile::tempdir().unwrap();
    let data = home.path().join("data");
    let log = std::fs::File::create(home.path().join("log")).unwrap();
    let daemon = Daemon::start(home.path(), |command| {
        command.arg("--data-dir").arg(&data);
        command.stdout(log.try_clone().unwrap());
        command.stderr(log.try_clone().unwrap());
    });
    drop(daemon);
    let token = std::fs::read_to_string(data.join("daemon-token")).unwrap();
    let log = std::fs::read_to_string(home.path().join("log")).unwrap();
    assert!(log.contains("daemon-token"), "{log}");
    assert!(!log.contains(token.trim()), "{log}");
}

#[test]
fn a_pairing_code_and_a_token_are_not_written_to_a_log() {
    let home = tempfile::tempdir().unwrap();
    let log = std::fs::File::create(home.path().join("log")).unwrap();
    let daemon = Daemon::start(home.path(), |command| {
        command.env("WORKSPACE_TOKEN", TOKEN);
        command.env("RUST_LOG", "trace");
        command.stdout(log.try_clone().unwrap());
        command.stderr(log.try_clone().unwrap());
    });
    let (_, made) = daemon.call("POST", "/api/pair", TOKEN, "");
    let code = made["code"].as_str().unwrap();
    let claim = json!({ "code": code }).to_string();
    let (status, claimed) = daemon.call("POST", "/pair/claim", "", &claim);
    assert_eq!((status, &claimed["token"]), (200, &json!(TOKEN)));
    // As a WebSocket sends it.
    let path = format!("/api/terminal?token={TOKEN}");
    assert_eq!(daemon.call("GET", &path, "", "").0, 200);
    drop(daemon);
    let log = std::fs::read_to_string(home.path().join("log")).unwrap();
    assert!(log.contains("/pair/claim"), "requests are logged: {log}");
    assert!(!log.contains(code) && !log.contains(TOKEN), "{log}");
}

/// Every directory called `workspace` under `dir`.
fn data_dirs(dir: &Path) -> Vec<PathBuf> {
    let mut found = Vec::new();
    for entry in std::fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            if path.file_name().is_some_and(|name| name == "workspace") {
                found.push(path);
            } else {
                found.extend(data_dirs(&path));
            }
        }
    }
    found
}

#[test]
fn it_serves_with_a_token_from_the_environment_and_state_in_the_home_directory() {
    let home = tempfile::tempdir().unwrap();
    let daemon = Daemon::start(home.path(), |command| {
        command.env("WORKSPACE_TOKEN", TOKEN);
    });
    let (status, health) = daemon.call("GET", "/health", "", "");
    assert_eq!((status, &health["name"]), (200, &json!("workspaced")));

    assert_eq!(
        daemon.call("GET", "/api/terminal", TOKEN, ""),
        (200, json!([]))
    );
    let (status, error) = daemon.call("GET", "/api/terminal", "wrong", "");
    assert_eq!((status, &error["code"]), (401, &json!("unauthorized")));

    // No `--data-dir`: the platform's place for it, wherever that is.
    assert_eq!(data_dirs(home.path()).len(), 1);
}

/// Whatever runs in a terminal could use it from anywhere the daemon can be
/// reached.
#[cfg(unix)]
#[test]
fn it_installs_its_skill_for_claude_code_in_its_own_home_only() {
    let tmp = tempfile::tempdir().unwrap();
    let skill = ".claude/skills/monitor-pr/SKILL.md";
    let none = tmp.path().join("none");
    std::fs::create_dir(&none).unwrap();
    drop(Daemon::start(&none, |_| {}));
    assert!(!none.join(".claude").exists(), "Claude Code is not used");

    let used = tmp.path().join("used");
    std::fs::create_dir_all(used.join(".claude")).unwrap();
    drop(Daemon::start(&used, |_| {}));
    let text = std::fs::read_to_string(used.join(skill)).unwrap();
    assert!(text.starts_with("---\nname: monitor-pr\n"));
}

#[test]
fn what_it_starts_does_not_get_its_token() {
    let home = tempfile::tempdir().unwrap();
    let daemon = Daemon::start(home.path(), |command| {
        command.env("WORKSPACE_TOKEN", TOKEN);
        command.env("PASSED_ON", "yes");
    });
    let script = "echo \"${PASSED_ON-unset} ${WORKSPACE_TOKEN-unset}\" >new; mv new env";
    let run = json!({ "cwd": home.path(), "program": "/bin/sh", "args": ["-c", script] });
    let (status, _) = daemon.call("POST", "/api/terminal", TOKEN, &run.to_string());
    assert!((200..300).contains(&status), "{status}");
    let file = home.path().join("env");
    let started = Instant::now();
    while !file.exists() {
        assert!(started.elapsed() < PATIENCE, "the terminal never ran");
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(std::fs::read_to_string(file).unwrap(), "yes unset\n");
}

/// Ctrl+C and `kill` end the program well, and what was running is remembered.
#[cfg(unix)]
#[test]
fn ctrl_c_and_kill_stop_it_and_its_terminals_are_there_at_the_next_start() {
    for signal in ["-INT", "-TERM"] {
        stops_well_and_remembers(signal);
    }
}

/// A pipe nobody reads, where a file is to be written, is a disk that hangs.
#[cfg(unix)]
#[test]
fn it_stops_also_when_the_disk_hangs() {
    let home = tempfile::tempdir().unwrap();
    let data = home.path().join("data");
    let daemon = Daemon::start(home.path(), |command| {
        command.args(["--token", TOKEN, "--data-dir"]).arg(&data);
    });
    let request = json!({
        "cwd": home.path(), "program": "/bin/sh",
        "args": ["-c", "while :; do echo more; sleep 0.05; done"],
    });
    let (status, created) = daemon.call("POST", "/api/terminal", TOKEN, &request.to_string());
    assert_eq!(status, 201, "{created}");
    let file = format!("{}.log.tmp", created["id"].as_str().unwrap());
    let pipe = data.join("terminal").join(file);
    let started = Instant::now();
    // Fails while the real file is there, which is only for a moment.
    while !Command::new("/usr/bin/mkfifo")
        .arg(&pipe)
        .stderr(Stdio::null())
        .status()
        .unwrap()
        .success()
    {
        assert!(started.elapsed() < PATIENCE);
    }
    assert!(daemon.stop("-TERM"), "it ended with an error");
}

/// The old one closes its port first and may still be writing after that, so
/// the port does not keep the two apart.
#[cfg(unix)]
#[test]
fn a_second_one_on_the_same_data_waits_until_the_first_has_gone() {
    let home = tempfile::tempdir().unwrap();
    let start = || {
        Daemon::start(home.path(), |command| {
            command.args(["--token", TOKEN]);
        })
    };
    let first = start();
    std::thread::scope(|scope| {
        let second = scope.spawn(start);
        std::thread::sleep(Duration::from_millis(500));
        assert!(!second.is_finished(), "two at once");
        assert!(first.stop("-TERM"), "it ended with an error");
        let second = second.join().unwrap();
        assert_eq!(second.call("GET", "/api/terminal", TOKEN, "").0, 200);
    });
}

#[test]
#[ignore = "slow: waits as long as the program does for the other to go"]
fn a_second_one_on_the_same_data_says_why_it_does_not_start() {
    let home = tempfile::tempdir().unwrap();
    let data = home.path().join("data");
    let first = Daemon::start(home.path(), |command| {
        command.args(["--token", TOKEN, "--data-dir"]).arg(&data);
    });
    let output = run_to_end(
        workspaced(home.path())
            .args(["--port", "0", "--data-dir"])
            .arg(&data),
    );
    assert_eq!(output.status.code(), Some(1));
    let stderr = text(&output.stderr);
    let owner = format!("another Workspace (process {})", first.child.id());
    assert!(stderr.contains(&owner), "{stderr}");
    assert!(stderr.contains(&data.display().to_string()), "{stderr}");
    assert!(first.is_up());
}

/// What the daemon started must not keep the data directory locked either.
#[cfg(unix)]
#[test]
fn after_a_crash_the_next_one_starts_also_while_a_command_lives_on() {
    let home = tempfile::tempdir().unwrap();
    let start = || {
        Daemon::start(home.path(), |command| {
            command.args(["--token", TOKEN]);
        })
    };
    let first = start();
    let request = json!({
        "cwd": home.path(), "program": "/bin/sh",
        "args": ["-c", "trap '' HUP; echo $$ >pid.tmp; mv pid.tmp pid; exec sleep 60"],
    });
    let (status, created) = first.call("POST", "/api/terminal", TOKEN, &request.to_string());
    assert_eq!(status, 201, "{created}");
    let started = Instant::now();
    let pid = loop {
        if let Ok(pid) = std::fs::read_to_string(home.path().join("pid")) {
            break pid.trim().to_string();
        }
        assert!(started.elapsed() < PATIENCE);
        std::thread::sleep(Duration::from_millis(5));
    };
    let kill = |signal: &str| Command::new("kill").args([signal, &pid]).status().unwrap();

    // Dropping it is `kill -9`.
    drop(first);
    let alive = kill("-0").success();
    let next = std::panic::catch_unwind(start);
    kill("-KILL");
    assert!(alive, "the command was to outlive the daemon");
    assert!(next.is_ok(), "the next one did not start");
}

#[cfg(unix)]
fn stops_well_and_remembers(signal: &str) {
    let home = tempfile::tempdir().unwrap();
    let data = home.path().join("data");
    let start = || {
        Daemon::start(home.path(), |command| {
            command.args(["--token", TOKEN, "--data-dir"]).arg(&data);
        })
    };

    let daemon = start();
    let request = json!({
        "cwd": home.path(), "program": "/bin/sh", "args": ["-c", "read line"],
    });
    let (status, created) = daemon.call("POST", "/api/terminal", TOKEN, &request.to_string());
    assert_eq!(status, 201, "{created}");
    assert!(daemon.stop(signal), "{signal}: it ended with an error");

    let daemon = start();
    let (_, listed) = daemon.call("GET", "/api/terminal", TOKEN, "");
    assert_eq!(listed.as_array().map(Vec::len), Some(1), "{listed}");
    assert_eq!(listed[0]["id"], created["id"]);
    assert!(daemon.stop("-INT"), "it ended with an error");
}
