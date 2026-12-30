//! The Workspace relay: a rendezvous server that lets a client with no VPN
//! reach a daemon that has no open port.
//!
//! - A daemon makes an outbound WebSocket connection to `GET /register` and
//!   stays connected under its machine id.
//! - A client sends ordinary HTTP to `ANY /m/{machine_id}/{*path}`. The relay
//!   wraps the request in a frame, sends it down that daemon's WebSocket and
//!   answers with whatever the daemon sends back.
//!
//! The relay holds no daemon tokens and makes no access decisions about
//! forwarded requests: the client's `Authorization` header travels to the
//! daemon untouched and the daemon checks it. What the relay does guard is who
//! may register as a daemon (the registration secret).
//!
//! This file is self-contained on purpose (no `crate::` paths, no
//! dependencies beyond axum, tokio, serde, uuid and the protocol crate) so the
//! daemon's end-to-end test can compile it in as a module.
//!
//! See `docs/features/relay.md`.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use axum::{
    body::Body,
    extract::{
        ws::{rejection::WebSocketUpgradeRejection, Message, WebSocket, WebSocketUpgrade},
        Path, Query, Request, State,
    },
    http::{
        header::{AUTHORIZATION, CONTENT_LENGTH, UPGRADE},
        HeaderMap, HeaderName, HeaderValue, StatusCode,
    },
    response::{IntoResponse, Response},
    routing::{any, get},
    Json, Router,
};
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::{mpsc, oneshot, watch, Notify};
use workspace_protocol::{
    relay::{
        is_forwardable_header, is_valid_machine_id, DaemonToRelay, ForwardedRequest,
        ForwardedResponse, RelayToDaemon, REGISTER_PATH, RELAY_ERROR_HEADER,
    },
    ApiError, Health,
};

/// Largest body size that can be configured. Bodies travel base64-encoded in
/// a single WebSocket message, so this keeps messages to a sane size.
pub const MAX_BODY_BYTES_CEILING: usize = 32 * 1024 * 1024;

/// How the relay behaves. `Default` is suitable for loopback use and tests.
#[derive(Clone)]
pub struct Config {
    /// Daemons must present this to register. `None` lets anyone who can
    /// reach the relay register, which is only acceptable on loopback; the
    /// `workspace-relay` binary refuses to start otherwise.
    pub secret: Option<String>,
    /// How long a client waits for the daemon's answer before getting a 504.
    pub request_timeout: Duration,
    /// Largest request or response body, in bytes (capped at
    /// [`MAX_BODY_BYTES_CEILING`]).
    pub max_body_bytes: usize,
    /// A daemon connection that sends nothing (not even a ping) for this long
    /// is considered dead and dropped. Daemons ping every 20 seconds.
    pub idle_timeout: Duration,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            secret: None,
            request_timeout: Duration::from_secs(30),
            max_body_bytes: 8 * 1024 * 1024,
            idle_timeout: Duration::from_secs(75),
        }
    }
}

/// A running relay's state. Cheap to clone.
#[derive(Clone)]
pub struct Relay {
    inner: Arc<Inner>,
}

struct Inner {
    config: Config,
    machines: Mutex<HashMap<String, Machine>>,
    next_connection: AtomicU64,
    shutdown: watch::Sender<bool>,
}

/// One registered daemon connection.
struct Machine {
    connection: u64,
    frames: mpsc::Sender<RelayToDaemon>,
    pending: Pending,
    /// Told to stop when a newer registration takes this machine id.
    replaced: Arc<Notify>,
}

/// Requests sent to a daemon and not answered yet, by request id. Dropping a
/// sender (the connection ended) makes the waiting client get a 502.
type Pending = Arc<Mutex<HashMap<String, oneshot::Sender<DaemonToRelay>>>>;

/// The relay with default settings and no registration secret. Only safe on
/// loopback; use [`Relay::new`] to configure it.
pub fn app() -> Router {
    Relay::new(Config::default()).router()
}

impl Relay {
    pub fn new(mut config: Config) -> Self {
        config.secret = config.secret.filter(|secret| !secret.is_empty());
        config.max_body_bytes = config.max_body_bytes.min(MAX_BODY_BYTES_CEILING);
        Self {
            inner: Arc::new(Inner {
                config,
                machines: Mutex::new(HashMap::new()),
                next_connection: AtomicU64::new(1),
                shutdown: watch::channel(false).0,
            }),
        }
    }

    pub fn router(&self) -> Router {
        Router::new()
            .route("/health", get(health))
            .route(REGISTER_PATH, get(register))
            .route("/m/{machine_id}", any(forward))
            .route("/m/{machine_id}/", any(forward))
            .route("/m/{machine_id}/{*path}", any(forward))
            .fallback(not_found)
            .with_state(self.clone())
    }

    /// Number of daemons registered right now.
    pub fn connected_machines(&self) -> usize {
        self.inner.machines.lock().unwrap().len()
    }

    /// Drops every daemon connection. Requests in flight get a 502. Used when
    /// stopping the server, because open WebSockets outlive the listener.
    pub fn shutdown(&self) {
        self.inner.shutdown.send_replace(true);
    }
}

/// The rule the `workspace-relay` binary applies before listening: without a
/// registration secret, anyone who can reach the relay can register as a
/// daemon, so that is only allowed on a loopback address.
pub fn check_listen_address(
    addr: &std::net::SocketAddr,
    secret: Option<&str>,
) -> Result<(), String> {
    if secret.is_some_and(|secret| !secret.is_empty()) || addr.ip().is_loopback() {
        return Ok(());
    }
    Err(format!(
        "refusing to listen on {addr} without a registration secret: anyone who could reach \
         the relay could register as a daemon. Set WORKSPACE_RELAY_SECRET."
    ))
}

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

/// An error produced by the relay itself, as the same JSON shape the daemon
/// uses, marked with [`RELAY_ERROR_HEADER`].
fn relay_error(status: StatusCode, code: &str, message: impl Into<String>) -> Response {
    let body = ApiError {
        code: code.into(),
        message: message.into(),
    };
    let mut response = (status, Json(body)).into_response();
    response
        .headers_mut()
        .insert(RELAY_ERROR_HEADER, HeaderValue::from_static("1"));
    response
}

async fn not_found() -> Response {
    relay_error(StatusCode::NOT_FOUND, "not_found", "no such route")
}

async fn health() -> Json<Health> {
    Json(Health {
        name: "workspace-relay".into(),
        version: env!("CARGO_PKG_VERSION").into(),
    })
}

/// Compares without returning early, so timing does not reveal how many
/// leading bytes matched.
fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

// ---------------------------------------------------------------------------
// Daemon side: registration and the connection loop
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct RegisterQuery {
    #[serde(default)]
    machine_id: String,
}

fn secret_is_accepted(expected: Option<&str>, headers: &HeaderMap) -> bool {
    let Some(expected) = expected else {
        return true;
    };
    headers
        .get(AUTHORIZATION)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .is_some_and(|got| constant_time_eq(got.as_bytes(), expected.as_bytes()))
}

async fn register(
    State(relay): State<Relay>,
    Query(query): Query<RegisterQuery>,
    headers: HeaderMap,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Response {
    // The secret is checked before anything else, so a caller without it
    // learns nothing about what the relay would otherwise accept.
    if !secret_is_accepted(relay.inner.config.secret.as_deref(), &headers) {
        return relay_error(
            StatusCode::UNAUTHORIZED,
            "unauthorized",
            "missing or wrong registration secret",
        );
    }
    if !is_valid_machine_id(&query.machine_id) {
        return relay_error(
            StatusCode::BAD_REQUEST,
            "invalid",
            "machine_id must be 16 to 64 characters from A-Z a-z 0-9 - _",
        );
    }
    let upgrade = match upgrade {
        Ok(upgrade) => upgrade,
        Err(_) => {
            return relay_error(
                StatusCode::BAD_REQUEST,
                "invalid",
                "this endpoint only accepts WebSocket connections",
            )
        }
    };
    // Base64 grows a body by a third; leave room for it and the envelope.
    let max_message = relay.inner.config.max_body_bytes * 2 + 64 * 1024;
    upgrade
        .max_message_size(max_message)
        .max_frame_size(max_message)
        .on_upgrade(move |socket| serve_daemon(relay, query.machine_id, socket))
}

async fn serve_daemon(relay: Relay, machine_id: String, socket: WebSocket) {
    let inner = &relay.inner;
    let connection = inner.next_connection.fetch_add(1, Ordering::Relaxed);
    let (frames_tx, mut frames_rx) = mpsc::channel::<RelayToDaemon>(64);
    let pending = Pending::default();
    let replaced = Arc::new(Notify::new());

    // A new registration replaces the old one: the usual reason for a second
    // registration is the same daemon reconnecting after its old connection
    // died without the relay noticing yet.
    let previous = inner.machines.lock().unwrap().insert(
        machine_id.clone(),
        Machine {
            connection,
            frames: frames_tx,
            pending: pending.clone(),
            replaced: replaced.clone(),
        },
    );
    if let Some(previous) = previous {
        previous.replaced.notify_one();
    }
    tracing::info!(connection, "daemon registered");

    let (mut sink, mut stream) = socket.split();
    let mut shutdown = inner.shutdown.subscribe();
    let hello = RelayToDaemon::Hello {
        machine_id: machine_id.clone(),
        max_body_bytes: inner.config.max_body_bytes as u64,
    };
    let mut alive = send_frame(&mut sink, &hello).await;

    let reason = loop {
        if !alive {
            break "connection lost";
        }
        tokio::select! {
            _ = replaced.notified() => break "replaced by a newer registration",
            _ = stopped(&mut shutdown) => break "relay shutting down",
            frame = frames_rx.recv() => match frame {
                Some(frame) => alive = send_frame(&mut sink, &frame).await,
                None => break "connection lost",
            },
            message = tokio::time::timeout(inner.config.idle_timeout, stream.next()) => {
                match message {
                    Err(_) => break "idle for too long",
                    Ok(None) | Ok(Some(Err(_))) | Ok(Some(Ok(Message::Close(_)))) => {
                        break "connection lost"
                    }
                    Ok(Some(Ok(Message::Text(text)))) => {
                        match serde_json::from_str::<DaemonToRelay>(&text) {
                            Ok(frame) => {
                                let waiter = pending.lock().unwrap().remove(frame.id());
                                // No waiter means the client already timed out.
                                if let Some(waiter) = waiter {
                                    let _ = waiter.send(frame);
                                }
                            }
                            Err(_) => break "daemon sent a frame the relay does not understand",
                        }
                    }
                    // Pings are answered by axum; any traffic counts as alive.
                    Ok(Some(Ok(_))) => {}
                }
            }
        }
    };

    // Order matters: stop accepting frames first, then fail what is waiting.
    // A request racing with this either fails to send or is failed here.
    frames_rx.close();
    {
        let mut machines = inner.machines.lock().unwrap();
        if machines
            .get(&machine_id)
            .is_some_and(|m| m.connection == connection)
        {
            machines.remove(&machine_id);
        }
    }
    pending.lock().unwrap().clear();
    let _ = sink.send(Message::Close(None)).await;
    tracing::info!(connection, reason, "daemon unregistered");
}

/// Resolves once [`Relay::shutdown`] has been called.
async fn stopped(shutdown: &mut watch::Receiver<bool>) {
    let _ = shutdown.wait_for(|stop| *stop).await;
}

/// Sends one frame. Returns false if the connection is gone.
async fn send_frame(
    sink: &mut futures_util::stream::SplitSink<WebSocket, Message>,
    frame: &RelayToDaemon,
) -> bool {
    let Ok(text) = serde_json::to_string(frame) else {
        return false;
    };
    sink.send(Message::Text(text.into())).await.is_ok()
}

// ---------------------------------------------------------------------------
// Client side: forwarding
// ---------------------------------------------------------------------------

#[derive(Deserialize)]
struct ForwardPath {
    machine_id: String,
}

async fn forward(
    State(relay): State<Relay>,
    Path(ForwardPath { machine_id }): Path<ForwardPath>,
    request: Request,
) -> Response {
    let config = &relay.inner.config;

    let target = {
        let machines = relay.inner.machines.lock().unwrap();
        machines
            .get(&machine_id)
            .map(|machine| (machine.frames.clone(), machine.pending.clone()))
    };
    let Some((frames, pending)) = target else {
        return relay_error(
            StatusCode::NOT_FOUND,
            "unknown_machine",
            "no daemon is connected under this machine id",
        );
    };

    let (parts, body) = request.into_parts();
    if parts.headers.contains_key(UPGRADE) {
        return relay_error(
            StatusCode::NOT_IMPLEMENTED,
            "not_implemented",
            "the relay forwards HTTP requests only; WebSockets are not tunnelled",
        );
    }

    let too_large = || {
        relay_error(
            StatusCode::PAYLOAD_TOO_LARGE,
            "too_large",
            format!(
                "request body is larger than the relay's limit of {} bytes",
                config.max_body_bytes
            ),
        )
    };
    let declared = parts
        .headers
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok());
    if declared.is_some_and(|length| length > config.max_body_bytes) {
        return too_large();
    }
    let Ok(body) = axum::body::to_bytes(body, config.max_body_bytes).await else {
        return too_large();
    };

    // What follows `/m/{machine_id}` in the raw URI, so the daemon sees the
    // path exactly as the client wrote it (percent-encoding included).
    let prefix = format!("/m/{machine_id}");
    let Some(rest) = parts.uri.path().strip_prefix(&prefix) else {
        // The id only matched after percent-decoding; ids never need encoding.
        return relay_error(StatusCode::NOT_FOUND, "not_found", "no such route");
    };
    let mut path = if rest.is_empty() { "/" } else { rest }.to_string();
    if let Some(query) = parts.uri.query() {
        path.push('?');
        path.push_str(query);
    }

    let headers = parts
        .headers
        .iter()
        .filter(|(name, _)| is_forwardable_header(name.as_str()))
        .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_string())))
        .collect();

    let id = uuid::Uuid::new_v4().simple().to_string();
    let (answer_tx, answer_rx) = oneshot::channel();
    pending.lock().unwrap().insert(id.clone(), answer_tx);
    let frame = RelayToDaemon::Request(ForwardedRequest {
        id: id.clone(),
        method: parts.method.as_str().to_string(),
        path,
        headers,
        body: body.to_vec(),
    });

    let disconnected = || {
        relay_error(
            StatusCode::BAD_GATEWAY,
            "daemon_disconnected",
            "the daemon disconnected before answering",
        )
    };
    let exchange = async {
        if frames.send(frame).await.is_err() {
            return Err(());
        }
        answer_rx.await.map_err(|_| ())
    };
    match tokio::time::timeout(config.request_timeout, exchange).await {
        Ok(Ok(DaemonToRelay::Response(response))) => daemon_response(response),
        Ok(Ok(DaemonToRelay::Error { message, .. })) => {
            relay_error(StatusCode::BAD_GATEWAY, "bad_gateway", message)
        }
        Ok(Err(())) => {
            pending.lock().unwrap().remove(&id);
            disconnected()
        }
        Err(_) => {
            pending.lock().unwrap().remove(&id);
            // Let the daemon stop working on it. Best effort.
            let _ = frames.try_send(RelayToDaemon::Cancel { id });
            relay_error(
                StatusCode::GATEWAY_TIMEOUT,
                "timeout",
                format!(
                    "the daemon did not answer within {} seconds",
                    config.request_timeout.as_secs_f32()
                ),
            )
        }
    }
}

fn daemon_response(response: ForwardedResponse) -> Response {
    let Ok(status) = StatusCode::from_u16(response.status) else {
        return relay_error(
            StatusCode::BAD_GATEWAY,
            "bad_gateway",
            "the daemon answered with an invalid status",
        );
    };
    let mut out = Response::new(Body::from(response.body));
    *out.status_mut() = status;
    for (name, value) in response.headers {
        if !is_forwardable_header(&name) {
            continue;
        }
        if let (Ok(name), Ok(value)) = (
            HeaderName::from_bytes(name.as_bytes()),
            HeaderValue::from_str(&value),
        ) {
            out.headers_mut().append(name, value);
        }
    }
    out
}
