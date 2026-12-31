//! Tests of the relay server on its own, with a scripted WebSocket client
//! standing in for the daemon. The end-to-end test with the real daemon-side
//! client is `crates/daemon/tests/relay.rs`.

use std::{net::SocketAddr, time::Duration};

use axum::{
    body::Body,
    http::{Request, StatusCode},
    response::Response,
};
use futures_util::{SinkExt, StreamExt};
use http_body_util::BodyExt;
use tokio::net::TcpStream;
use tokio_tungstenite::{
    tungstenite::{client::IntoClientRequest, Error as WsError, Message},
    MaybeTlsStream, WebSocketStream,
};
use tower::ServiceExt;
use workspace_protocol::{
    relay::{DaemonToRelay, ForwardedRequest, ForwardedResponse, RelayToDaemon},
    ApiError, Health,
};
use workspace_relay::{check_listen_address, Config, Relay};

const MACHINE: &str = "machine-0123456789abcdef";
const SECRET: &str = "registration-secret";

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

struct Server {
    relay: Relay,
    addr: SocketAddr,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.relay.shutdown();
        self.task.abort();
    }
}

async fn start(config: Config) -> Server {
    let relay = Relay::new(config);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let router = relay.router();
    let task = tokio::spawn(async move {
        axum::serve(listener, router).await.unwrap();
    });
    Server { relay, addr, task }
}

fn with_secret() -> Config {
    Config {
        secret: Some(SECRET.into()),
        ..Config::default()
    }
}

/// Opens the registration WebSocket the way a daemon would.
async fn register(
    addr: SocketAddr,
    machine: &str,
    secret: Option<&str>,
) -> Result<Socket, WsError> {
    let mut request = format!("ws://{addr}/register?machine_id={machine}")
        .into_client_request()
        .unwrap();
    if let Some(secret) = secret {
        request
            .headers_mut()
            .insert("authorization", format!("Bearer {secret}").parse().unwrap());
    }
    tokio_tungstenite::connect_async(request)
        .await
        .map(|(socket, _)| socket)
}

/// Registers and consumes the hello frame.
async fn registered(server: &Server, machine: &str) -> Socket {
    let mut socket = register(server.addr, machine, Some(SECRET)).await.unwrap();
    match next_frame(&mut socket).await {
        RelayToDaemon::Hello { machine_id, .. } => assert_eq!(machine_id, machine),
        other => panic!("expected hello, got {other:?}"),
    }
    socket
}

async fn next_frame(socket: &mut Socket) -> RelayToDaemon {
    loop {
        let message = tokio::time::timeout(Duration::from_secs(5), socket.next())
            .await
            .expect("a frame within 5s")
            .expect("the socket to stay open")
            .unwrap();
        if let Message::Text(text) = message {
            return serde_json::from_str(text.as_str()).unwrap();
        }
    }
}

async fn next_request(socket: &mut Socket) -> ForwardedRequest {
    match next_frame(socket).await {
        RelayToDaemon::Request(request) => request,
        other => panic!("expected a request, got {other:?}"),
    }
}

async fn reply(socket: &mut Socket, frame: DaemonToRelay) {
    let text = serde_json::to_string(&frame).unwrap();
    socket.send(Message::text(text)).await.unwrap();
}

/// True once the relay has closed `socket`.
async fn closed(socket: &mut Socket) -> bool {
    loop {
        match tokio::time::timeout(Duration::from_secs(5), socket.next()).await {
            Ok(None) | Ok(Some(Err(_))) | Ok(Some(Ok(Message::Close(_)))) => return true,
            Ok(Some(Ok(_))) => continue,
            Err(_) => return false,
        }
    }
}

/// Sends a request to the relay's HTTP side (same state as the listener).
async fn call(server: &Server, request: Request<Body>) -> Response {
    server.relay.router().oneshot(request).await.unwrap()
}

async fn error_of(response: Response) -> (StatusCode, ApiError) {
    let status = response.status();
    assert_eq!(
        response.headers().get("x-workspace-relay-error").unwrap(),
        "1",
        "relay-made errors are marked"
    );
    let body = response.into_body().collect().await.unwrap().to_bytes();
    (status, serde_json::from_slice(&body).unwrap())
}

fn http_status(error: WsError) -> u16 {
    match error {
        WsError::Http(response) => response.status().as_u16(),
        other => panic!("expected an HTTP rejection, got {other:?}"),
    }
}

#[tokio::test]
async fn health_responds() {
    let response = workspace_relay::app()
        .oneshot(Request::get("/health").body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let health: Health = serde_json::from_slice(&body).unwrap();
    assert_eq!(health.name, "workspace-relay");
}

#[test]
fn a_secret_is_required_off_loopback() {
    let loopback: SocketAddr = "127.0.0.1:7434".parse().unwrap();
    let loopback6: SocketAddr = "[::1]:7434".parse().unwrap();
    let public: SocketAddr = "0.0.0.0:7434".parse().unwrap();
    assert!(check_listen_address(&loopback, None).is_ok());
    assert!(check_listen_address(&loopback6, None).is_ok());
    assert!(check_listen_address(&public, Some("s3cret")).is_ok());
    let error = check_listen_address(&public, None).unwrap_err();
    assert!(error.contains("WORKSPACE_RELAY_SECRET"));
    assert!(check_listen_address(&public, Some("")).is_err());
}

#[tokio::test]
async fn registration_needs_the_secret() {
    let server = start(with_secret()).await;

    let missing = register(server.addr, MACHINE, None).await.unwrap_err();
    assert_eq!(http_status(missing), 401);
    let wrong = register(server.addr, MACHINE, Some("registration-secreT"))
        .await
        .unwrap_err();
    assert_eq!(http_status(wrong), 401);
    let prefix = register(server.addr, MACHINE, Some("registration"))
        .await
        .unwrap_err();
    assert_eq!(http_status(prefix), 401);
    assert_eq!(server.relay.connected_machines(), 0);

    let _socket = registered(&server, MACHINE).await;
    assert_eq!(server.relay.connected_machines(), 1);
}

#[tokio::test]
async fn the_secret_is_checked_before_anything_else() {
    let server = start(with_secret()).await;
    // Not a WebSocket request and an invalid machine id, but no secret: the
    // only thing the caller learns is that the secret is wrong.
    let request = Request::get("/register?machine_id=x")
        .body(Body::empty())
        .unwrap();
    let (status, error) = error_of(call(&server, request).await).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert_eq!(error.code, "unauthorized");
    assert!(!error.message.contains(SECRET));
}

#[tokio::test]
async fn registration_rejects_bad_machine_ids_and_plain_http() {
    let server = start(with_secret()).await;

    for bad in ["short", "has%2Fslash-0123456789", ""] {
        let error = register(server.addr, bad, Some(SECRET)).await.unwrap_err();
        assert_eq!(http_status(error), 400, "{bad:?}");
    }

    let plain = Request::get(format!("/register?machine_id={MACHINE}"))
        .header("authorization", format!("Bearer {SECRET}"))
        .body(Body::empty())
        .unwrap();
    let (status, error) = error_of(call(&server, plain).await).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert!(error.message.contains("WebSocket"));
}

#[tokio::test]
async fn without_a_configured_secret_registration_is_open() {
    let server = start(Config::default()).await;
    let mut socket = register(server.addr, MACHINE, None).await.unwrap();
    assert!(matches!(
        next_frame(&mut socket).await,
        RelayToDaemon::Hello { .. }
    ));
}

#[tokio::test]
async fn a_request_is_framed_and_the_answer_returned() {
    let server = start(with_secret()).await;
    let mut daemon = registered(&server, MACHINE).await;

    let request = Request::post(format!("/m/{MACHINE}/api/things/a%20b?x=1&y=two"))
        .header("authorization", "Bearer daemon-token")
        .header("content-type", "application/octet-stream")
        .header("x-custom", "kept")
        .header("host", "relay.example")
        .header("connection", "keep-alive")
        .body(Body::from(vec![0u8, 159, 255, 10]))
        .unwrap();
    let pending = {
        let router = server.relay.router();
        tokio::spawn(async move { router.oneshot(request).await.unwrap() })
    };

    let forwarded = next_request(&mut daemon).await;
    assert_eq!(forwarded.method, "POST");
    assert_eq!(forwarded.path, "/api/things/a%20b?x=1&y=two");
    assert_eq!(forwarded.body, [0u8, 159, 255, 10]);
    let header = |name: &str| {
        forwarded
            .headers
            .iter()
            .find(|(n, _)| n == name)
            .map(|(_, v)| v.as_str())
    };
    assert_eq!(header("authorization"), Some("Bearer daemon-token"));
    assert_eq!(header("content-type"), Some("application/octet-stream"));
    assert_eq!(header("x-custom"), Some("kept"));
    assert_eq!(header("host"), None, "hop headers are not forwarded");
    assert_eq!(header("connection"), None);

    reply(
        &mut daemon,
        DaemonToRelay::Response(ForwardedResponse {
            id: forwarded.id,
            status: 201,
            headers: vec![
                ("content-type".into(), "application/x-thing".into()),
                ("x-daemon".into(), "yes".into()),
                ("transfer-encoding".into(), "chunked".into()),
            ],
            body: vec![255, 0, 254],
        }),
    )
    .await;

    let response = pending.await.unwrap();
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(response.headers()["content-type"], "application/x-thing");
    assert_eq!(response.headers()["x-daemon"], "yes");
    assert!(response.headers().get("transfer-encoding").is_none());
    assert!(response.headers().get("x-workspace-relay-error").is_none());
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], [255, 0, 254]);
}

#[tokio::test]
async fn the_bare_machine_url_maps_to_the_root_path() {
    let server = start(with_secret()).await;
    let mut daemon = registered(&server, MACHINE).await;
    for (uri, expected) in [
        (format!("/m/{MACHINE}"), "/"),
        (format!("/m/{MACHINE}/"), "/"),
        (format!("/m/{MACHINE}?a=b"), "/?a=b"),
        (format!("/m/{MACHINE}/health"), "/health"),
    ] {
        let router = server.relay.router();
        let request = Request::get(uri).body(Body::empty()).unwrap();
        let pending = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
        let forwarded = next_request(&mut daemon).await;
        assert_eq!(forwarded.path, expected);
        assert_eq!(forwarded.method, "GET");
        assert!(forwarded.body.is_empty());
        reply(
            &mut daemon,
            DaemonToRelay::Response(ForwardedResponse {
                id: forwarded.id,
                status: 204,
                headers: vec![],
                body: vec![],
            }),
        )
        .await;
        assert_eq!(pending.await.unwrap().status(), StatusCode::NO_CONTENT);
    }
}

#[tokio::test]
async fn an_unknown_machine_id_is_a_404() {
    let server = start(with_secret()).await;
    let _daemon = registered(&server, MACHINE).await;
    let request = Request::get("/m/another-0123456789abcdef/api/x")
        .body(Body::empty())
        .unwrap();
    let (status, error) = error_of(call(&server, request).await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error.code, "unknown_machine");
}

#[tokio::test]
async fn a_daemon_side_failure_is_a_502() {
    let server = start(with_secret()).await;
    let mut daemon = registered(&server, MACHINE).await;
    let router = server.relay.router();
    let request = Request::get(format!("/m/{MACHINE}/api/x"))
        .body(Body::empty())
        .unwrap();
    let pending = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
    let forwarded = next_request(&mut daemon).await;
    reply(
        &mut daemon,
        DaemonToRelay::Error {
            id: forwarded.id,
            message: "the daemon could not reach its own HTTP port".into(),
        },
    )
    .await;
    let (status, error) = error_of(pending.await.unwrap()).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(error.code, "bad_gateway");
    assert!(error.message.contains("its own HTTP port"));
}

#[tokio::test]
async fn a_daemon_that_disconnects_mid_request_is_a_502() {
    let server = start(with_secret()).await;
    let mut daemon = registered(&server, MACHINE).await;
    let router = server.relay.router();
    let request = Request::get(format!("/m/{MACHINE}/api/x"))
        .body(Body::empty())
        .unwrap();
    let pending = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
    let _forwarded = next_request(&mut daemon).await;
    drop(daemon);

    let (status, error) = error_of(pending.await.unwrap()).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(error.code, "daemon_disconnected");

    // And the machine is gone for later requests.
    let request = Request::get(format!("/m/{MACHINE}/api/x"))
        .body(Body::empty())
        .unwrap();
    let (status, error) = error_of(call(&server, request).await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error.code, "unknown_machine");
}

#[tokio::test]
async fn a_slow_daemon_is_a_504_and_is_told_to_cancel() {
    let server = start(Config {
        request_timeout: Duration::from_millis(150),
        ..with_secret()
    })
    .await;
    let mut daemon = registered(&server, MACHINE).await;
    let router = server.relay.router();
    let request = Request::get(format!("/m/{MACHINE}/api/slow"))
        .body(Body::empty())
        .unwrap();
    let pending = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
    let forwarded = next_request(&mut daemon).await;

    let (status, error) = error_of(pending.await.unwrap()).await;
    assert_eq!(status, StatusCode::GATEWAY_TIMEOUT);
    assert_eq!(error.code, "timeout");
    assert_eq!(
        next_frame(&mut daemon).await,
        RelayToDaemon::Cancel {
            id: forwarded.id.clone()
        }
    );

    // A late answer is dropped quietly and the connection stays usable.
    reply(
        &mut daemon,
        DaemonToRelay::Response(ForwardedResponse {
            id: forwarded.id,
            status: 200,
            headers: vec![],
            body: vec![],
        }),
    )
    .await;
    let router = server.relay.router();
    let request = Request::get(format!("/m/{MACHINE}/api/again"))
        .body(Body::empty())
        .unwrap();
    let pending = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
    let forwarded = next_request(&mut daemon).await;
    assert_eq!(forwarded.path, "/api/again");
    reply(
        &mut daemon,
        DaemonToRelay::Response(ForwardedResponse {
            id: forwarded.id,
            status: 200,
            headers: vec![],
            body: vec![],
        }),
    )
    .await;
    assert_eq!(pending.await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn an_oversize_request_body_is_a_413_and_never_reaches_the_daemon() {
    let server = start(Config {
        max_body_bytes: 1024,
        ..with_secret()
    })
    .await;
    let mut daemon = registered(&server, MACHINE).await;

    // Declared up front.
    let declared = Request::post(format!("/m/{MACHINE}/api/upload"))
        .header("content-length", "1025")
        .body(Body::from(vec![7u8; 1025]))
        .unwrap();
    let (status, error) = error_of(call(&server, declared).await).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(error.code, "too_large");

    // Not declared (a streamed body): caught while reading.
    let chunks =
        futures_util::stream::iter((0..3).map(|_| Ok::<_, std::io::Error>(vec![7u8; 512])));
    let streamed = Request::post(format!("/m/{MACHINE}/api/upload"))
        .body(Body::from_stream(chunks))
        .unwrap();
    let (status, _) = error_of(call(&server, streamed).await).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);

    // A body exactly at the limit goes through.
    let router = server.relay.router();
    let exact = Request::post(format!("/m/{MACHINE}/api/upload"))
        .body(Body::from(vec![7u8; 1024]))
        .unwrap();
    let pending = tokio::spawn(async move { router.oneshot(exact).await.unwrap() });
    let forwarded = next_request(&mut daemon).await;
    assert_eq!(
        forwarded.body.len(),
        1024,
        "only the in-limit request arrived"
    );
    reply(
        &mut daemon,
        DaemonToRelay::Response(ForwardedResponse {
            id: forwarded.id,
            status: 200,
            headers: vec![],
            body: vec![],
        }),
    )
    .await;
    assert_eq!(pending.await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn a_new_registration_replaces_the_old_one() {
    let server = start(with_secret()).await;
    let mut first = registered(&server, MACHINE).await;

    // A request is waiting on the first connection when the second arrives.
    let router = server.relay.router();
    let request = Request::get(format!("/m/{MACHINE}/api/x"))
        .body(Body::empty())
        .unwrap();
    let waiting = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
    let _ = next_request(&mut first).await;

    let mut second = registered(&server, MACHINE).await;
    assert!(closed(&mut first).await, "the old connection is closed");
    let (status, error) = error_of(waiting.await.unwrap()).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(error.code, "daemon_disconnected");
    assert_eq!(server.relay.connected_machines(), 1);

    let router = server.relay.router();
    let request = Request::get(format!("/m/{MACHINE}/api/y"))
        .body(Body::empty())
        .unwrap();
    let pending = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
    let forwarded = next_request(&mut second).await;
    assert_eq!(forwarded.path, "/api/y");
    reply(
        &mut second,
        DaemonToRelay::Response(ForwardedResponse {
            id: forwarded.id,
            status: 200,
            headers: vec![],
            body: vec![],
        }),
    )
    .await;
    assert_eq!(pending.await.unwrap().status(), StatusCode::OK);
}

#[tokio::test]
async fn websocket_requests_are_refused_not_tunnelled() {
    let server = start(with_secret()).await;
    let _daemon = registered(&server, MACHINE).await;
    let request = Request::get(format!("/m/{MACHINE}/api/events"))
        .header("connection", "upgrade")
        .header("upgrade", "websocket")
        .body(Body::empty())
        .unwrap();
    let (status, error) = error_of(call(&server, request).await).await;
    assert_eq!(status, StatusCode::NOT_IMPLEMENTED);
    assert!(error.message.contains("WebSockets are not tunnelled"));
}

#[tokio::test]
async fn a_silent_daemon_connection_is_dropped() {
    let server = start(Config {
        idle_timeout: Duration::from_millis(100),
        ..with_secret()
    })
    .await;
    let mut daemon = registered(&server, MACHINE).await;
    assert!(closed(&mut daemon).await);
    assert_eq!(server.relay.connected_machines(), 0);
}

#[tokio::test]
async fn a_malformed_frame_ends_the_connection() {
    let server = start(with_secret()).await;
    let mut daemon = registered(&server, MACHINE).await;
    daemon.send(Message::text("{ not a frame")).await.unwrap();
    assert!(closed(&mut daemon).await);
    assert_eq!(server.relay.connected_machines(), 0);
}

#[tokio::test]
async fn shutdown_drops_every_daemon() {
    let server = start(with_secret()).await;
    let mut a = registered(&server, MACHINE).await;
    let mut b = registered(&server, "other-0123456789abcdef").await;
    assert_eq!(server.relay.connected_machines(), 2);
    server.relay.shutdown();
    assert!(closed(&mut a).await);
    assert!(closed(&mut b).await);
    assert_eq!(server.relay.connected_machines(), 0);
}

#[tokio::test]
async fn unknown_routes_are_a_json_404() {
    let server = start(with_secret()).await;
    let request = Request::get("/nothing").body(Body::empty()).unwrap();
    let (status, error) = error_of(call(&server, request).await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error.code, "not_found");
}

/// Sends a request, lets the daemon answer it, and returns the relay's reply.
async fn answered_with(
    server: &Server,
    daemon: &mut Socket,
    status: u16,
    headers: &[(&str, &str)],
) -> Response {
    let router = server.relay.router();
    let request = Request::get(format!("/m/{MACHINE}/api/x"))
        .body(Body::empty())
        .unwrap();
    let pending = tokio::spawn(async move { router.oneshot(request).await.unwrap() });
    let forwarded = next_request(daemon).await;
    let response = ForwardedResponse {
        id: forwarded.id,
        status,
        headers: headers
            .iter()
            .map(|(name, value)| (name.to_string(), value.to_string()))
            .collect(),
        body: b"body".to_vec(),
    };
    reply(daemon, DaemonToRelay::Response(response)).await;
    pending.await.unwrap()
}

/// The relay does not trust what a daemon sends to be valid HTTP.
#[tokio::test]
async fn an_answer_that_is_not_valid_http_does_not_reach_the_client_as_it_is() {
    let server = start(with_secret()).await;
    let mut daemon = registered(&server, MACHINE).await;

    let response = answered_with(&server, &mut daemon, 42, &[]).await;
    let (status, error) = error_of(response).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(error.code, "bad_gateway");
    assert!(error.message.contains("invalid status"));

    // Headers that cannot be sent, or are not the daemon's to set, are left
    // out; the rest of the answer stands.
    let headers = [
        ("x-split", "a\r\nset-cookie: b"),
        ("bad name", "a"),
        ("transfer-encoding", "chunked"),
        ("x-fine", "a"),
    ];
    let response = answered_with(&server, &mut daemon, 200, &headers).await;
    assert_eq!(response.status(), StatusCode::OK);
    let headers = response.headers();
    assert_eq!(headers["x-fine"], "a");
    for dropped in ["x-split", "set-cookie", "bad name", "transfer-encoding"] {
        assert!(!headers.contains_key(dropped), "{dropped}");
    }
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(&body[..], b"body");
}

/// The path is passed on as the client wrote it, so the id must be written
/// as it is. Escaping it is not a second way to the same machine.
#[tokio::test]
async fn an_escaped_machine_id_is_not_a_route() {
    let server = start(with_secret()).await;
    let _daemon = registered(&server, MACHINE).await;
    let escaped = MACHINE.replacen('m', "%6D", 1);
    let request = Request::get(format!("/m/{escaped}/api/x"))
        .body(Body::empty())
        .unwrap();
    let (status, error) = error_of(call(&server, request).await).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error.code, "not_found");
}

/// Pings are how a daemon with nothing to say stays registered.
#[tokio::test]
async fn a_daemon_that_only_pings_stays_registered() {
    let server = start(with_secret()).await;
    let mut daemon = registered(&server, MACHINE).await;
    daemon.send(Message::Ping("p".into())).await.unwrap();
    let pong =
        async { while !matches!(daemon.next().await.unwrap().unwrap(), Message::Pong(_)) {} };
    tokio::time::timeout(Duration::from_secs(5), pong)
        .await
        .expect("a pong within 5s");
    assert_eq!(server.relay.connected_machines(), 1);
    let response = answered_with(&server, &mut daemon, 200, &[]).await;
    assert_eq!(response.status(), StatusCode::OK);
}
