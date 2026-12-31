//! Tests of the daemon's shared surface: health, authentication, events.

use std::time::Duration;

use std::sync::Arc;

use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use futures_util::StreamExt;
use http_body_util::BodyExt;
use tower::ServiceExt;
use workspace_core::Core;
use workspace_protocol::{ApiError, Event, Health};

fn core() -> (Arc<Core>, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    (Arc::new(Core::new(tmp.path()).unwrap()), tmp)
}

async fn status(app: axum::Router, request: Request<Body>) -> StatusCode {
    app.oneshot(request).await.unwrap().status()
}

fn get(uri: &str) -> Request<Body> {
    Request::get(uri).body(Body::empty()).unwrap()
}

#[tokio::test]
async fn health_needs_no_token() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some("secret".into()));
    let response = app.oneshot(get("/health")).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let health: Health = serde_json::from_slice(&body).unwrap();
    assert_eq!(health.name, "workspaced");
}

#[tokio::test]
async fn api_rejects_missing_and_wrong_tokens() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some("secret".into()));

    let response = app.clone().oneshot(get("/api/worktrees")).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let error: ApiError = serde_json::from_slice(&body).unwrap();
    assert_eq!(error.code, "unauthorized");

    let wrong = Request::get("/api/worktrees")
        .header("authorization", "Bearer nope")
        .body(Body::empty())
        .unwrap();
    assert_eq!(status(app.clone(), wrong).await, StatusCode::UNAUTHORIZED);
    assert_eq!(
        status(app, get("/api/worktrees?token=nope")).await,
        StatusCode::UNAUTHORIZED
    );
}

#[tokio::test]
async fn api_accepts_the_token_as_header_or_query() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some("secret".into()));

    // The route does not exist yet, so "authorized" shows up as 404, not 401.
    let header = Request::get("/api/nothing-here")
        .header("authorization", "Bearer secret")
        .body(Body::empty())
        .unwrap();
    assert_eq!(status(app.clone(), header).await, StatusCode::NOT_FOUND);
    assert_eq!(
        status(app, get("/api/nothing-here?token=secret")).await,
        StatusCode::NOT_FOUND
    );
}

/// A token with `+`, `/` and `=` (base64 has all three), and how
/// `URLSearchParams` writes it into a WebSocket URL.
const AWKWARD: &str = "a+b/c=";
const AWKWARD_ENCODED: &str = "a%2Bb%2Fc%3D";

#[tokio::test]
async fn api_accepts_a_percent_encoded_query_token() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some(AWKWARD.into()));
    let with = |token: &str| {
        status(
            app.clone(),
            get(&format!("/api/nothing-here?token={token}")),
        )
    };

    assert_eq!(with(AWKWARD_ENCODED).await, StatusCode::NOT_FOUND);
    // Lower-case escapes, and the token pasted as it is.
    assert_eq!(with("a%2bb%2fc%3d").await, StatusCode::NOT_FOUND);
    assert_eq!(with(AWKWARD).await, StatusCode::NOT_FOUND);
    let header = Request::get("/api/nothing-here")
        .header("authorization", format!("Bearer {AWKWARD}"))
        .body(Body::empty())
        .unwrap();
    assert_eq!(status(app.clone(), header).await, StatusCode::NOT_FOUND);

    for wrong in ["a%2Bb%2Fc", "a%2Bb%2Fc%3D%3D", "a%20b%2Fc%3D", "a-b_c", ""] {
        assert_eq!(with(wrong).await, StatusCode::UNAUTHORIZED, "{wrong:?}");
    }
    // A header that is wrong is not rescued by the query.
    let mixed = Request::get(format!("/api/nothing-here?token={AWKWARD_ENCODED}"))
        .header("authorization", "Bearer nope")
        .body(Body::empty())
        .unwrap();
    assert_eq!(status(app, mixed).await, StatusCode::UNAUTHORIZED);
}

#[tokio::test]
async fn events_websocket_accepts_a_percent_encoded_token() {
    let (core, _tmp) = core();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(workspace_daemon::serve(
        core,
        listener,
        Some(AWKWARD.into()),
    ));

    let url = format!("ws://{addr}/api/events?token={AWKWARD_ENCODED}");
    tokio_tungstenite::connect_async(url)
        .await
        .expect("the encoded token opens the event stream");

    let wrong = format!("ws://{addr}/api/events?token=a%2Bb");
    assert!(tokio_tungstenite::connect_async(wrong).await.is_err());

    server.abort();
}

#[tokio::test]
async fn api_is_open_when_no_token_is_configured() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, None);
    assert_eq!(
        status(app, get("/api/nothing-here")).await,
        StatusCode::NOT_FOUND
    );
}

#[tokio::test]
async fn events_websocket_streams_bus_events() {
    let (core, _tmp) = core();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(workspace_daemon::serve(
        core.clone(),
        listener,
        Some("secret".into()),
    ));

    let url = format!("ws://{addr}/api/events?token=secret");
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();

    // The subscription is created when the upgrade completes, which can be
    // just after connect_async returns; publish until the event arrives.
    let publisher = tokio::spawn(async move {
        loop {
            core.ctx
                .events
                .publish("agents", "finished", serde_json::json!({ "id": "a1" }));
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
    });

    let event = next_event(&mut socket).await;
    assert_eq!(
        (event.topic.as_str(), event.kind.as_str()),
        ("agents", "finished")
    );
    assert_eq!(event.payload["id"], "a1");

    publisher.abort();
    server.abort();
}

async fn next_frame<S>(socket: &mut S) -> Event
where
    S: futures_util::Stream<
            Item = Result<
                tokio_tungstenite::tungstenite::Message,
                tokio_tungstenite::tungstenite::Error,
            >,
        > + Unpin,
{
    let frame = tokio::time::timeout(std::time::Duration::from_secs(10), socket.next())
        .await
        .expect("an event within 10s")
        .unwrap()
        .unwrap();
    serde_json::from_str(frame.to_text().unwrap()).unwrap()
}

/// The next event that is not a heartbeat. One of those can come at any time.
async fn next_event<S>(socket: &mut S) -> Event
where
    S: futures_util::Stream<
            Item = Result<
                tokio_tungstenite::tungstenite::Message,
                tokio_tungstenite::tungstenite::Error,
            >,
        > + Unpin,
{
    // One limit for all of it: the heartbeats alone never let `next_frame` give up.
    let event = async {
        loop {
            let event = next_frame(socket).await;
            if event.topic != "heartbeat" {
                return event;
            }
        }
    };
    tokio::time::timeout(std::time::Duration::from_secs(10), event)
        .await
        .expect("an event within 10s")
}

/// The bus keeps a limited number of events for a client that is slow to
/// read. What it missed is not sent later; it is told that there was a gap.
#[tokio::test]
async fn a_client_that_fell_behind_is_told_that_it_missed_events() {
    let (core, _tmp) = core();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(workspace_daemon::serve(
        core.clone(),
        listener,
        Some("secret".into()),
    ));
    let url = format!("ws://{addr}/api/events?token=secret");
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    // Wait until the daemon forwards to this client.
    let publisher = tokio::spawn({
        let core = core.clone();
        async move {
            loop {
                core.ctx.events.publish("test", "ready", ());
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            }
        }
    });
    next_event(&mut socket).await;
    publisher.abort();
    let _ = publisher.await;

    // Far more at once than the bus keeps: the forwarder cannot keep up.
    for number in 0..5000 {
        core.ctx
            .events
            .publish("test", "burst", serde_json::json!({ "n": number }));
    }

    let lagged = loop {
        let event = next_event(&mut socket).await;
        if event.topic == "connection" {
            break event;
        }
        assert_ne!(event.kind, "burst", "nothing was missed");
    };
    assert_eq!(lagged.kind, "lagged");
    let missed = lagged.payload["missed"].as_u64().unwrap();
    assert!(missed > 0 && missed <= 5000, "{missed}");
    // What the bus still had follows.
    assert_eq!(next_event(&mut socket).await.kind, "burst");
    server.abort();
}

/// Silence is how a client tells a dead connection from a quiet daemon.
#[tokio::test]
async fn a_client_hears_from_a_daemon_on_which_nothing_happens() {
    let (core, _tmp) = core();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(workspace_daemon::serve(
        core,
        listener,
        Some("secret".into()),
    ));
    let url = format!("ws://{addr}/api/events?token=secret");
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    // At once, so the client knows what to expect, and then again.
    for _ in 0..2 {
        let beat = next_frame(&mut socket).await;
        assert_eq!((&*beat.topic, &*beat.kind), ("heartbeat", "beat"));
    }
    server.abort();
}

/// The runtime's thread that waits for the network runs the request that woke
/// it. If that one blocks, another thread has to take over.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_request_that_blocks_for_ever_does_not_stop_the_others() {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    async fn ask(socket: &mut tokio::net::TcpStream, path: &str) {
        let request =
            format!("GET {path} HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer secret\r\n\r\n");
        socket.write_all(request.as_bytes()).await.unwrap();
    }

    let (core, tmp) = core();
    // Reading a pipe nobody writes to never ends. Any file the daemon reads
    // while it answers would do.
    let agents = tmp.path().join("agents");
    std::fs::create_dir_all(&agents).unwrap();
    let pipe = agents.join("providers.toml");
    let made = std::process::Command::new("mkfifo").arg(&pipe).status();
    assert!(made.unwrap().success());

    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let addr = listener.local_addr().unwrap();
    // A runtime of its own, so that this test does not wake its threads.
    let daemon = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    daemon.spawn(async move {
        let listener = tokio::net::TcpListener::from_std(listener).unwrap();
        workspace_daemon::serve(core, listener, Some("secret".into())).await
    });

    // On a connection that is already open and idle, as a browser's are: the
    // request then wakes one thread only.
    let mut stuck = tokio::net::TcpStream::connect(addr).await.unwrap();
    ask(&mut stuck, "/health").await;
    let mut answer = [0; 12];
    stuck.read_exact(&mut answer).await.unwrap();
    tokio::time::sleep(Duration::from_millis(300)).await;
    ask(&mut stuck, "/api/agents/providers").await;
    tokio::time::sleep(Duration::from_millis(300)).await;

    let health = async {
        let mut other = tokio::net::TcpStream::connect(addr).await.unwrap();
        ask(&mut other, "/health").await;
        other.read_exact(&mut answer).await.unwrap();
        answer
    };
    let answered = tokio::time::timeout(Duration::from_secs(10), health).await;
    // Let the stuck read end, so that nothing outlives the test.
    drop(std::fs::OpenOptions::new().write(true).open(&pipe));
    daemon.shutdown_background();
    assert_eq!(&answered.expect("/health within 10s"), b"HTTP/1.1 200");
}

/// Every route under `/api`, with every method it takes.
const ROUTES: &[(&str, &[&str])] = &[
    ("/api/events", &["GET"]),
    ("/api/worktrees", &["GET", "POST", "DELETE"]),
    ("/api/worktrees/pulls", &["GET"]),
    ("/api/worktrees/show", &["POST"]),
    ("/api/worktrees/hide", &["POST"]),
    ("/api/worktrees/repos", &["GET", "POST"]),
    ("/api/worktrees/repos/x", &["DELETE"]),
    ("/api/worktrees/setup/run", &["POST"]),
    ("/api/worktrees/setup/dismiss", &["POST"]),
    ("/api/worktrees/repos/x/setup", &["GET", "PATCH"]),
    ("/api/terminal", &["GET", "POST"]),
    ("/api/terminal/x", &["DELETE"]),
    ("/api/terminal/x/kill", &["POST"]),
    ("/api/terminal/x/resize", &["POST"]),
    ("/api/terminal/x/ws", &["GET"]),
    ("/api/agents/providers", &["GET"]),
    ("/api/agents/models", &["GET"]),
    ("/api/agents/providers/x/login", &["POST"]),
    ("/api/agents/providers/x/logout", &["POST"]),
    ("/api/agents/sessions", &["GET", "POST"]),
    ("/api/agents/sessions/x", &["DELETE"]),
    ("/api/agents/spawned", &["GET"]),
    ("/api/agents/commands", &["GET"]),
    ("/api/agents/chats", &["GET", "POST"]),
    ("/api/agents/chats/x", &["GET", "DELETE"]),
    ("/api/agents/chats/x/messages", &["POST"]),
    ("/api/agents/chats/x/interrupt", &["POST"]),
    ("/api/agents/chats/x/stop", &["POST"]),
    ("/api/agents/chats/x/mode", &["POST"]),
    ("/api/agents/chats/x/worktrees", &["POST"]),
    ("/api/agents/chats/x/model", &["POST"]),
    ("/api/agents/chats/x/effort", &["POST"]),
    ("/api/agents/chats/x/mcp", &["POST"]),
    ("/api/agents/chats/x/title", &["POST"]),
    ("/api/agents/chats/x/permissions/y", &["GET", "POST"]),
    ("/api/agents/chats/x/questions/y", &["POST"]),
    ("/api/fs/tree", &["GET"]),
    ("/api/fs/files", &["GET"]),
    ("/api/fs/file", &["GET", "PUT", "DELETE"]),
    ("/api/fs/image", &["GET"]),
    ("/api/fs/create", &["POST"]),
    ("/api/fs/rename", &["POST"]),
    ("/api/fs/drop", &["POST"]),
    ("/api/network/providers", &["GET"]),
    ("/api/network/peers", &["GET"]),
    ("/api/network/probe", &["POST"]),
    ("/api/network/self", &["GET"]),
    ("/api/pair", &["GET", "POST", "DELETE"]),
    ("/api/notify", &["GET", "POST", "DELETE"]),
    ("/api/notify/read", &["POST"]),
    ("/api/notify/x/read", &["POST"]),
    ("/api/notify/settings", &["GET", "PATCH"]),
    ("/api/notify/test", &["POST"]),
    ("/api/models/config", &["GET", "PUT"]),
    ("/api/models/transcribe", &["POST"]),
    ("/api/models/test", &["POST"]),
    ("/api/relay/status", &["GET"]),
    ("/api/relay/connect", &["POST"]),
    ("/api/relay/disconnect", &["POST"]),
    ("/api/search", &["GET"]),
    ("/api/changes", &["GET"]),
    ("/api/changes/diff", &["GET"]),
    ("/api/statusline", &["POST"]),
];

#[tokio::test]
async fn every_route_rejects_a_missing_or_wrong_token() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some("secret".into()));

    for (path, methods) in ROUTES {
        // The table is right about this route: a method no route has is
        // answered with the ones it does have, and no handler runs.
        let probe = Request::builder()
            .method("NOSUCHMETHOD")
            .uri(*path)
            .header("authorization", "Bearer secret")
            .body(Body::empty())
            .unwrap();
        let response = app.clone().oneshot(probe).await.unwrap();
        assert_eq!(
            response.status(),
            StatusCode::METHOD_NOT_ALLOWED,
            "{path} exists"
        );
        let mut allowed: Vec<_> = response.headers()["allow"]
            .to_str()
            .unwrap()
            .split(',')
            .filter(|method| *method != "HEAD")
            .collect();
        allowed.sort_unstable();
        let mut listed = methods.to_vec();
        listed.sort_unstable();
        assert_eq!(allowed, listed, "the methods of {path}");

        for method in *methods {
            for (header, query) in [
                (None, ""),
                (None, "?token=nope"),
                (None, "?token="),
                (Some("Bearer nope"), ""),
                (Some("Bearer "), ""),
                // The right word in the wrong place.
                (Some("secret"), ""),
                (Some("Basic secret"), ""),
            ] {
                let mut request = Request::builder()
                    .method(*method)
                    .uri(format!("{path}{query}"));
                if let Some(header) = header {
                    request = request.header("authorization", header);
                }
                let request = request.body(Body::empty()).unwrap();
                let response = app.clone().oneshot(request).await.unwrap();
                let what = format!("{method} {path}{query} with {header:?}");
                assert_eq!(response.status(), StatusCode::UNAUTHORIZED, "{what}");
                let body = response.into_body().collect().await.unwrap().to_bytes();
                let error: ApiError = serde_json::from_slice(&body).unwrap();
                assert_eq!(error.code, "unauthorized", "{what}");
            }
        }
    }
}

/// Sends JSON, with the token when `token` says so, and reads JSON.
async fn send(
    app: &axum::Router,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: serde_json::Value,
) -> (StatusCode, serde_json::Value) {
    let mut request = Request::builder()
        .method(method)
        .uri(path)
        .header("content-type", "application/json");
    if let Some(token) = token {
        request = request.header("authorization", format!("Bearer {token}"));
    }
    let request = request.body(Body::from(body.to_string())).unwrap();
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap_or_default())
}

#[tokio::test]
async fn a_phone_trades_a_code_for_the_token_once() {
    use serde_json::{json, Value};

    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some("secret".into()));
    let secret = Some("secret");

    // Nothing is on show: no code works, an empty one neither.
    for code in ["", "secret"] {
        let (status, error) =
            send(&app, "POST", "/pair/claim", None, json!({ "code": code })).await;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_eq!(error["code"], "pair_code");
    }

    let (status, made) = send(&app, "POST", "/api/pair", secret, Value::Null).await;
    assert_eq!(status, StatusCode::OK);
    assert!(!made.to_string().contains("secret"), "{made}");
    let waiting = send(&app, "GET", "/api/pair", secret, Value::Null).await;
    assert_eq!(waiting.1, json!({ "waiting": true }));

    // The code opens nothing but the claim.
    let code = made["code"].as_str().unwrap();
    let (status, _) = send(&app, "GET", "/api/worktrees", Some(code), Value::Null).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let claim = json!({ "code": code });
    let (status, claimed) = send(&app, "POST", "/pair/claim", None, claim.clone()).await;
    assert_eq!(
        (status, claimed),
        (StatusCode::OK, json!({ "token": "secret" }))
    );
    let waiting = send(&app, "GET", "/api/pair", secret, Value::Null).await;
    assert_eq!(waiting.1, json!({ "waiting": false }));
    let (status, _) = send(&app, "POST", "/pair/claim", None, claim).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "used");

    let (_, made) = send(&app, "POST", "/api/pair", secret, Value::Null).await;
    let (status, _) = send(&app, "DELETE", "/api/pair", secret, Value::Null).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let claim = json!({ "code": made["code"] });
    let (status, _) = send(&app, "POST", "/pair/claim", None, claim).await;
    assert_eq!(status, StatusCode::FORBIDDEN, "cancelled");
}

/// A browser asks before it sends the token, and cannot put it in the asking.
#[tokio::test]
async fn a_browser_may_ask_first_without_the_token() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some("secret".into()));
    let request = Request::options("/api/worktrees")
        .header("origin", "http://localhost:1420")
        .header("access-control-request-method", "DELETE")
        .header("access-control-request-headers", "authorization")
        .body(Body::empty())
        .unwrap();
    let response = app.oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers();
    assert!(headers.contains_key("access-control-allow-origin"));
    assert!(headers.contains_key("access-control-allow-headers"));
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert!(body.is_empty(), "nothing about the worktrees is given away");
}

/// The stream only goes one way. What a client says is ignored, and does not
/// cost it the connection.
#[tokio::test]
async fn an_events_client_that_talks_still_gets_events() {
    use futures_util::SinkExt;
    use tokio_tungstenite::tungstenite::Message;

    let (core, _tmp) = core();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let server = tokio::spawn(workspace_daemon::serve(core.clone(), listener, None));
    let url = format!("ws://{addr}/api/events");
    let (mut socket, _) = tokio_tungstenite::connect_async(url).await.unwrap();

    socket.send(Message::text("hello?")).await.unwrap();
    socket
        .send(Message::Binary(vec![1, 2].into()))
        .await
        .unwrap();
    socket.send(Message::Ping("p".into())).await.unwrap();
    // The answer to the ping: everything before it has been read.
    let pong =
        async { while !matches!(socket.next().await.unwrap().unwrap(), Message::Pong(_)) {} };
    tokio::time::timeout(std::time::Duration::from_secs(10), pong)
        .await
        .expect("a pong within 10s");

    core.ctx.events.publish("test", "after", ());
    assert_eq!(next_event(&mut socket).await.kind, "after");
    server.abort();
}
