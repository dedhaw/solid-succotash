//! Tests of the `workspace-relay` program itself: its flags, what it refuses,
//! and that the flags reach the server. How the server behaves is tested in
//! `server.rs`.

use std::net::{Ipv4Addr, SocketAddr};
use std::process::{Output, Stdio};
use std::time::Duration;

use futures_util::StreamExt;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::{Child, Command};
use tokio_tungstenite::tungstenite::{client::IntoClientRequest, Error as WsError};
use workspace_protocol::relay::RelayToDaemon;

const PATIENCE: Duration = Duration::from_secs(20);
const SECRET: &str = "secret-for-tests";

/// The program, with nothing taken from the environment the tests run in.
/// It is killed when the test lets go of it.
fn relay() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_workspace-relay"));
    for name in [
        "WORKSPACE_RELAY_ADDR",
        "WORKSPACE_RELAY_SECRET",
        "WORKSPACE_RELAY_TIMEOUT_SECS",
        "WORKSPACE_RELAY_MAX_BODY_BYTES",
    ] {
        command.env_remove(name);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    command
}

/// Runs the program until it ends by itself.
async fn run_to_end(command: &mut Command) -> Output {
    command.stdout(Stdio::piped()).stderr(Stdio::piped());
    tokio::time::timeout(PATIENCE, command.output())
        .await
        .expect("it ends by itself")
        .unwrap()
}

/// The whole answer to `GET /health`.
async fn health(addr: SocketAddr) -> std::io::Result<String> {
    let mut stream = TcpStream::connect(addr).await?;
    let request = format!("GET /health HTTP/1.1\r\nhost: {addr}\r\nconnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).await?;
    let mut answer = String::new();
    stream.read_to_string(&mut answer).await?;
    Ok(answer)
}

/// Starts the program on a free port and waits until it listens.
async fn start(configure: impl Fn(&mut Command)) -> (Child, SocketAddr) {
    // The program does not tell which port it was given for port 0, so one is
    // picked here. It can still be taken when the program gets to it (even by
    // a copy of this listener, in a program another test started at the same
    // moment): it ends then, and another is tried.
    for _ in 0..5 {
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
        let addr = listener.local_addr().unwrap();
        drop(listener);
        let mut command = relay();
        command.args(["--addr", &addr.to_string()]);
        configure(&mut command);
        let mut child = command.spawn().unwrap();
        let listening = async {
            while child.try_wait().unwrap().is_none() {
                if health(addr).await.is_ok_and(|answer| !answer.is_empty()) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            false
        };
        if tokio::time::timeout(PATIENCE, listening)
            .await
            .expect("it listens or ends in time")
        {
            return (child, addr);
        }
    }
    panic!("it ended every time instead of listening");
}

#[tokio::test]
async fn flags_that_make_no_sense_are_refused() {
    for (args, expected) in [
        (["--addr", "localhost"], "--addr"),
        (["--timeout-secs", "soon"], "--timeout-secs"),
        (["--max-body-bytes", "-1"], "-1"),
    ] {
        let output = run_to_end(relay().args(args)).await;
        assert_eq!(output.status.code(), Some(2), "{args:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains(expected), "{args:?}: {stderr}");
    }
}

#[tokio::test]
async fn help_does_not_show_the_secret() {
    let output = run_to_end(relay().arg("--help").env("WORKSPACE_RELAY_SECRET", SECRET)).await;
    assert!(output.status.success());
    let help = String::from_utf8_lossy(&output.stdout);
    assert!(help.contains("WORKSPACE_RELAY_SECRET"), "{help}");
    assert!(!help.contains(SECRET), "{help}");
}

#[tokio::test]
async fn it_refuses_to_listen_off_loopback_without_a_secret() {
    // An empty secret is no secret.
    for secret in [None, Some("")] {
        let mut command = relay();
        command.args(["--addr", "0.0.0.0:0"]);
        if let Some(secret) = secret {
            command.env("WORKSPACE_RELAY_SECRET", secret);
        }
        let output = run_to_end(&mut command).await;
        assert_eq!(output.status.code(), Some(1), "{secret:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            stderr.contains("refusing to listen on 0.0.0.0:0 without a registration secret"),
            "{stderr}"
        );
    }
}

#[tokio::test]
async fn an_address_in_use_ends_it_with_an_error() {
    let taken = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.unwrap();
    let addr = taken.local_addr().unwrap().to_string();
    let output = run_to_end(relay().args(["--addr", &addr])).await;
    assert_eq!(output.status.code(), Some(1));
    assert!(!output.stderr.is_empty());
}

#[tokio::test]
async fn it_serves_with_the_secret_and_limit_it_was_given() {
    let (_relay, addr) = start(|command| {
        command
            .args(["--max-body-bytes", "1234"])
            .env("WORKSPACE_RELAY_SECRET", SECRET);
    })
    .await;

    let answer = health(addr).await.unwrap();
    assert!(answer.starts_with("HTTP/1.1 200"), "{answer}");
    assert!(answer.contains(r#""name":"workspace-relay""#), "{answer}");

    let register = |secret: &str| {
        let mut request = format!("ws://{addr}/register?machine_id=machine-0123456789abcdef")
            .into_client_request()
            .unwrap();
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {secret}").parse().unwrap());
        tokio_tungstenite::connect_async(request)
    };
    match register("wrong").await {
        Err(WsError::Http(response)) => assert_eq!(response.status(), 401),
        other => panic!("expected a refusal, got {other:?}"),
    }
    let (mut socket, _) = register(SECRET).await.unwrap();
    let hello = tokio::time::timeout(PATIENCE, socket.next())
        .await
        .expect("a hello in time")
        .unwrap()
        .unwrap();
    match serde_json::from_str(hello.to_text().unwrap()).unwrap() {
        RelayToDaemon::Hello { max_body_bytes, .. } => assert_eq!(max_body_bytes, 1234),
        other => panic!("expected hello, got {other:?}"),
    }
}
