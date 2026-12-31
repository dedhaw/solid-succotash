//! The relay feature, end to end and in-process, everything on 127.0.0.1:0:
//!
//!   raw HTTP client ─→ relay server ─(WebSocket)─ relay::Service ─→ local HTTP server
//!
//! The local HTTP server is a fake that records what reaches it, or (in the
//! last tests) the real daemon. Plus tests of the `/api/relay` routes.

use std::{
    net::SocketAddr,
    sync::{Arc, Mutex},
    time::Duration,
};

use axum::{
    body::Body,
    extract::{Request, State},
    http::{header::AUTHORIZATION, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Json, Router,
};
use http_body_util::BodyExt;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
};
use tower::ServiceExt;
use workspace_core::{
    relay::{Backoff, Service},
    Context, Core, EventBus,
};
use workspace_protocol::{
    relay::{ConnectRequest, RelayState, RelayStatus},
    ApiError, Event,
};

// The relay server's source, compiled into this test. The daemon crate does
// not depend on the relay crate (and must not: they ship separately), and the
// relay's one source file only needs crates the daemon already uses.
#[allow(dead_code)]
#[path = "../../relay/src/lib.rs"]
mod relay_server;

use relay_server::{Config, Relay};

const SECRET: &str = "registration-secret-for-tests";
const TOKEN: &str = "daemon-token-for-tests";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

struct RunningRelay {
    relay: Relay,
    addr: SocketAddr,
    task: JoinHandle<()>,
}

impl RunningRelay {
    fn url(&self) -> String {
        format!("http://{}", self.addr)
    }

    /// Stops listening and drops every daemon connection, like a process exit.
    async fn stop(self) -> SocketAddr {
        self.relay.shutdown();
        self.task.abort();
        let _ = self.task.await;
        self.addr
    }
}

fn relay_config() -> Config {
    Config {
        secret: Some(SECRET.into()),
        ..Config::default()
    }
}

async fn start_relay_on(addr: &str, config: Config) -> RunningRelay {
    let listener = TcpListener::bind(addr).await.unwrap();
    let addr = listener.local_addr().unwrap();
    let relay = Relay::new(config);
    let router = relay.router();
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    RunningRelay { relay, addr, task }
}

async fn start_relay(config: Config) -> RunningRelay {
    start_relay_on("127.0.0.1:0", config).await
}

/// One request as the fake daemon received it.
#[derive(Debug, Clone)]
struct Seen {
    method: String,
    path: String,
    query: Option<String>,
    headers: HeaderMap,
    body: Vec<u8>,
}

#[derive(Clone, Default)]
struct SeenLog(Arc<Mutex<Vec<Seen>>>);

impl SeenLog {
    fn all(&self) -> Vec<Seen> {
        self.0.lock().unwrap().clone()
    }
    fn last(&self) -> Seen {
        self.all()
            .last()
            .cloned()
            .expect("a request reached the daemon")
    }
}

/// Stands in for the daemon: insists on the token, records each authorised
/// request, and answers according to the path.
async fn fake_daemon(State(log): State<SeenLog>, request: Request) -> Response {
    let (parts, body) = request.into_parts();
    let body = body.collect().await.unwrap().to_bytes().to_vec();
    let authorised = parts
        .headers
        .get(AUTHORIZATION)
        .is_some_and(|value| value.as_bytes() == format!("Bearer {TOKEN}").as_bytes());
    if !authorised {
        let error = ApiError {
            code: "unauthorized".into(),
            message: "missing or wrong token".into(),
        };
        return (StatusCode::UNAUTHORIZED, Json(error)).into_response();
    }
    log.0.lock().unwrap().push(Seen {
        method: parts.method.to_string(),
        path: parts.uri.path().to_string(),
        query: parts.uri.query().map(str::to_string),
        headers: parts.headers.clone(),
        body: body.clone(),
    });
    match parts.uri.path() {
        "/slow" => {
            tokio::time::sleep(Duration::from_secs(30)).await;
            StatusCode::OK.into_response()
        }
        "/big" => vec![1u8; 4096].into_response(),
        "/missing" => {
            let error = ApiError {
                code: "not_found".into(),
                message: "no such thing".into(),
            };
            (StatusCode::NOT_FOUND, Json(error)).into_response()
        }
        "/redirect" => (StatusCode::FOUND, [("location", "/elsewhere")]).into_response(),
        // Everything else echoes the body back with a distinctive status.
        _ => (
            StatusCode::CREATED,
            [
                ("content-type", "application/octet-stream"),
                ("x-daemon", "fake"),
            ],
            body,
        )
            .into_response(),
    }
}

async fn start_fake_daemon() -> (SocketAddr, SeenLog, JoinHandle<()>) {
    let log = SeenLog::default();
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = Router::new().fallback(fake_daemon).with_state(log.clone());
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    (addr, log, task)
}

fn new_service() -> (Service, EventBus, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    let events = EventBus::new();
    let service = Service::new(Context {
        events: events.clone(),
        data_dir: tmp.path().to_path_buf(),
    });
    service.set_backoff(Backoff {
        initial: Duration::from_millis(30),
        max: Duration::from_millis(120),
    });
    (service, events, tmp)
}

fn connect_request(relay: &RunningRelay) -> ConnectRequest {
    ConnectRequest {
        relay_url: Some(relay.url()),
        secret: Some(SECRET.into()),
        ..ConnectRequest::default()
    }
}

async fn wait_until(what: &str, mut check: impl FnMut() -> bool) {
    for _ in 0..500 {
        if check() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("timed out waiting for {what}");
}

async fn wait_for_state(service: &Service, state: RelayState) -> RelayStatus {
    wait_until(&format!("relay state {state:?}"), || {
        service.status().state == state
    })
    .await;
    service.status()
}

/// A relay, a fake daemon and a connected service.
struct Stack {
    relay: RunningRelay,
    seen: SeenLog,
    service: Service,
    machine: String,
    _tmp: tempfile::TempDir,
    _daemon: JoinHandle<()>,
}

impl Stack {
    async fn new(config: Config) -> Self {
        let relay = start_relay(config).await;
        let (local, seen, daemon) = start_fake_daemon().await;
        let (service, _events, tmp) = new_service();
        service
            .connect(connect_request(&relay), &format!("http://{local}"))
            .await
            .unwrap();
        let status = wait_for_state(&service, RelayState::Connected).await;
        Self {
            relay,
            seen,
            service,
            machine: status.machine_id.unwrap(),
            _tmp: tmp,
            _daemon: daemon,
        }
    }

    /// Sends an authorised request through the relay.
    async fn send(&self, method: &str, path: &str, headers: &[(&str, &str)], body: &[u8]) -> Reply {
        let mut all = vec![("authorization", format!("Bearer {TOKEN}"))];
        all.extend(headers.iter().map(|(k, v)| (*k, v.to_string())));
        let target = format!("/m/{}{path}", self.machine);
        http(self.relay.addr, method, &target, &all, body).await
    }
}

/// A response read off the wire.
#[derive(Debug)]
struct Reply {
    status: u16,
    headers: Vec<(String, String)>,
    body: Vec<u8>,
}

impl Reply {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    }
    fn error(&self) -> ApiError {
        serde_json::from_slice(&self.body).expect("a JSON error body")
    }
    /// The relay's own errors carry a marker header; the daemon's do not.
    fn is_from_relay(&self) -> bool {
        self.header("x-workspace-relay-error") == Some("1")
    }
}

/// A minimal HTTP/1.1 client over a plain socket, so these tests exercise the
/// relay through a real listener without adding an HTTP client dependency.
async fn http(
    addr: SocketAddr,
    method: &str,
    target: &str,
    headers: &[(&str, String)],
    body: &[u8],
) -> Reply {
    let mut stream = TcpStream::connect(addr).await.unwrap();
    let mut head = format!(
        "{method} {target} HTTP/1.1\r\nhost: {addr}\r\nconnection: close\r\ncontent-length: {}\r\n",
        body.len()
    );
    for (name, value) in headers {
        head.push_str(&format!("{name}: {value}\r\n"));
    }
    head.push_str("\r\n");
    stream.write_all(head.as_bytes()).await.unwrap();
    // The server may answer (and stop reading) before a large body is fully
    // written, so a write error here is not a test failure.
    let _ = stream.write_all(body).await;

    let mut raw = Vec::new();
    let _ = tokio::time::timeout(Duration::from_secs(20), stream.read_to_end(&mut raw))
        .await
        .expect("a response within 20s");
    let split = raw
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .expect("a complete response head");
    let head = String::from_utf8(raw[..split].to_vec()).unwrap();
    let mut lines = head.split("\r\n");
    let status = lines
        .next()
        .unwrap()
        .split(' ')
        .nth(1)
        .unwrap()
        .parse()
        .unwrap();
    let headers: Vec<(String, String)> = lines
        .filter_map(|line| line.split_once(':'))
        .map(|(name, value)| (name.trim().to_ascii_lowercase(), value.trim().to_string()))
        .collect();
    let reply = Reply {
        status,
        headers,
        body: raw[split + 4..].to_vec(),
    };
    assert_ne!(
        reply.header("transfer-encoding"),
        Some("chunked"),
        "this client does not decode chunked bodies"
    );
    reply
}

// ---------------------------------------------------------------------------
// End to end
// ---------------------------------------------------------------------------

#[tokio::test]
async fn a_request_round_trips_through_the_relay() {
    let stack = Stack::new(relay_config()).await;
    let binary: Vec<u8> = (0..=255u8).cycle().take(70_000).collect();

    let reply = stack
        .send(
            "PUT",
            "/api/files/a%20b.bin?mode=overwrite&tag=x%2Fy",
            &[
                ("content-type", "application/octet-stream"),
                ("x-custom", "kept"),
            ],
            &binary,
        )
        .await;

    // What the daemon saw.
    let seen = stack.seen.last();
    assert_eq!(seen.method, "PUT");
    assert_eq!(seen.path, "/api/files/a%20b.bin");
    assert_eq!(seen.query.as_deref(), Some("mode=overwrite&tag=x%2Fy"));
    assert_eq!(seen.headers["content-type"], "application/octet-stream");
    assert_eq!(seen.headers["x-custom"], "kept");
    assert_eq!(seen.body, binary);
    // The daemon is addressed as itself, not under the relay's name.
    assert_ne!(seen.headers["host"], stack.relay.addr.to_string().as_str());

    // What the client got back.
    assert_eq!(reply.status, 201);
    assert_eq!(reply.header("x-daemon"), Some("fake"));
    assert_eq!(
        reply.header("content-type"),
        Some("application/octet-stream")
    );
    assert!(!reply.is_from_relay());
    assert_eq!(reply.body, binary);
}

#[tokio::test]
async fn methods_statuses_and_empty_bodies_pass_through_unchanged() {
    let stack = Stack::new(relay_config()).await;

    for method in ["GET", "POST", "PATCH", "DELETE"] {
        let reply = stack.send(method, "/api/thing", &[], b"").await;
        assert_eq!(reply.status, 201, "{method}");
        assert_eq!(stack.seen.last().method, method);
        assert!(stack.seen.last().body.is_empty());
    }

    // The daemon's own errors arrive as they are, not as relay errors.
    let missing = stack.send("GET", "/missing", &[], b"").await;
    assert_eq!(missing.status, 404);
    assert!(!missing.is_from_relay());
    assert_eq!(missing.error().code, "not_found");

    // Redirects are handed back, not followed inside the user's machine.
    let redirect = stack.send("GET", "/redirect", &[], b"").await;
    assert_eq!(redirect.status, 302);
    assert_eq!(redirect.header("location"), Some("/elsewhere"));
    assert!(stack
        .seen
        .all()
        .iter()
        .all(|seen| seen.path != "/elsewhere"));
}

#[tokio::test]
async fn reaching_the_relay_does_not_grant_access_to_the_daemon() {
    let stack = Stack::new(relay_config()).await;
    let target = format!("/m/{}/api/thing", stack.machine);
    let before = stack.seen.all().len();

    // No token, a wrong token, and the relay's registration secret used as a
    // token: the daemon turns each of them away itself.
    for headers in [
        vec![],
        vec![("authorization", "Bearer nope".to_string())],
        vec![("authorization", format!("Bearer {SECRET}"))],
    ] {
        let reply = http(stack.relay.addr, "GET", &target, &headers, b"").await;
        assert_eq!(reply.status, 401);
        assert!(!reply.is_from_relay(), "the daemon made this decision");
        assert_eq!(reply.error().code, "unauthorized");
    }
    assert_eq!(stack.seen.all().len(), before);
}

#[tokio::test]
async fn an_unknown_machine_id_is_a_404_from_the_relay() {
    let stack = Stack::new(relay_config()).await;
    let headers = [("authorization", format!("Bearer {TOKEN}"))];
    let reply = http(
        stack.relay.addr,
        "GET",
        "/m/ffffffffffffffffffffffffffffffff/api/thing",
        &headers,
        b"",
    )
    .await;
    assert_eq!(reply.status, 404);
    assert!(reply.is_from_relay());
    assert_eq!(reply.error().code, "unknown_machine");
}

#[tokio::test]
async fn a_wrong_registration_secret_is_refused_and_not_retried() {
    let relay = start_relay(relay_config()).await;
    let (local, _seen, _daemon) = start_fake_daemon().await;
    let (service, _events, _tmp) = new_service();

    let request = ConnectRequest {
        secret: Some("not-the-secret".into()),
        ..connect_request(&relay)
    };
    let started = service
        .connect(request, &format!("http://{local}"))
        .await
        .unwrap();
    assert_eq!(started.state, RelayState::Connecting);
    let machine = started.machine_id.unwrap();

    wait_until("the refusal to be reported", || {
        service.status().last_error.is_some()
    })
    .await;
    let status = service.status();
    assert_eq!(status.state, RelayState::Disconnected);
    let error = status.last_error.unwrap();
    assert!(
        error.contains("rejected the registration secret"),
        "{error}"
    );
    assert!(!error.contains("not-the-secret"));

    // It stays that way (no retry loop hammering the relay), and nothing was
    // registered.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(service.status().state, RelayState::Disconnected);
    assert_eq!(relay.relay.connected_machines(), 0);
    let headers = [("authorization", format!("Bearer {TOKEN}"))];
    let reply = http(relay.addr, "GET", &format!("/m/{machine}/x"), &headers, b"").await;
    assert_eq!(reply.status, 404);
}

#[tokio::test]
async fn a_missing_registration_secret_is_refused() {
    let relay = start_relay(relay_config()).await;
    let (local, _seen, _daemon) = start_fake_daemon().await;
    let (service, _events, _tmp) = new_service();
    let request = ConnectRequest {
        relay_url: Some(relay.url()),
        ..ConnectRequest::default()
    };
    service
        .connect(request, &format!("http://{local}"))
        .await
        .unwrap();
    wait_until("the refusal to be reported", || {
        service.status().last_error.is_some()
    })
    .await;
    assert_eq!(service.status().state, RelayState::Disconnected);
    assert!(!service.status().has_secret);
}

#[tokio::test]
async fn a_daemon_that_disconnects_mid_request_gives_a_502() {
    let stack = Stack::new(relay_config()).await;

    let (reply, _) = tokio::join!(stack.send("GET", "/slow", &[], b""), async {
        wait_until("the slow request to reach the daemon", || {
            stack.seen.all().iter().any(|seen| seen.path == "/slow")
        })
        .await;
        stack.service.disconnect();
    });

    assert_eq!(reply.status, 502);
    assert!(reply.is_from_relay());
    assert_eq!(reply.error().code, "daemon_disconnected");
    assert_eq!(stack.service.status().state, RelayState::Disconnected);

    // With the daemon gone the machine id is unknown again.
    let after = stack.send("GET", "/api/thing", &[], b"").await;
    assert_eq!(after.status, 404);
    assert_eq!(after.error().code, "unknown_machine");
}

#[tokio::test]
async fn a_request_the_daemon_does_not_answer_in_time_gives_a_504() {
    let stack = Stack::new(Config {
        request_timeout: Duration::from_millis(250),
        ..relay_config()
    })
    .await;

    let reply = stack.send("GET", "/slow", &[], b"").await;
    assert_eq!(reply.status, 504);
    assert!(reply.is_from_relay());
    assert_eq!(reply.error().code, "timeout");

    // The link survives a timeout.
    assert_eq!(stack.service.status().state, RelayState::Connected);
    assert_eq!(stack.send("GET", "/api/thing", &[], b"").await.status, 201);
}

#[tokio::test]
async fn oversize_bodies_are_refused_in_both_directions() {
    let stack = Stack::new(Config {
        max_body_bytes: 2048,
        ..relay_config()
    })
    .await;

    // Request too large: 413, and the daemon never sees it.
    let reply = stack.send("POST", "/api/upload", &[], &[7u8; 2049]).await;
    assert_eq!(reply.status, 413);
    assert!(reply.is_from_relay());
    assert_eq!(reply.error().code, "too_large");
    assert!(stack
        .seen
        .all()
        .iter()
        .all(|seen| seen.path != "/api/upload"));

    // At the limit: fine.
    let reply = stack.send("POST", "/api/upload", &[], &[7u8; 2048]).await;
    assert_eq!(reply.status, 201);
    assert_eq!(reply.body.len(), 2048);

    // Response too large (the fake answers /big with 4096 bytes): 502.
    let reply = stack.send("GET", "/big", &[], b"").await;
    assert_eq!(reply.status, 502);
    assert!(reply.is_from_relay());
    assert_eq!(reply.error().code, "bad_gateway");
    assert!(reply.error().message.contains("larger than the relay"));
}

#[tokio::test]
async fn the_link_reconnects_after_the_relay_restarts() {
    let stack = Stack::new(relay_config()).await;
    assert_eq!(stack.send("GET", "/before", &[], b"").await.status, 201);
    let connected_at = stack.service.status().connected_at_ms;
    assert!(connected_at.is_some());

    // The relay goes away...
    let Stack {
        relay,
        seen,
        service,
        machine,
        ..
    } = stack;
    let addr = relay.stop().await;
    let status = wait_for_state(&service, RelayState::Connecting).await;
    assert!(status.last_error.is_some());
    assert_eq!(status.connected_at_ms, None);
    // ...and stays away for a few attempts.
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(service.status().state, RelayState::Connecting);

    // ...and comes back on the same address with no memory of the daemon.
    let relay = start_relay_on(&addr.to_string(), relay_config()).await;
    let status = wait_for_state(&service, RelayState::Connected).await;
    assert_eq!(status.last_error, None);
    assert_eq!(status.machine_id.as_deref(), Some(machine.as_str()));

    let headers = [("authorization", format!("Bearer {TOKEN}"))];
    let reply = http(
        relay.addr,
        "GET",
        &format!("/m/{machine}/after"),
        &headers,
        b"",
    )
    .await;
    assert_eq!(reply.status, 201);
    assert_eq!(seen.last().path, "/after");
}

#[tokio::test]
async fn status_changes_are_published_and_never_carry_the_secret() {
    let relay = start_relay(relay_config()).await;
    let (local, _seen, _daemon) = start_fake_daemon().await;
    let (service, events, tmp) = new_service();
    let mut rx = events.subscribe();

    service
        .connect(connect_request(&relay), &format!("http://{local}"))
        .await
        .unwrap();
    wait_for_state(&service, RelayState::Connected).await;
    service.disconnect();

    let mut states = Vec::new();
    while let Ok(event) = rx.try_recv() {
        let Event {
            topic,
            kind,
            payload,
            ..
        } = event;
        assert_eq!((topic.as_str(), kind.as_str()), ("relay", "status"));
        assert!(!payload.to_string().contains(SECRET));
        let status: RelayStatus = serde_json::from_value(payload).unwrap();
        states.push(status.state);
    }
    assert_eq!(
        states,
        [
            RelayState::Connecting,
            RelayState::Connected,
            RelayState::Disconnected
        ]
    );

    // The secret is not in the status or on disk; the rest is remembered.
    let status = service.status();
    assert!(status.has_secret);
    assert!(!serde_json::to_string(&status).unwrap().contains(SECRET));
    let saved = std::fs::read_to_string(tmp.path().join("relay/settings.json")).unwrap();
    assert!(!saved.contains(SECRET));
    assert!(saved.contains(&relay.url()));
    assert!(saved.contains(status.machine_id.as_deref().unwrap()));
}

#[tokio::test]
async fn settings_are_remembered_but_a_secret_is_never_sent_to_another_relay() {
    let relay = start_relay(relay_config()).await;
    let (local, _seen, _daemon) = start_fake_daemon().await;
    let (service, _events, tmp) = new_service();
    let local = format!("http://{local}");

    service
        .connect(connect_request(&relay), &local)
        .await
        .unwrap();
    let first = wait_for_state(&service, RelayState::Connected).await;
    assert_eq!(
        first.public_url,
        Some(format!(
            "{}/m/{}",
            relay.url(),
            first.machine_id.clone().unwrap()
        ))
    );
    assert!(!first.insecure, "loopback HTTP is not flagged");
    service.disconnect();

    // Reconnecting with an empty request reuses the URL, machine id and the
    // secret held in memory.
    service
        .connect(ConnectRequest::default(), &local)
        .await
        .unwrap();
    let again = wait_for_state(&service, RelayState::Connected).await;
    assert_eq!(again.machine_id, first.machine_id);
    assert_eq!(again.relay_url, first.relay_url);

    // A different relay URL without a secret: the old secret is not offered.
    let other = start_relay(relay_config()).await;
    let request = ConnectRequest {
        relay_url: Some(other.url()),
        ..ConnectRequest::default()
    };
    let status = service.connect(request, &local).await.unwrap();
    assert!(!status.has_secret);
    wait_until("the refusal to be reported", || {
        service.status().last_error.is_some()
    })
    .await;
    assert_eq!(other.relay.connected_machines(), 0);

    // A fresh service (a daemon restart) remembers the settings, not the secret.
    drop(service);
    let restarted = Service::new(Context {
        events: EventBus::new(),
        data_dir: tmp.path().to_path_buf(),
    });
    let status = restarted.status();
    assert_eq!(status.state, RelayState::Disconnected);
    assert_eq!(status.relay_url, Some(other.url()));
    assert_eq!(status.machine_id, first.machine_id);
    assert!(!status.has_secret);
}

#[tokio::test]
async fn the_secret_can_come_from_an_environment_variable() {
    // Cargo sets CARGO_PKG_NAME for test processes; using a variable that
    // already exists avoids mutating the environment of a threaded process.
    const VARIABLE: &str = "CARGO_PKG_NAME";
    let Ok(value) = std::env::var(VARIABLE) else {
        eprintln!("skipped: {VARIABLE} is not set (not running under cargo)");
        return;
    };
    let relay = start_relay(Config {
        secret: Some(value),
        ..Config::default()
    })
    .await;
    let (local, _seen, _daemon) = start_fake_daemon().await;
    let (service, _events, tmp) = new_service();

    let request = ConnectRequest {
        relay_url: Some(relay.url()),
        secret_env: Some(VARIABLE.into()),
        ..ConnectRequest::default()
    };
    service
        .connect(request, &format!("http://{local}"))
        .await
        .unwrap();
    let status = wait_for_state(&service, RelayState::Connected).await;
    assert_eq!(status.secret_env.as_deref(), Some(VARIABLE));
    assert!(status.has_secret);

    // The name is saved, so a restarted daemon can reconnect unattended.
    drop(service);
    let restarted = Service::new(Context {
        events: EventBus::new(),
        data_dir: tmp.path().to_path_buf(),
    });
    assert!(restarted.status().has_secret);
    restarted
        .connect(ConnectRequest::default(), &format!("http://{local}"))
        .await
        .unwrap();
    wait_for_state(&restarted, RelayState::Connected).await;
}

// ---------------------------------------------------------------------------
// The real daemon
// ---------------------------------------------------------------------------

struct RealDaemon {
    core: Arc<Core>,
    addr: SocketAddr,
    _task: JoinHandle<std::io::Result<()>>,
    _tmp: tempfile::TempDir,
}

async fn start_real_daemon(token: Option<&str>) -> RealDaemon {
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(tmp.path()).unwrap());
    core.relay.set_backoff(Backoff {
        initial: Duration::from_millis(30),
        max: Duration::from_millis(120),
    });
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(workspace_daemon::serve(
        core.clone(),
        listener,
        token.map(str::to_string),
    ));
    RealDaemon {
        core,
        addr,
        _task: task,
        _tmp: tmp,
    }
}

#[tokio::test]
async fn the_real_daemon_is_reachable_through_the_relay_with_its_token() {
    let relay = start_relay(relay_config()).await;
    let daemon = start_real_daemon(Some(TOKEN)).await;
    let auth = [("authorization", format!("Bearer {TOKEN}"))];
    let json = |extra: &[(&'static str, String)]| {
        let mut headers = auth.to_vec();
        headers.push(("content-type", "application/json".to_string()));
        headers.extend(extra.iter().cloned());
        headers
    };

    // Connect over the daemon's own API. No local_url: the handler takes it
    // from the Host header, which is how the daemon learns its own port.
    let body = serde_json::to_vec(&connect_request(&relay)).unwrap();
    let reply = http(daemon.addr, "POST", "/api/relay/connect", &json(&[]), &body).await;
    assert_eq!(
        reply.status,
        200,
        "{}",
        String::from_utf8_lossy(&reply.body)
    );
    let started: RelayStatus = serde_json::from_slice(&reply.body).unwrap();
    assert_eq!(started.local_url, Some(format!("http://{}", daemon.addr)));
    assert!(!String::from_utf8_lossy(&reply.body).contains(SECRET));
    let status = wait_for_state(&daemon.core.relay, RelayState::Connected).await;
    let machine = status.machine_id.unwrap();

    // A cloud agent with the token reads the daemon's API through the relay.
    let through = format!("/m/{machine}/api/relay/status");
    let reply = http(relay.addr, "GET", &through, &auth, b"").await;
    assert_eq!(reply.status, 200);
    let seen: RelayStatus = serde_json::from_slice(&reply.body).unwrap();
    assert_eq!(seen.state, RelayState::Connected);
    assert_eq!(
        seen.public_url,
        Some(format!("{}/m/{machine}", relay.url()))
    );

    // Without the token, or with a wrong one, the daemon says no.
    let reply = http(relay.addr, "GET", &through, &[], b"").await;
    assert_eq!(reply.status, 401);
    assert!(!reply.is_from_relay());
    let wrong = [("authorization", "Bearer wrong".to_string())];
    assert_eq!(
        http(relay.addr, "GET", &through, &wrong, b"").await.status,
        401
    );

    // The unauthenticated health check works too.
    let reply = http(relay.addr, "GET", &format!("/m/{machine}/health"), &[], b"").await;
    assert_eq!(reply.status, 200);
    assert!(String::from_utf8_lossy(&reply.body).contains("workspaced"));

    // Disconnect directly; the relay forgets the machine.
    let reply = http(daemon.addr, "POST", "/api/relay/disconnect", &auth, b"").await;
    assert_eq!(reply.status, 200);
    let status: RelayStatus = serde_json::from_slice(&reply.body).unwrap();
    assert_eq!(status.state, RelayState::Disconnected);
    wait_until("the relay to forget the machine", || {
        relay.relay.connected_machines() == 0
    })
    .await;
    let reply = http(relay.addr, "GET", &through, &auth, b"").await;
    assert_eq!(reply.status, 404);
    assert_eq!(reply.error().code, "unknown_machine");
}

/// Connects a real daemon to `relay` over its own API; returns the machine id.
async fn connect_real_daemon(daemon: &RealDaemon, relay: &RunningRelay) -> String {
    let headers = [
        ("authorization", format!("Bearer {TOKEN}")),
        ("content-type", "application/json".to_string()),
    ];
    let body = serde_json::to_vec(&connect_request(relay)).unwrap();
    let reply = http(daemon.addr, "POST", "/api/relay/connect", &headers, &body).await;
    assert_eq!(reply.status, 200);
    let status = wait_for_state(&daemon.core.relay, RelayState::Connected).await;
    status.machine_id.unwrap()
}

#[tokio::test]
#[ignore = "slow"]
async fn a_body_the_daemon_refuses_early_is_its_413_and_never_a_502() {
    let relay = start_relay(relay_config()).await;
    let daemon = start_real_daemon(Some(TOKEN)).await;
    let machine = connect_real_daemon(&daemon, &relay).await;
    let through = format!("/m/{machine}/api/relay/connect");
    let json = [
        ("authorization", format!("Bearer {TOKEN}")),
        ("content-type", "application/json".to_string()),
    ];

    // Under the relay's 8 MiB limit, over what the daemon takes as JSON. The
    // daemon answers and hangs up while most of the body is still on its way;
    // the caller must get that answer, exactly as it would directly.
    for round in 0..12 {
        let mib = 3 + round % 5;
        let padding = "a".repeat(mib * 1024 * 1024);
        let body = format!(r#"{{"relay_url": "{padding}"}}"#);

        let direct = http(
            daemon.addr,
            "POST",
            "/api/relay/connect",
            &json,
            body.as_bytes(),
        )
        .await;
        assert_eq!(direct.status, 413);
        let reply = http(relay.addr, "POST", &through, &json, body.as_bytes()).await;
        let text = String::from_utf8_lossy(&reply.body).to_string();
        assert_eq!(reply.status, 413, "round {round}, {mib} MiB: {text}");
        assert!(!reply.is_from_relay(), "round {round}: {text}");
        assert!(!text.contains("could not reach its own HTTP port"));
    }

    // The same with no token: the daemon's 401, not the relay's guess.
    let body = vec![b'a'; 4 * 1024 * 1024];
    for _ in 0..4 {
        let reply = http(relay.addr, "POST", &through, &[], &body).await;
        assert_eq!(
            reply.status,
            401,
            "{}",
            String::from_utf8_lossy(&reply.body)
        );
        assert!(!reply.is_from_relay());
    }

    // The link survived all of it.
    let status = format!("/m/{machine}/api/relay/status");
    let reply = http(relay.addr, "GET", &status, &json[..1], b"").await;
    assert_eq!(reply.status, 200);
}

/// A local server that answers as soon as it has read the request head and
/// hangs up at once, leaving the body unread: the worst case of a daemon
/// refusing a request early. It reads at least `read_first` bytes before it
/// answers.
async fn start_hasty_daemon(read_first: usize) -> (SocketAddr, JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        loop {
            let (mut stream, _) = listener.accept().await.unwrap();
            tokio::spawn(async move {
                let mut seen = Vec::new();
                let mut buffer = [0u8; 16 * 1024];
                // The relay's own probe is a GET with no body to wait for.
                while !seen.windows(4).any(|window| window == b"\r\n\r\n")
                    || (seen.len() < read_first && !seen.starts_with(b"GET"))
                {
                    match stream.read(&mut buffer).await {
                        Ok(0) | Err(_) => return,
                        Ok(n) => seen.extend_from_slice(&buffer[..n]),
                    }
                }
                // The probe must see a 401 before the service will connect.
                let answer: &[u8] = if seen.starts_with(b"GET") {
                    b"HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n"
                } else {
                    b"HTTP/1.1 413 Payload Too Large\r\ncontent-type: text/plain\r\n\
                      content-length: 9\r\nconnection: close\r\n\r\ntoo large"
                };
                let _ = stream.write_all(answer).await;
            });
        }
    });
    (addr, task)
}

#[tokio::test]
async fn an_answer_sent_before_the_body_was_read_still_reaches_the_caller() {
    for read_first in [0, 64 * 1024, 2 * 1024 * 1024] {
        let relay = start_relay(relay_config()).await;
        let (local, _daemon) = start_hasty_daemon(read_first).await;
        let (service, _events, _tmp) = new_service();
        service
            .connect(connect_request(&relay), &format!("http://{local}"))
            .await
            .unwrap();
        let machine = wait_for_state(&service, RelayState::Connected)
            .await
            .machine_id
            .unwrap();
        let body = vec![b'a'; 5 * 1024 * 1024];
        for round in 0..6 {
            let target = format!("/m/{machine}/api/anything");
            let reply = http(relay.addr, "POST", &target, &[], &body).await;
            let text = String::from_utf8_lossy(&reply.body).to_string();
            assert_eq!(
                reply.status, 413,
                "read {read_first}, round {round}: {text}"
            );
            assert_eq!(text, "too large");
            assert!(!reply.is_from_relay());
        }
    }
}

#[tokio::test]
async fn a_daemon_with_no_token_refuses_to_be_connected_to_a_relay() {
    let relay = start_relay(relay_config()).await;
    let daemon = start_real_daemon(None).await;
    let body = serde_json::to_vec(&connect_request(&relay)).unwrap();
    let headers = [("content-type", "application/json".to_string())];
    let reply = http(daemon.addr, "POST", "/api/relay/connect", &headers, &body).await;
    assert_eq!(reply.status, 400);
    let error = reply.error();
    assert_eq!(error.code, "invalid");
    assert!(
        error.message.contains("without a token"),
        "{}",
        error.message
    );
    assert_eq!(daemon.core.relay.status().state, RelayState::Disconnected);
    assert_eq!(relay.relay.connected_machines(), 0);
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

fn core() -> (Arc<Core>, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    (Arc::new(Core::new(tmp.path()).unwrap()), tmp)
}

fn authed(method: &str, uri: &str, body: &str) -> axum::http::Request<Body> {
    axum::http::Request::builder()
        .method(method)
        .uri(uri)
        .header("authorization", format!("Bearer {TOKEN}"))
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

async fn body_of<T: serde::de::DeserializeOwned>(response: Response) -> T {
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    serde_json::from_slice(&bytes).unwrap()
}

#[tokio::test]
async fn status_starts_disconnected_and_needs_the_token() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some(TOKEN.into()));

    let anonymous = axum::http::Request::get("/api/relay/status")
        .body(Body::empty())
        .unwrap();
    let response = app.clone().oneshot(anonymous).await.unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    let response = app
        .oneshot(authed("GET", "/api/relay/status", ""))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let status: RelayStatus = body_of(response).await;
    assert_eq!(status.state, RelayState::Disconnected);
    assert_eq!(status.relay_url, None);
    assert_eq!(status.public_url, None);
}

#[tokio::test]
async fn connect_validates_its_input() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core.clone(), Some(TOKEN.into()));
    let cases = [
        // (body, extra header, expected fragment of the message)
        ("{ not json", None, "invalid JSON"),
        // No body: connect again with what is saved, and nothing is.
        ("", Some(("host", "127.0.0.1:9")), "relay_url is required"),
        ("{}", Some(("host", "127.0.0.1:9")), "relay_url is required"),
        (
            r#"{"relay_url":"ftp://relay.example"}"#,
            Some(("host", "127.0.0.1:9")),
            "relay URL must start with",
        ),
        (
            r#"{"relay_url":"http://127.0.0.1:9"}"#,
            None,
            "local_url is required",
        ),
        (
            r#"{"relay_url":"http://127.0.0.1:9","local_url":"file:///etc"}"#,
            None,
            "local daemon URL must start with",
        ),
        (
            r#"{"relay_url":"http://127.0.0.1:9","machine_id":"short"}"#,
            Some(("host", "127.0.0.1:9")),
            "machine_id must be",
        ),
    ];
    for (body, header, expected) in cases {
        let mut request = authed("POST", "/api/relay/connect", body);
        if let Some((name, value)) = header {
            request.headers_mut().insert(name, value.parse().unwrap());
        }
        let response = app.clone().oneshot(request).await.unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "{body}");
        let error: ApiError = body_of(response).await;
        assert_eq!(error.code, "invalid");
        assert!(
            error.message.contains(expected),
            "{body}: {}",
            error.message
        );
    }
    assert_eq!(core.relay.status().state, RelayState::Disconnected);
}

/// The client's address for the daemon can mean nothing, or something else, on
/// the daemon's machine. The client has to be able to tell, and to correct it.
#[tokio::test]
async fn an_address_that_does_not_lead_to_the_daemon_has_its_own_code() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core.clone(), Some(TOKEN.into()));
    let connect = |body: String| {
        let mut request = authed("POST", "/api/relay/connect", &body);
        let host = "only-the-client-knows.invalid:7433";
        request.headers_mut().insert("host", host.parse().unwrap());
        app.clone().oneshot(request)
    };

    let response = connect(r#"{"relay_url":"http://127.0.0.1:9"}"#.into()).await;
    let response = response.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let error: ApiError = body_of(response).await;
    assert_eq!(error.code, "own_address", "{}", error.message);

    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let own = format!("http://{}", listener.local_addr().unwrap());
    let server = workspace_daemon::serve(core.clone(), listener, Some(TOKEN.into()));
    let server = tokio::spawn(server);
    let body = format!(r#"{{"relay_url":"http://127.0.0.1:9","local_url":"{own}"}}"#);
    let response = connect(body).await.unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(core.relay.status().local_url, Some(own));
    core.relay.disconnect();
    server.abort();
}

#[tokio::test]
async fn disconnect_is_safe_when_nothing_is_connected() {
    let (core, _tmp) = core();
    let app = workspace_daemon::app(core, Some(TOKEN.into()));
    let response = app
        .oneshot(authed("POST", "/api/relay/disconnect", ""))
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let status: RelayStatus = body_of(response).await;
    assert_eq!(status.state, RelayState::Disconnected);
}
