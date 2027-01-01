//! Tests of `/api/terminal`, including the WebSocket, against real processes.
//!
//! Every wait is "until it happens, or fail after `PATIENCE`", and every test
//! removes the terminals it made, which kills their processes.

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tokio::net::TcpStream;
use tokio::time::timeout;
use tokio_tungstenite::{
    client_async, connect_async, tungstenite::Error as WsError, tungstenite::Message,
    MaybeTlsStream, WebSocketStream,
};
use tower::ServiceExt;
use workspace_core::Core;

const PATIENCE: Duration = Duration::from_secs(20);
const TOKEN: &str = "secret";

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Daemon {
    app: Router,
    addr: SocketAddr,
    cwd: String,
    server: tokio::task::JoinHandle<std::io::Result<()>>,
    _tmp: tempfile::TempDir,
}

impl Drop for Daemon {
    fn drop(&mut self) {
        self.server.abort();
    }
}

async fn daemon() -> Daemon {
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(tmp.path().join("data")).unwrap());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(workspace_daemon::serve(
        core.clone(),
        listener,
        Some(TOKEN.into()),
    ));
    Daemon {
        app: workspace_daemon::app(core, Some(TOKEN.into())),
        addr,
        cwd: tmp.path().to_string_lossy().into_owned(),
        server,
        _tmp: tmp,
    }
}

impl Daemon {
    /// Sends a request with the token and returns the status and JSON body
    /// (`Null` for an empty body).
    async fn call(&self, method: &str, uri: &str, body: Option<Value>) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(method)
            .uri(uri)
            .header("authorization", format!("Bearer {TOKEN}"));
        let request = match body {
            Some(body) => request
                .header("content-type", "application/json")
                .body(Body::from(body.to_string())),
            None => request.body(Body::empty()),
        }
        .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let json = serde_json::from_slice(&bytes).unwrap_or(Value::Null);
        (status, json)
    }

    /// Starts `/bin/sh -c <script>` and returns the terminal id.
    async fn sh(&self, script: &str) -> String {
        let (status, body) = self
            .call(
                "POST",
                "/api/terminal",
                Some(json!({ "cwd": self.cwd, "program": "/bin/sh", "args": ["-c", script] })),
            )
            .await;
        assert_eq!(status, StatusCode::CREATED, "{body}");
        body["id"].as_str().unwrap().to_owned()
    }

    async fn list(&self) -> Vec<Value> {
        let (status, body) = self.call("GET", "/api/terminal", None).await;
        assert_eq!(status, StatusCode::OK);
        body.as_array().unwrap().clone()
    }

    /// Polls the list until the terminal is reported as exited.
    async fn exited(&self, id: &str) -> Value {
        let wait = async {
            loop {
                let found = self.list().await.into_iter().find(|t| t["id"] == id);
                match found {
                    Some(terminal) if terminal["running"] == false => return terminal,
                    Some(_) => tokio::time::sleep(Duration::from_millis(10)).await,
                    None => panic!("terminal {id} is not listed"),
                }
            }
        };
        timeout(PATIENCE, wait)
            .await
            .expect("the process exits in time")
    }

    fn ws_url(&self, id: &str, token: &str) -> String {
        format!("ws://{}/api/terminal/{id}/ws?token={token}", self.addr)
    }

    async fn attach(&self, id: &str) -> Socket {
        connect_async(self.ws_url(id, TOKEN)).await.unwrap().0
    }

    /// Attaches over a connection that takes in very little before the client
    /// reads it, like a device on a slow link. (Left alone, a loopback
    /// connection will hold several megabytes on the client's behalf.)
    async fn attach_slowly(&self, id: &str) -> Socket {
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(4096).unwrap();
        let stream = socket.connect(self.addr).await.unwrap();
        client_async(self.ws_url(id, TOKEN), MaybeTlsStream::Plain(stream))
            .await
            .unwrap()
            .0
    }
}

/// Reads frames until the output so far satisfies `done`. Returns the output.
async fn output_until(socket: &mut Socket, done: impl Fn(&str) -> bool) -> String {
    let mut seen = Vec::new();
    let wait = async {
        while !done(&String::from_utf8_lossy(&seen)) {
            match socket.next().await {
                Some(Ok(Message::Binary(bytes))) => seen.extend_from_slice(&bytes),
                Some(Ok(_)) => {}
                other => panic!("socket ended early: {other:?}"),
            }
        }
    };
    let finished = timeout(PATIENCE, wait).await.is_ok();
    let text = String::from_utf8_lossy(&seen).into_owned();
    assert!(finished, "expected output did not arrive; saw {text:?}");
    text
}

/// Reads frames until the daemon's exit message. Returns its JSON.
async fn exit_message(socket: &mut Socket) -> Value {
    let wait = async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Text(text))) => {
                    return serde_json::from_str::<Value>(&text).unwrap()
                }
                Some(Ok(_)) => {}
                other => panic!("socket ended before the exit message: {other:?}"),
            }
        }
    };
    timeout(PATIENCE, wait)
        .await
        .expect("an exit message in time")
}

/// Reads frames until the daemon's exit message and returns what a terminal
/// emulator would have been given: the output, started over at every reset.
/// Also returns how many resets there were.
async fn screen_until_exit(socket: &mut Socket) -> (String, usize) {
    let mut seen = Vec::new();
    let mut resets = 0;
    let wait = async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Binary(bytes))) => seen.extend_from_slice(&bytes),
                Some(Ok(Message::Text(text))) => {
                    let message: Value = serde_json::from_str(&text).unwrap();
                    match message["type"].as_str() {
                        Some("reset") => {
                            seen.clear();
                            resets += 1;
                        }
                        Some("exit") => return,
                        Some("attached") => {}
                        other => panic!("unexpected message type {other:?}"),
                    }
                }
                Some(Ok(_)) => {}
                other => panic!("socket ended before the exit message: {other:?}"),
            }
        }
    };
    let finished = timeout(PATIENCE, wait).await.is_ok();
    assert!(finished, "no exit message after {} bytes", seen.len());
    (String::from_utf8_lossy(&seen).into_owned(), resets)
}

/// The numbers printed by `seq`, one per line. A line ending is sometimes
/// "\r\r\n" under load (the pty layer does that), which shows the same.
fn numbers(screen: &str) -> Vec<u64> {
    screen
        .lines()
        .filter_map(|line| line.trim_end_matches('\r').parse().ok())
        .collect()
}

/// True once the daemon has closed the socket.
async fn closes(socket: &mut Socket) -> bool {
    let wait = async {
        loop {
            match socket.next().await {
                Some(Ok(Message::Close(_))) | Some(Err(_)) | None => return,
                Some(Ok(_)) => {}
            }
        }
    };
    timeout(PATIENCE, wait).await.is_ok()
}

fn http_status(error: WsError) -> StatusCode {
    match error {
        WsError::Http(response) => response.status(),
        other => panic!("expected an HTTP error, got {other:?}"),
    }
}

#[tokio::test]
async fn create_list_resize_and_delete() {
    let daemon = daemon().await;
    assert!(daemon.list().await.is_empty());

    let (status, created) = daemon
        .call(
            "POST",
            "/api/terminal",
            Some(json!({
                "cwd": daemon.cwd,
                "program": "/bin/sh",
                "args": ["-c", "read line"],
                "title": "waiting",
                "cols": 90,
                "rows": 20,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    let id = created["id"].as_str().unwrap();

    // The list entry is exactly the contract other features rely on.
    let mut listed = daemon.list().await;
    // Where the process is now is said only where the system can tell, and
    // by its real path (the temporary folder is behind a link on macOS).
    if let Some(live) = listed[0].as_object_mut().unwrap().remove("live_cwd") {
        assert_eq!(
            std::fs::canonicalize(live.as_str().unwrap()).unwrap(),
            std::fs::canonicalize(&daemon.cwd).unwrap()
        );
    }
    assert_eq!(
        listed,
        vec![json!({
            "id": id,
            "title": "waiting",
            "cwd": daemon.cwd,
            "running": true,
            "exit_code": null,
            "shell": false,
        })]
    );
    assert_eq!(created, daemon.list().await[0]);

    let resize = format!("/api/terminal/{id}/resize");
    let (status, _) = daemon
        .call("POST", &resize, Some(json!({ "cols": 120, "rows": 40 })))
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, error) = daemon
        .call("POST", &resize, Some(json!({ "cols": 0, "rows": 40 })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error["code"], "invalid");

    let (status, _) = daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(daemon.list().await.is_empty());

    // Gone means gone, for every route.
    let (status, error) = daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");
    let (status, _) = daemon
        .call("POST", &resize, Some(json!({ "cols": 80, "rows": 24 })))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn create_rejects_bad_requests() {
    let daemon = daemon().await;
    let cases = [
        json!({ "cwd": format!("{}/missing", daemon.cwd) }),
        json!({ "cwd": daemon.cwd, "program": "workspace-no-such-program" }),
        json!({ "cwd": daemon.cwd, "args": ["-c", "echo no program"] }),
        json!({ "cwd": daemon.cwd, "program": "/bin/sh", "cols": 0 }),
    ];
    for body in cases {
        let (status, error) = daemon
            .call("POST", "/api/terminal", Some(body.clone()))
            .await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
        assert_eq!(error["code"], "invalid", "{body}");
    }
    assert!(daemon.list().await.is_empty());
}

#[tokio::test]
async fn routes_require_the_token() {
    let daemon = daemon().await;
    let id = daemon.sh("read line").await;

    let request = Request::get("/api/terminal").body(Body::empty()).unwrap();
    let response = daemon.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let error = connect_async(daemon.ws_url(&id, "wrong"))
        .await
        .unwrap_err();
    assert_eq!(http_status(error), StatusCode::UNAUTHORIZED);

    daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
}

#[tokio::test]
async fn websocket_for_an_unknown_terminal_is_a_404() {
    let daemon = daemon().await;
    let error = connect_async(daemon.ws_url("nope", TOKEN))
        .await
        .unwrap_err();
    assert_eq!(http_status(error), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn websocket_streams_output_takes_input_and_resizes_for_several_clients() {
    let daemon = daemon().await;
    let id = daemon
        .sh("printf 'ready\\n'; read a; stty size; read b; printf 'second:%s\\n' \"$b\"; read c")
        .await;

    // Input and a resize from the first client. Frames on one socket are
    // handled in order, so the resize lands before the newline is read.
    let mut first = daemon.attach(&id).await;
    output_until(&mut first, |text| text.contains("ready")).await;
    let resize = json!({ "type": "resize", "cols": 132, "rows": 50 }).to_string();
    first.send(Message::Text(resize.into())).await.unwrap();
    first
        .send(Message::Text("not json, ignored".into()))
        .await
        .unwrap();
    first
        .send(Message::Binary(b"\n".to_vec().into()))
        .await
        .unwrap();
    output_until(&mut first, |text| text.contains("50 132")).await;

    // A client attaching later is first sent what it missed.
    let mut second = daemon.attach(&id).await;
    let replay = output_until(&mut second, |text| text.contains("50 132")).await;
    assert!(replay.contains("ready"), "replay was {replay:?}");

    // Input from the second client is seen live by both.
    second
        .send(Message::Binary(b"hi\n".to_vec().into()))
        .await
        .unwrap();
    output_until(&mut first, |text| text.contains("second:hi")).await;
    output_until(&mut second, |text| text.contains("second:hi")).await;

    // Removing the terminal tells both clients it ended, then hangs up.
    let (status, _) = daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    for socket in [&mut first, &mut second] {
        assert_eq!(
            exit_message(socket).await,
            json!({ "type": "exit", "exit_code": null })
        );
        assert!(closes(socket).await, "the daemon closes the socket");
    }
}

#[tokio::test]
async fn websocket_delivers_a_burst_of_output_without_losing_a_line() {
    let daemon = daemon().await;
    // Held by `read` until the client is attached, so all of it is live.
    let id = daemon.sh("read go; seq 1 20000").await;
    let mut socket = daemon.attach(&id).await;
    socket
        .send(Message::Binary(b"\n".to_vec().into()))
        .await
        .unwrap();

    // 20000 lines fit in the scrollback, so even a reset loses none of them.
    let (screen, _) = screen_until_exit(&mut socket).await;
    let seen = numbers(&screen);
    let arrived: std::collections::HashSet<u64> = seen.iter().copied().collect();
    let missing = (1..=20000u64).filter(|n| !arrived.contains(n)).count();
    assert_eq!(missing, 0, "{missing} of 20000 lines never arrived");
    assert_eq!(seen, (1..=20000).collect::<Vec<u64>>(), "in order, once");

    daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
}

#[tokio::test]
#[ignore = "slow"]
async fn websocket_resets_a_client_that_fell_behind_instead_of_leaving_gaps() {
    let daemon = daemon().await;
    // About 7 MiB: far more than the scrollback and the socket's buffers hold.
    // (BSD `seq` prints one million as "1e+06", hence the odd count.)
    let id = daemon.sh("read go; seq 1 999999").await;
    let mut slow = daemon.attach_slowly(&id).await;
    slow.send(Message::Binary(b"\n".to_vec().into()))
        .await
        .unwrap();

    // The client reads nothing, and the terminal still runs to its end: a
    // slow client holds nothing back.
    let exited = daemon.exited(&id).await;
    assert_eq!(exited["exit_code"], 0);

    // Whatever the client now shows has no hole in it and ends with the end.
    let (screen, resets) = screen_until_exit(&mut slow).await;
    assert!(resets > 0, "a client this far behind is told to start over");
    let seen = numbers(&screen);
    // After a reset the first line may be cut, like any scrollback replay.
    let whole = &seen[1..];
    assert_eq!(whole.last(), Some(&999_999));
    assert!(
        whole.windows(2).all(|pair| pair[1] == pair[0] + 1),
        "the lines on screen are consecutive"
    );

    daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
}

#[tokio::test]
async fn the_first_frame_names_the_process() {
    let daemon = daemon().await;
    let id = daemon.sh("printf hello; read line").await;
    let other = daemon.sh("read line").await;
    let mut names = Vec::new();
    for id in [&id, &id, &other] {
        let mut socket = daemon.attach(id).await;
        let first = timeout(PATIENCE, socket.next()).await.unwrap().unwrap();
        let Message::Text(text) = first.unwrap() else {
            panic!("the first frame is not text");
        };
        let message: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(message["type"], "attached");
        names.push(message["process"].as_str().unwrap().to_owned());
    }
    assert_eq!(names[0], names[1]);
    assert_ne!(names[0], names[2]);
}

#[tokio::test]
async fn clear_forgets_the_output_for_every_client() {
    let daemon = daemon().await;
    let id = daemon.sh("printf 'one\\ntwo\\n$ '; read line").await;
    let mut socket = daemon.attach(&id).await;
    output_until(&mut socket, |text| text.ends_with("$ ")).await;

    let clear = format!("/api/terminal/{id}/clear");
    let (status, body) = daemon.call("POST", &clear, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    // The client that was there starts over from the line that is left.
    let next = timeout(PATIENCE, socket.next()).await.unwrap().unwrap();
    assert_eq!(next.unwrap(), Message::text(r#"{"type":"reset"}"#));
    let next = timeout(PATIENCE, socket.next()).await.unwrap().unwrap();
    assert_eq!(next.unwrap(), Message::binary(&b"$ "[..]));
    // And so does one that comes later.
    let mut later = daemon.attach(&id).await;
    assert_eq!(output_until(&mut later, |text| text == "$ ").await, "$ ");

    daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
    let (status, _) = daemon.call("POST", &clear, None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn kill_ends_the_process_and_keeps_the_terminal_and_its_output() {
    let daemon = daemon().await;
    let id = daemon.sh("printf ready; read line").await;
    let mut socket = daemon.attach(&id).await;
    output_until(&mut socket, |text| text.contains("ready")).await;

    let kill = format!("/api/terminal/{id}/kill");
    let (status, body) = daemon.call("POST", &kill, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body}");
    assert_eq!(
        exit_message(&mut socket).await,
        json!({ "type": "exit", "exit_code": null })
    );

    // Still listed, as ended, and what it printed can still be read.
    let listed = daemon.exited(&id).await;
    assert_eq!(listed["exit_code"], Value::Null);
    let mut later = daemon.attach(&id).await;
    assert_eq!(
        output_until(&mut later, |text| text == "ready").await,
        "ready"
    );
    assert_eq!(
        exit_message(&mut later).await,
        json!({ "type": "exit", "exit_code": null })
    );

    // Killing what already ended is fine; an unknown terminal is a 404.
    let (status, _) = daemon.call("POST", &kill, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, error) = daemon.call("POST", "/api/terminal/nope/kill", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error["code"], "not_found");

    daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
}

#[tokio::test]
async fn malformed_bodies_get_the_json_error_shape() {
    let daemon = daemon().await;
    let id = daemon.sh("read line").await;
    let resize = format!("/api/terminal/{id}/resize");

    for uri in ["/api/terminal", resize.as_str()] {
        // Not JSON, JSON of the wrong shape, and no body at all.
        let requests = [
            (Some("application/json"), "{bad"),
            (Some("application/json"), r#"{"cols":"wide","rows":[]}"#),
            (None, ""),
        ];
        for (content_type, body) in requests {
            let mut request = Request::post(uri).header("authorization", format!("Bearer {TOKEN}"));
            if let Some(content_type) = content_type {
                request = request.header("content-type", content_type);
            }
            let request = request.body(Body::from(body)).unwrap();
            let response = daemon.app.clone().oneshot(request).await.unwrap();
            assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{uri} {body:?}");
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let error: Value = serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| panic!("{uri} {body:?} answered {bytes:?}, not JSON"));
            assert_eq!(error["code"], "invalid", "{uri} {body:?}");
            assert!(error["message"].is_string(), "{uri} {body:?}");
        }
    }

    // Nothing was started by the bad requests.
    assert_eq!(daemon.list().await.len(), 1);
    daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
}

#[tokio::test]
async fn websocket_replays_output_and_exit_code_of_a_finished_terminal() {
    let daemon = daemon().await;
    let id = daemon.sh("printf hello; exit 3").await;
    let exited = daemon.exited(&id).await;
    assert_eq!(exited["exit_code"], 3);

    let mut socket = daemon.attach(&id).await;
    assert_eq!(
        output_until(&mut socket, |text| text == "hello").await,
        "hello"
    );
    assert_eq!(
        exit_message(&mut socket).await,
        json!({ "type": "exit", "exit_code": 3 })
    );

    let (status, _) = daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
}

#[tokio::test]
async fn terminal_events_reach_the_events_stream() {
    let daemon = daemon().await;
    let url = format!("ws://{}/api/events?token={TOKEN}", daemon.addr);
    let (mut events, _) = connect_async(url).await.unwrap();

    // The events subscription starts when the upgrade completes, which can be
    // just after `connect_async` returns. Start terminals until one is seen.
    let seen = timeout(PATIENCE, async {
        loop {
            let id = daemon.sh("exit 2").await;
            let wait = async {
                let mut created = false;
                loop {
                    let frame = events.next().await.unwrap().unwrap();
                    let event: Value = serde_json::from_str(frame.to_text().unwrap()).unwrap();
                    if event["topic"] != "terminal" || event["payload"]["id"] != id.as_str() {
                        continue;
                    }
                    match event["kind"].as_str() {
                        Some("created") => created = true,
                        Some("exited") if created => return event["payload"].clone(),
                        _ => {}
                    }
                }
            };
            let outcome = timeout(Duration::from_millis(500), wait).await;
            daemon.exited(&id).await;
            daemon
                .call("DELETE", &format!("/api/terminal/{id}"), None)
                .await;
            if let Ok(payload) = outcome {
                return (id, payload);
            }
        }
    })
    .await
    .expect("created and exited events in time");

    let (id, payload) = seen;
    assert_eq!(payload, json!({ "id": id, "exit_code": 2 }));
}

/// Keep-alive pings and messages from a newer client are not input.
#[tokio::test]
async fn websocket_ignores_pings_and_messages_it_does_not_know() {
    let daemon = daemon().await;
    let id = daemon.sh("read line; printf 'got<%s>' \"$line\"").await;
    let mut socket = daemon.attach(&id).await;

    socket.send(Message::Ping("p".into())).await.unwrap();
    for text in ["not json", r#"{"type":"from-the-future"}"#] {
        socket.send(Message::text(text)).await.unwrap();
    }
    socket
        .send(Message::Binary(b"hello\n".to_vec().into()))
        .await
        .unwrap();
    output_until(&mut socket, |text| text.contains("got<hello>")).await;

    daemon
        .call("DELETE", &format!("/api/terminal/{id}"), None)
        .await;
}
