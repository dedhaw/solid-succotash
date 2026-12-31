//! The link task: registers with the relay, replays forwarded requests
//! against the local daemon, and reconnects when the connection drops.

use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

use futures_util::{SinkExt, StreamExt};
use reqwest::header::{
    CONNECTION, SEC_WEBSOCKET_ACCEPT, SEC_WEBSOCKET_KEY, SEC_WEBSOCKET_VERSION, UPGRADE,
};
use tokio::{sync::mpsc, task::JoinSet};
use tokio_tungstenite::{
    tungstenite::{
        handshake::{client::generate_key, derive_accept_key},
        protocol::{Role, WebSocketConfig},
        Message,
    },
    WebSocketStream,
};
use workspace_protocol::relay::{
    is_forwardable_header, DaemonToRelay, ForwardedRequest, ForwardedResponse, RelayState,
    RelayToDaemon, REGISTER_PATH,
};

use super::{http_client, local, now_ms, Backoff, Inner};

/// How often the daemon pings the relay, and how long it tolerates silence.
const PING_EVERY: Duration = Duration::from_secs(20);
const SILENCE_LIMIT: Duration = Duration::from_secs(60);
/// How long registration may take.
const REGISTER_TIMEOUT: Duration = Duration::from_secs(15);
/// Backstop for a local request the relay never cancels.
const LOCAL_TIMEOUT: Duration = Duration::from_secs(120);
/// Assumed until the relay's hello says otherwise.
const DEFAULT_MAX_BODY_BYTES: u64 = 8 * 1024 * 1024;
/// Largest WebSocket message accepted from the relay. Comfortably above the
/// relay's 32 MiB body ceiling once base64-encoded.
const MAX_MESSAGE_BYTES: usize = 64 * 1024 * 1024;

pub(crate) struct Params {
    /// `http(s)://host[:port][/prefix]`, no trailing slash.
    pub relay_url: String,
    pub machine_id: String,
    pub secret: Option<String>,
    /// `http(s)://host[:port]`, no trailing slash.
    pub local_url: String,
    pub backoff: Backoff,
    pub generation: u64,
}

type Socket = WebSocketStream<reqwest::Upgraded>;

enum OpenError {
    /// Trying again will not help (wrong secret, rejected machine id).
    Fatal(String),
    Retry(String),
}

/// Runs until aborted, or until the relay refuses the registration outright.
pub(crate) async fn run(inner: Arc<Inner>, params: Params) {
    let generation = params.generation;
    let mut delay = params.backoff.initial;
    loop {
        inner.update(generation, |status| {
            status.state = RelayState::Connecting;
            status.connected_at_ms = None;
        });
        match open(&params).await {
            Ok(socket) => {
                delay = params.backoff.initial;
                inner.update(generation, |status| {
                    status.state = RelayState::Connected;
                    status.last_error = None;
                    status.connected_at_ms = Some(now_ms());
                });
                tracing::info!("connected to the relay");
                let reason = serve(socket, &params).await;
                tracing::warn!(reason, "relay link dropped; reconnecting");
                inner.update(generation, |status| {
                    status.state = RelayState::Connecting;
                    status.connected_at_ms = None;
                    status.last_error = Some(reason.to_string());
                });
            }
            Err(OpenError::Fatal(message)) => {
                tracing::warn!(reason = %message, "relay refused the registration");
                inner.update(generation, |status| {
                    status.state = RelayState::Disconnected;
                    status.connected_at_ms = None;
                    status.last_error = Some(message);
                });
                return;
            }
            Err(OpenError::Retry(message)) => {
                inner.update(generation, |status| status.last_error = Some(message));
            }
        }
        tokio::time::sleep(with_jitter(delay)).await;
        delay = (delay * 2).min(params.backoff.max);
    }
}

/// Spreads reconnects out by up to a quarter, so many daemons do not all
/// return to a restarted relay in the same instant.
fn with_jitter(delay: Duration) -> Duration {
    let quarter = (delay.as_millis() as u64) / 4;
    if quarter == 0 {
        return delay;
    }
    delay + Duration::from_millis(rand::random::<u64>() % quarter)
}

/// What went wrong with a request, without the URL (it contains the machine
/// id) or anything else worth hiding.
fn describe(error: &reqwest::Error) -> &'static str {
    if error.is_timeout() {
        "timed out"
    } else if error.is_connect() {
        "connection failed"
    } else {
        "request failed"
    }
}

/// Registers with the relay and returns the open WebSocket.
///
/// The handshake goes through `reqwest` rather than `tokio-tungstenite`'s own
/// connector, because `reqwest` is the HTTP client in this workspace that is
/// built with TLS. That makes `https://` (`wss://`) relays work.
async fn open(params: &Params) -> Result<Socket, OpenError> {
    let retry = |message: String| OpenError::Retry(message);
    let client = http_client(&params.relay_url, true)
        .map_err(|error| OpenError::Fatal(error.to_string()))?;

    let key = generate_key();
    // The machine id is validated to be URL-safe, so it needs no encoding.
    let url = format!(
        "{}{REGISTER_PATH}?machine_id={}",
        params.relay_url, params.machine_id
    );
    let mut request = client
        .get(url)
        .header(CONNECTION, "Upgrade")
        .header(UPGRADE, "websocket")
        .header(SEC_WEBSOCKET_VERSION, "13")
        .header(SEC_WEBSOCKET_KEY, &key);
    if let Some(secret) = &params.secret {
        request = request.bearer_auth(secret);
    }

    let response = tokio::time::timeout(REGISTER_TIMEOUT, request.send())
        .await
        .map_err(|_| retry("could not reach the relay: timed out".into()))?
        .map_err(|error| retry(format!("could not reach the relay: {}", describe(&error))))?;

    match response.status().as_u16() {
        101 => {}
        401 | 403 => {
            return Err(OpenError::Fatal(
                "the relay rejected the registration secret".into(),
            ))
        }
        400 => {
            return Err(OpenError::Fatal(
                "the relay rejected the registration request".into(),
            ))
        }
        404 => return Err(retry("there is no relay at this URL (404)".into())),
        status => return Err(retry(format!("the relay answered {status}"))),
    }
    let accepted = response
        .headers()
        .get(SEC_WEBSOCKET_ACCEPT)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value == derive_accept_key(key.as_bytes()));
    if !accepted {
        return Err(retry(
            "the server at the relay URL did not complete the WebSocket handshake".into(),
        ));
    }
    let upgraded = response
        .upgrade()
        .await
        .map_err(|error| retry(format!("could not reach the relay: {}", describe(&error))))?;

    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE_BYTES))
        .max_frame_size(Some(MAX_MESSAGE_BYTES));
    Ok(WebSocketStream::from_raw_socket(upgraded, Role::Client, Some(config)).await)
}

/// Serves one connection. Returns why it ended, in plain words.
async fn serve(socket: Socket, params: &Params) -> &'static str {
    let Ok(local) = http_client(&params.local_url, false) else {
        return "could not set up the local HTTP client";
    };
    let (mut sink, mut stream) = socket.split();
    let (answers_tx, mut answers_rx) = mpsc::channel::<DaemonToRelay>(64);
    // Requests being replayed. Dropping the set (when this function returns)
    // aborts them all: nobody is left to receive their answers.
    let mut inflight: JoinSet<String> = JoinSet::new();
    let mut handles = HashMap::new();
    let mut max_body_bytes = DEFAULT_MAX_BODY_BYTES;
    let mut last_heard = Instant::now();
    let mut ping = tokio::time::interval(PING_EVERY);

    loop {
        tokio::select! {
            _ = ping.tick() => {
                if last_heard.elapsed() > SILENCE_LIMIT {
                    return "the relay stopped responding";
                }
                if sink.send(Message::Ping(Vec::new().into())).await.is_err() {
                    return "the connection to the relay was lost";
                }
            }
            Some(answer) = answers_rx.recv() => {
                let Ok(text) = serde_json::to_string(&answer) else { continue };
                if sink.send(Message::text(text)).await.is_err() {
                    return "the connection to the relay was lost";
                }
            }
            Some(finished) = inflight.join_next(), if !inflight.is_empty() => {
                if let Ok(id) = finished {
                    handles.remove(&id);
                }
            }
            message = stream.next() => {
                let message = match message {
                    Some(Ok(message)) => message,
                    Some(Err(_)) | None => return "the connection to the relay was lost",
                };
                last_heard = Instant::now();
                let text = match &message {
                    Message::Text(text) => text.as_str(),
                    Message::Close(_) => return "the relay closed the connection",
                    _ => continue,
                };
                // Unknown frame types are skipped, so a newer relay can add some.
                match serde_json::from_str::<RelayToDaemon>(text) {
                    Ok(RelayToDaemon::Hello { max_body_bytes: limit, .. }) => max_body_bytes = limit,
                    Ok(RelayToDaemon::Request(request)) => {
                        let id = request.id.clone();
                        let local = local.clone();
                        let local_url = params.local_url.clone();
                        let answers = answers_tx.clone();
                        let handle = inflight.spawn(async move {
                            let id = request.id.clone();
                            let answer = replay(&local, &local_url, request, max_body_bytes).await;
                            let _ = answers.send(answer).await;
                            id
                        });
                        handles.insert(id, handle);
                    }
                    Ok(RelayToDaemon::Cancel { id }) => {
                        if let Some(handle) = handles.remove(&id) {
                            handle.abort();
                        }
                    }
                    Err(_) => {}
                }
            }
        }
    }
}

const NO_ANSWER_IN_TIME: &str = "the daemon did not answer in time";

/// Why a replayed request has no answer from the daemon, for the caller. Only
/// a failed connection means the daemon's port could not be reached.
fn describe_failure(failure: &local::Failure) -> &'static str {
    match failure {
        local::Failure::Connect => "the daemon could not reach its own HTTP port",
        local::Failure::InvalidRequest => "the forwarded request is not valid HTTP",
        local::Failure::Closed => "the daemon closed the connection without answering",
        local::Failure::Malformed => "the daemon's response could not be read",
        local::Failure::TooLarge => "the response is larger than the relay's body limit",
    }
}

/// Replays one forwarded request against the local daemon. `limit` is the
/// largest response body the relay takes.
async fn replay(
    client: &reqwest::Client,
    local_url: &str,
    request: ForwardedRequest,
    limit: u64,
) -> DaemonToRelay {
    let ForwardedRequest {
        id,
        method,
        path,
        headers,
        body,
    } = request;
    let fail = |id: String, message: &str| DaemonToRelay::Error {
        id,
        message: message.to_string(),
    };

    // Appending a path that starts with `/` to a bare origin can only ever
    // address the local daemon, whatever the path contains.
    if !path.starts_with('/') {
        return fail(id, "the forwarded path does not start with /");
    }
    let Ok(method) = reqwest::Method::from_bytes(method.as_bytes()) else {
        return fail(id, "the forwarded method is not valid");
    };

    let headers: Vec<_> = headers
        .into_iter()
        .filter(|(name, _)| is_forwardable_header(name))
        .collect();
    let url = format!("{local_url}{path}");

    // With a body, the daemon may answer and hang up before it has read all
    // of it. `local::exchange` still gets that answer; a general HTTP client
    // would report a failed send.
    if !body.is_empty() {
        if let Some(target) = local::Target::parse(&url) {
            let exchange = local::exchange(&target, method.as_str(), &headers, &body, limit);
            return match tokio::time::timeout(LOCAL_TIMEOUT, exchange).await {
                Ok(Ok(answer)) => DaemonToRelay::Response(ForwardedResponse {
                    id,
                    status: answer.status,
                    headers: answer
                        .headers
                        .into_iter()
                        .filter(|(name, _)| is_forwardable_header(name))
                        .collect(),
                    body: answer.body,
                }),
                Ok(Err(failure)) => fail(id, describe_failure(&failure)),
                Err(_) => fail(id, NO_ANSWER_IN_TIME),
            };
        }
    }

    let mut outgoing = client.request(method, url).timeout(LOCAL_TIMEOUT);
    for (name, value) in &headers {
        outgoing = outgoing.header(name, value);
    }
    if !body.is_empty() {
        outgoing = outgoing.body(body);
    }

    let response = match outgoing.send().await {
        Ok(response) => response,
        Err(error) if error.is_builder() => {
            return fail(id, describe_failure(&local::Failure::InvalidRequest))
        }
        Err(error) if error.is_connect() => {
            return fail(id, describe_failure(&local::Failure::Connect))
        }
        Err(error) if error.is_timeout() => return fail(id, NO_ANSWER_IN_TIME),
        Err(_) => return fail(id, describe_failure(&local::Failure::Closed)),
    };
    let status = response.status().as_u16();
    let headers = response
        .headers()
        .iter()
        .filter(|(name, _)| is_forwardable_header(name.as_str()))
        .filter_map(|(name, value)| Some((name.to_string(), value.to_str().ok()?.to_string())))
        .collect();
    if response.content_length().is_some_and(|len| len > limit) {
        return fail(id, describe_failure(&local::Failure::TooLarge));
    }
    let Ok(body) = response.bytes().await else {
        return fail(id, describe_failure(&local::Failure::Malformed));
    };
    if body.len() as u64 > limit {
        return fail(id, describe_failure(&local::Failure::TooLarge));
    }
    DaemonToRelay::Response(ForwardedResponse {
        id,
        status,
        headers,
        body: body.to_vec(),
    })
}

#[cfg(test)]
mod tests {
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
    };

    use super::*;

    #[test]
    fn jitter_adds_at_most_a_quarter() {
        let base = Duration::from_millis(400);
        for _ in 0..200 {
            let jittered = with_jitter(base);
            assert!(jittered >= base && jittered < base + Duration::from_millis(100));
        }
        assert_eq!(
            with_jitter(Duration::from_millis(2)),
            Duration::from_millis(2)
        );
    }

    #[tokio::test]
    async fn a_forwarded_path_must_start_with_a_slash() {
        let client = reqwest::Client::new();
        let request = ForwardedRequest {
            id: "r1".into(),
            method: "GET".into(),
            path: "@evil.example/".into(),
            headers: vec![],
            body: vec![],
        };
        let answer = replay(&client, "http://127.0.0.1:9", request, 1024).await;
        assert!(matches!(answer, DaemonToRelay::Error { id, .. } if id == "r1"));
    }

    const NOTHING_LISTENS_HERE: &str = "127.0.0.1:1";

    fn params(relay_url: String) -> Params {
        Params {
            relay_url,
            machine_id: "machine-0123456789abcdef".into(),
            secret: None,
            local_url: format!("http://{NOTHING_LISTENS_HERE}"),
            backoff: Backoff::default(),
            generation: 0,
        }
    }

    /// Reads one request head, sends `answer` and hangs up, for every
    /// connection. Returns the server's URL.
    async fn answers_with(answer: &'static str) -> String {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let mut stream = BufReader::new(stream);
                let mut line = String::new();
                // Up to the empty line that ends the head.
                while stream.read_line(&mut line).await.is_ok_and(|n| n > 2) {
                    line.clear();
                }
                let _ = stream.write_all(answer.as_bytes()).await;
                let _ = stream.shutdown().await;
                // Take in any body, so that hanging up is not a reset that
                // could overtake the answer.
                let _ = stream.read_to_end(&mut Vec::new()).await;
            }
        });
        url
    }

    /// What the relay answers to a registration decides whether the daemon
    /// keeps trying, and what the user is told.
    #[tokio::test]
    async fn only_a_refusal_that_cannot_change_stops_the_retrying() {
        // (answer, gives up, message)
        let cases = [
            (
                "HTTP/1.1 400 Bad Request\r\ncontent-length: 0\r\n\r\n",
                true,
                "the relay rejected the registration request",
            ),
            (
                "HTTP/1.1 403 Forbidden\r\ncontent-length: 0\r\n\r\n",
                true,
                "the relay rejected the registration secret",
            ),
            (
                "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\n\r\n",
                false,
                "there is no relay at this URL (404)",
            ),
            (
                "HTTP/1.1 503 Service Unavailable\r\ncontent-length: 0\r\n\r\n",
                false,
                "the relay answered 503",
            ),
            (
                "HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\n\
                 upgrade: websocket\r\nsec-websocket-accept: made-up\r\n\r\n",
                false,
                "the server at the relay URL did not complete the WebSocket handshake",
            ),
            (
                "SSH-2.0-OpenSSH\r\n\r\n",
                false,
                "could not reach the relay: request failed",
            ),
        ];
        for (answer, gives_up, expected) in cases {
            let (fatal, message) = match open(&params(answers_with(answer).await)).await {
                Err(OpenError::Fatal(message)) => (true, message),
                Err(OpenError::Retry(message)) => (false, message),
                Ok(_) => panic!("{answer:?} opened a link"),
            };
            assert_eq!((fatal, message.as_str()), (gives_up, expected));
        }
    }

    type RelaySide = WebSocketStream<tokio::net::TcpStream>;

    /// A registered link: the daemon's side and the scripted relay's side.
    async fn linked() -> (Socket, Params, RelaySide) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let params = params(format!("http://{}", listener.local_addr().unwrap()));
        let accept = async {
            let (stream, _) = listener.accept().await.unwrap();
            tokio_tungstenite::accept_async(stream).await.unwrap()
        };
        let (socket, relay) = tokio::join!(open(&params), accept);
        let Ok(socket) = socket else {
            panic!("the link did not open");
        };
        (socket, params, relay)
    }

    /// A newer relay may send frames this daemon has never heard of.
    #[tokio::test]
    async fn frames_the_daemon_does_not_know_are_skipped() {
        let (socket, params, mut relay) = linked().await;
        let serving = tokio::spawn(async move { serve(socket, &params).await });
        for text in ["not json", r#"{"type":"from-the-future","x":1}"#] {
            relay.send(Message::text(text)).await.unwrap();
        }
        let request = RelayToDaemon::Request(request("GET", "/", &[], b""));
        relay
            .send(Message::text(serde_json::to_string(&request).unwrap()))
            .await
            .unwrap();

        // It is still serving: the request after them is answered.
        let answer = tokio::time::timeout(Duration::from_secs(20), async {
            loop {
                if let Message::Text(text) = relay.next().await.unwrap().unwrap() {
                    return serde_json::from_str::<DaemonToRelay>(&text).unwrap();
                }
            }
        })
        .await
        .expect("an answer in time");
        assert_eq!(answer.id(), "r1");

        relay.close(None).await.unwrap();
        assert_eq!(serving.await.unwrap(), "the relay closed the connection");
    }

    #[tokio::test]
    async fn a_connection_that_just_ends_is_a_lost_one() {
        let (socket, params, relay) = linked().await;
        // No closing frame, like a relay that crashed.
        drop(relay);
        let reason = tokio::time::timeout(Duration::from_secs(20), serve(socket, &params))
            .await
            .expect("the end is noticed");
        assert_eq!(reason, "the connection to the relay was lost");
    }

    fn request(
        method: &str,
        path: &str,
        headers: &[(&str, &str)],
        body: &[u8],
    ) -> ForwardedRequest {
        ForwardedRequest {
            id: "r1".into(),
            method: method.into(),
            path: path.into(),
            headers: headers
                .iter()
                .map(|(name, value)| (name.to_string(), value.to_string()))
                .collect(),
            body: body.to_vec(),
        }
    }

    /// Replays a request that must fail, and returns the reason given.
    async fn failure(local_url: &str, request: ForwardedRequest) -> String {
        let client = http_client(local_url, false).unwrap();
        match replay(&client, local_url, request, 16).await {
            DaemonToRelay::Error { id, message } => {
                assert_eq!(id, "r1");
                message
            }
            other => panic!("expected a failure, got {other:?}"),
        }
    }

    /// Requests with a body take another way to the daemon than those without
    /// (see [`local`]). The caller must not be able to tell.
    #[tokio::test]
    async fn a_failure_has_the_same_reason_with_and_without_a_body() {
        let closed = format!("http://{NOTHING_LISTENS_HERE}");
        let silent = answers_with("").await;
        let oversize = answers_with("HTTP/1.1 200 OK\r\n\r\nmore than sixteen bytes").await;
        let declared = answers_with("HTTP/1.1 200 OK\r\ncontent-length: 17\r\n\r\n").await;
        let line_break = [("x-a", "b\r\nx-injected: 1")];
        let unreachable = "the daemon could not reach its own HTTP port";
        let unanswered = "the daemon closed the connection without answering";
        let too_large = "the response is larger than the relay's body limit";
        let cases: [(&str, &[(&str, &str)], &str); 5] = [
            (&closed, &[], unreachable),
            (&silent, &[], unanswered),
            (
                &silent,
                &line_break,
                "the forwarded request is not valid HTTP",
            ),
            (&oversize, &[], too_large),
            (&declared, &[], too_large),
        ];
        for (url, headers, expected) in cases {
            for body in [&b""[..], b"a body"] {
                let reason = failure(url, request("POST", "/", headers, body)).await;
                assert_eq!(reason, expected, "with {} bytes", body.len());
            }
        }
    }

    #[tokio::test]
    async fn an_unreadable_response_and_a_bad_method_are_failures() {
        let cut_short = answers_with("HTTP/1.1 200 OK\r\ncontent-length: 9\r\n\r\nhal").await;
        assert_eq!(
            failure(&cut_short, request("GET", "/", &[], b"")).await,
            "the daemon's response could not be read"
        );
        let not_http = answers_with("SSH-2.0-OpenSSH\r\n\r\n").await;
        assert_eq!(
            failure(&not_http, request("POST", "/", &[], b"x")).await,
            "the daemon's response could not be read"
        );
        assert_eq!(
            failure(&not_http, request("GET /x", "/", &[], b"")).await,
            "the forwarded method is not valid"
        );
    }

    /// A body can also go to an `https` address, which takes the general
    /// client. Reaching nothing there is still a failed connection.
    #[tokio::test]
    async fn a_body_for_an_https_address_is_sent_by_the_general_client() {
        let url = format!("https://{NOTHING_LISTENS_HERE}");
        assert_eq!(
            failure(&url, request("POST", "/", &[], b"a body")).await,
            "the daemon could not reach its own HTTP port"
        );
    }
}
