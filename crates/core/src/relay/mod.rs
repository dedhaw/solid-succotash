//! Client side of the relay: lets cloud agents reach this daemon with no open port.
//!
//! The daemon keeps one outbound WebSocket to a relay server. The relay sends
//! HTTP requests down it as frames; [`link`] replays each one against the
//! daemon's own HTTP address and sends the answer back. Nothing is opened for
//! inbound connections, and forwarded requests go through the daemon's normal
//! token check, exactly as if they had arrived directly.
//!
//! What is remembered between runs lives in `data_dir/relay/settings.json`:
//! the relay URL, this machine's id and (optionally) the *name* of an
//! environment variable holding the registration secret. The secret itself is
//! never written to disk: it comes from that variable, or is held in memory
//! from the last `connect` call until the daemon stops.
//!
//! See `docs/features/relay.md`.

mod link;
mod local;
mod settings;

use std::{
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use tokio::task::JoinHandle;
use workspace_protocol::relay::{
    is_valid_machine_id, ConnectRequest, RelayState, RelayStatus, FORWARD_PREFIX,
};

use crate::{Context, Error, Result};

pub use settings::Settings;

/// Path the service probes on the local daemon before connecting, to make
/// sure the daemon insists on a token.
const PROBE_PATH: &str = "/api/relay/status";

/// Delays between reconnection attempts.
#[derive(Debug, Clone, Copy)]
pub struct Backoff {
    pub initial: Duration,
    pub max: Duration,
}

impl Default for Backoff {
    fn default() -> Self {
        Self {
            initial: Duration::from_millis(500),
            max: Duration::from_secs(30),
        }
    }
}

pub struct Service {
    inner: Arc<Inner>,
}

pub(crate) struct Inner {
    ctx: Context,
    status: Mutex<RelayStatus>,
    /// Registration secret given directly to `connect`. Memory only.
    secret: Mutex<Option<String>>,
    /// Bumped whenever the link is replaced or stopped, so a link task that is
    /// on its way out cannot overwrite the status of its successor.
    generation: AtomicU64,
    task: Mutex<Option<JoinHandle<()>>>,
    backoff: Mutex<Backoff>,
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        let saved = settings::load(&ctx.data_dir);
        let has_secret = saved
            .secret_env
            .as_deref()
            .is_some_and(|name| env_secret(name).is_some());
        let status = RelayStatus {
            state: RelayState::Disconnected,
            public_url: public_url(saved.relay_url.as_deref(), saved.machine_id.as_deref()),
            insecure: saved.relay_url.as_deref().is_some_and(is_insecure),
            relay_url: saved.relay_url,
            machine_id: saved.machine_id,
            local_url: None,
            secret_env: saved.secret_env,
            has_secret,
            last_error: None,
            connected_at_ms: None,
        };
        Self {
            inner: Arc::new(Inner {
                ctx,
                status: Mutex::new(status),
                secret: Mutex::new(None),
                generation: AtomicU64::new(0),
                task: Mutex::new(None),
                backoff: Mutex::new(Backoff::default()),
            }),
        }
    }

    /// Where the link stands. Never contains the secret.
    pub fn status(&self) -> RelayStatus {
        self.inner.status.lock().unwrap().clone()
    }

    /// Changes how quickly a lost connection is retried. Takes effect at the
    /// next `connect`.
    pub fn set_backoff(&self, backoff: Backoff) {
        *self.inner.backoff.lock().unwrap() = backoff;
    }

    /// Connects this daemon to a relay and keeps it connected, retrying with
    /// backoff, until [`Service::disconnect`].
    ///
    /// `local_url` is this daemon's own HTTP address (for example
    /// `http://127.0.0.1:7433`); the service cannot know it, so the caller
    /// passes it. Fields missing from `request` fall back to the saved
    /// settings. Returns once the link task has started, not once it is
    /// connected: watch [`Service::status`] or the `relay`/`status` event.
    ///
    /// Refuses to connect a daemon that answers without a token, because the
    /// relay would expose it to anyone who learned the machine URL.
    pub async fn connect(&self, request: ConnectRequest, local_url: &str) -> Result<RelayStatus> {
        let inner = &self.inner;
        let saved = settings::load(&inner.ctx.data_dir);

        let relay_url = non_empty(request.relay_url)
            .or_else(|| saved.relay_url.clone())
            .ok_or_else(|| Error::Invalid("relay_url is required".into()))?;
        let relay_url = normalise_relay_url(&relay_url)?;
        // A remembered secret belongs to the relay it was given for. It is
        // never sent to a different one.
        let same_relay = saved.relay_url.as_deref() == Some(relay_url.as_str());
        let local_url = normalise_local_url(local_url)?;

        let machine_id = match non_empty(request.machine_id) {
            Some(id) if is_valid_machine_id(&id) => id,
            Some(_) => {
                return Err(Error::Invalid(
                    "machine_id must be 16 to 64 characters from A-Z a-z 0-9 - _".into(),
                ))
            }
            None => saved
                .machine_id
                .filter(|id| is_valid_machine_id(id))
                .unwrap_or_else(new_machine_id),
        };

        // Where the secret comes from, most explicit first.
        let given_secret = non_empty(request.secret);
        let given_env = non_empty(request.secret_env);
        let (secret, secret_env) = if let Some(secret) = given_secret {
            (Some(secret), None)
        } else if let Some(name) = given_env {
            if !is_env_name(&name) {
                return Err(Error::Invalid(
                    "secret_env must be an environment variable name".into(),
                ));
            }
            let secret = env_secret(&name).ok_or_else(|| {
                Error::Invalid(format!(
                    "environment variable {name} is not set for the daemon"
                ))
            })?;
            (Some(secret), Some(name))
        } else if !same_relay {
            (None, None)
        } else if let Some(secret) = saved.secret_env.as_deref().and_then(env_secret) {
            (Some(secret), saved.secret_env.clone())
        } else {
            (inner.secret.lock().unwrap().clone(), None)
        };

        probe_local_daemon(&local_url).await?;

        // Before the current link is stopped: if this fails, that link stays up
        // and the status stays true.
        settings::save(
            &inner.ctx.data_dir,
            &Settings {
                relay_url: Some(relay_url.clone()),
                machine_id: Some(machine_id.clone()),
                secret_env: secret_env.clone(),
            },
        )?;

        self.stop();
        // Only a directly supplied secret is kept in memory; one read from the
        // environment is read again on the next connect.
        *inner.secret.lock().unwrap() = if secret_env.is_none() {
            secret.clone()
        } else {
            None
        };

        let generation = inner.generation.load(Ordering::SeqCst);
        inner.update(generation, |status| {
            *status = RelayStatus {
                state: RelayState::Connecting,
                public_url: public_url(Some(&relay_url), Some(&machine_id)),
                insecure: is_insecure(&relay_url),
                relay_url: Some(relay_url.clone()),
                machine_id: Some(machine_id.clone()),
                local_url: Some(local_url.clone()),
                secret_env,
                has_secret: secret.is_some(),
                last_error: None,
                connected_at_ms: None,
            };
        });

        let params = link::Params {
            relay_url,
            machine_id,
            secret,
            local_url,
            backoff: *inner.backoff.lock().unwrap(),
            generation,
        };
        let task = tokio::spawn(link::run(inner.clone(), params));
        *inner.task.lock().unwrap() = Some(task);
        Ok(self.status())
    }

    /// Drops the link and stops retrying. Settings stay saved.
    pub fn disconnect(&self) -> RelayStatus {
        self.stop();
        let generation = self.inner.generation.load(Ordering::SeqCst);
        self.inner.update(generation, |status| {
            status.state = RelayState::Disconnected;
            status.connected_at_ms = None;
            status.last_error = None;
        });
        self.status()
    }

    fn stop(&self) {
        self.inner.generation.fetch_add(1, Ordering::SeqCst);
        if let Some(task) = self.inner.task.lock().unwrap().take() {
            task.abort();
        }
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        self.stop();
    }
}

impl Inner {
    /// Applies `change` to the status if `generation` is still current, and
    /// publishes `relay`/`status` when something actually changed.
    pub(crate) fn update(&self, generation: u64, change: impl FnOnce(&mut RelayStatus)) {
        let changed = {
            let mut status = self.status.lock().unwrap();
            if self.generation.load(Ordering::SeqCst) != generation {
                return;
            }
            let before = status.clone();
            change(&mut status);
            (*status != before).then(|| status.clone())
        };
        if let Some(status) = changed {
            self.ctx.events.publish("relay", "status", status);
        }
    }
}

fn non_empty(value: Option<String>) -> Option<String> {
    value
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

fn env_secret(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|value| !value.is_empty())
}

fn is_env_name(name: &str) -> bool {
    let mut bytes = name.bytes();
    bytes
        .next()
        .is_some_and(|b| b.is_ascii_alphabetic() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// 122 random bits as 32 hex characters. The id is part of the public URL, so
/// it must not be guessable.
fn new_machine_id() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

fn public_url(relay_url: Option<&str>, machine_id: Option<&str>) -> Option<String> {
    Some(format!("{}{FORWARD_PREFIX}/{}", relay_url?, machine_id?))
}

/// Accepts `http`, `https`, `ws` or `wss` and returns the `http(s)` form with
/// no trailing slash, query or fragment. A path prefix is kept, for relays
/// served under a sub-path of a reverse proxy.
fn normalise_relay_url(input: &str) -> Result<String> {
    let invalid = |why: &str| Error::Invalid(format!("relay URL {why}"));
    let mut url = url::Url::parse(input.trim()).map_err(|_| invalid("is not a valid URL"))?;
    let scheme = match url.scheme() {
        "http" | "ws" => "http",
        "https" | "wss" => "https",
        _ => {
            return Err(invalid(
                "must start with https://, http://, wss:// or ws://",
            ))
        }
    };
    if url.host_str().is_none_or(str::is_empty) {
        return Err(invalid("has no host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid("must not contain a username or password"));
    }
    url.set_query(None);
    url.set_fragment(None);
    // `ws` and `http` are both "special" schemes, so this cannot fail.
    let rest = &url.as_str()[url.scheme().len()..];
    Ok(format!("{scheme}{}", rest.trim_end_matches('/')))
}

fn normalise_local_url(input: &str) -> Result<String> {
    let invalid = |why: &str| Error::Invalid(format!("local daemon URL {why}"));
    let url = url::Url::parse(input.trim()).map_err(|_| invalid("is not a valid URL"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err(invalid("must start with http:// or https://"));
    }
    if url.host_str().is_none_or(str::is_empty) {
        return Err(invalid("has no host"));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(invalid("must not contain a username or password"));
    }
    if url.path() != "/" || url.query().is_some() || url.fragment().is_some() {
        return Err(invalid("must be just scheme, host and port"));
    }
    Ok(url.as_str().trim_end_matches('/').to_string())
}

fn is_loopback_host(url: &url::Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(name)) => name == "localhost" || name.ends_with(".localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// True for plain HTTP to another machine.
fn is_insecure(relay_url: &str) -> bool {
    url::Url::parse(relay_url).is_ok_and(|url| url.scheme() == "http" && !is_loopback_host(&url))
}

/// A `reqwest` client for talking to `url`. Loopback addresses never go
/// through a system proxy.
pub(crate) fn http_client(url: &str, http1_only: bool) -> Result<reqwest::Client> {
    let mut builder = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(10))
        // Redirects are passed back to the caller, not followed on its behalf.
        .redirect(reqwest::redirect::Policy::none());
    if http1_only {
        builder = builder.http1_only();
    }
    if url::Url::parse(url).is_ok_and(|url| is_loopback_host(&url)) {
        builder = builder.no_proxy();
    }
    builder.build().map_err(Error::other)
}

/// Makes sure the local daemon is reachable and rejects a request that has no
/// token. `workspaced` always has one, but an older version on loopback may not,
/// and connecting that would hand it to anyone who learned the URL.
async fn probe_local_daemon(local_url: &str) -> Result<()> {
    let client = http_client(local_url, false)?;
    let response = client
        .get(format!("{local_url}{PROBE_PATH}"))
        .timeout(Duration::from_secs(5))
        .send()
        .await
        .map_err(|_| {
            Error::OwnAddress(format!(
                "the daemon could not reach itself at {local_url}. Give the address it \
                 listens on, as its own machine sees it (local_url)"
            ))
        })?;
    match response.status().as_u16() {
        401 => Ok(()),
        200..=299 => Err(Error::Invalid(format!(
            "the daemon at {local_url} answers without a token, so connecting it to a relay \
             would expose it to anyone who learns its URL. Start the daemon with a token first."
        ))),
        status => Err(Error::OwnAddress(format!(
            "the daemon found something else at {local_url} (it answered {status} to a status \
             check). Give the address the daemon listens on, as its own machine sees it (local_url)"
        ))),
    }
}

pub(crate) fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use futures_util::{SinkExt, StreamExt};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio_tungstenite::tungstenite::Message;

    use super::*;
    use crate::EventBus;

    /// Refuses connections: a low port, so the system never gives it to
    /// anything that asks for a free one.
    ///
    /// Not a port that was bound and let go: a program that another test
    /// starts at that moment can inherit the listening socket and keep it
    /// open. Nor one that is bound without listening: macOS leaves a
    /// connection to that waiting instead of refusing it.
    pub(super) const NOTHING_LISTENS_HERE: &str = "127.0.0.1:1";

    fn service() -> (Service, tempfile::TempDir) {
        let tmp = tempfile::tempdir().unwrap();
        let ctx = Context {
            events: EventBus::new(),
            data_dir: tmp.path().to_path_buf(),
        };
        (Service::new(ctx), tmp)
    }

    #[test]
    fn relay_urls_are_normalised_to_http_form() {
        let cases = [
            ("https://relay.example.com/", "https://relay.example.com"),
            ("wss://relay.example.com", "https://relay.example.com"),
            ("ws://127.0.0.1:7434", "http://127.0.0.1:7434"),
            (" http://127.0.0.1:7434/// ", "http://127.0.0.1:7434"),
            (
                "https://example.com/relay/?x=1#y",
                "https://example.com/relay",
            ),
        ];
        for (input, expected) in cases {
            assert_eq!(normalise_relay_url(input).unwrap(), expected, "{input}");
        }
    }

    #[test]
    fn bad_relay_urls_are_rejected() {
        for bad in [
            "",
            "relay.example.com",
            "ftp://relay.example.com",
            "file:///etc/passwd",
            "https://user:pw@relay.example.com",
        ] {
            assert!(
                matches!(normalise_relay_url(bad), Err(Error::Invalid(_))),
                "{bad:?} should be rejected"
            );
        }
    }

    #[test]
    fn local_urls_must_be_a_bare_origin() {
        assert_eq!(
            normalise_local_url("http://127.0.0.1:7433/").unwrap(),
            "http://127.0.0.1:7433"
        );
        for bad in [
            "127.0.0.1:7433",
            "ws://127.0.0.1:7433",
            "http://127.0.0.1:7433/api",
            "http://127.0.0.1:7433/?x=1",
            "http://u:p@127.0.0.1:7433",
        ] {
            assert!(normalise_local_url(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn plain_http_is_insecure_only_off_this_machine() {
        assert!(is_insecure("http://relay.example.com"));
        assert!(is_insecure("http://100.64.0.2:7434"));
        assert!(!is_insecure("http://127.0.0.1:7434"));
        assert!(!is_insecure("http://localhost:7434"));
        assert!(!is_insecure("http://[::1]:7434"));
        assert!(!is_insecure("https://relay.example.com"));
    }

    #[test]
    fn generated_machine_ids_are_valid_and_differ() {
        let (a, b) = (new_machine_id(), new_machine_id());
        assert!(is_valid_machine_id(&a));
        assert_ne!(a, b);
    }

    #[test]
    fn env_names_are_validated() {
        assert!(is_env_name("WORKSPACE_RELAY_SECRET"));
        assert!(is_env_name("_x1"));
        assert!(!is_env_name(""));
        assert!(!is_env_name("1X"));
        assert!(!is_env_name("A B"));
        assert!(!is_env_name("A=B"));
    }

    #[tokio::test]
    async fn a_fresh_service_is_disconnected_with_nothing_configured() {
        let (service, _tmp) = service();
        let status = service.status();
        assert_eq!(status.state, RelayState::Disconnected);
        assert_eq!(status.relay_url, None);
        assert_eq!(status.public_url, None);
        assert!(!status.has_secret);
    }

    #[tokio::test]
    async fn connect_needs_a_relay_url_and_valid_inputs() {
        let (service, _tmp) = service();
        let local = "http://127.0.0.1:9";

        let error = service
            .connect(ConnectRequest::default(), local)
            .await
            .unwrap_err();
        assert!(error.to_string().contains("relay_url is required"));

        let bad_id = ConnectRequest {
            relay_url: Some("http://127.0.0.1:9".into()),
            machine_id: Some("short".into()),
            ..Default::default()
        };
        assert!(matches!(
            service.connect(bad_id, local).await,
            Err(Error::Invalid(_))
        ));

        let bad_env = ConnectRequest {
            relay_url: Some("http://127.0.0.1:9".into()),
            secret_env: Some("NOT A NAME".into()),
            ..Default::default()
        };
        assert!(matches!(
            service.connect(bad_env, local).await,
            Err(Error::Invalid(_))
        ));

        let unset_env = ConnectRequest {
            relay_url: Some("http://127.0.0.1:9".into()),
            secret_env: Some("WORKSPACE_TEST_RELAY_SECRET_THAT_IS_NOT_SET".into()),
            ..Default::default()
        };
        let error = service.connect(unset_env, local).await.unwrap_err();
        assert!(error.to_string().contains("is not set"));

        // Nothing was saved or started by the failed attempts.
        assert_eq!(service.status().state, RelayState::Disconnected);
        assert_eq!(
            settings::load(&service.inner.ctx.data_dir),
            Settings::default()
        );
    }

    #[tokio::test]
    async fn connect_fails_when_the_local_daemon_is_unreachable() {
        let (service, _tmp) = service();
        let local = format!("http://{NOTHING_LISTENS_HERE}");

        let request = ConnectRequest {
            relay_url: Some("http://127.0.0.1:9".into()),
            ..Default::default()
        };
        let error = service.connect(request, &local).await.unwrap_err();
        assert!(matches!(error, Error::OwnAddress(_)), "{error}");
        assert!(error.to_string().contains(&local), "{error}");
        assert_eq!(service.status().state, RelayState::Disconnected);
    }

    #[tokio::test]
    async fn disconnect_when_not_connected_is_harmless() {
        let (service, _tmp) = service();
        assert_eq!(service.disconnect().state, RelayState::Disconnected);
    }

    /// Something that answers every request with `status` and nothing else.
    async fn answering(status: &'static str) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let _ = stream.read(&mut [0u8; 4096]).await;
                let answer =
                    format!("HTTP/1.1 {status}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n");
                let _ = stream.write_all(answer.as_bytes()).await;
            }
        });
        url
    }

    #[tokio::test]
    async fn connect_refuses_a_local_url_that_is_some_other_server() {
        let (service, _tmp) = service();
        let request = ConnectRequest {
            relay_url: Some("http://127.0.0.1:1".into()),
            ..Default::default()
        };
        let local = answering("404 Not Found").await;
        let error = service.connect(request, &local).await.unwrap_err();
        assert!(matches!(error, Error::OwnAddress(_)));
        let message = error.to_string();
        assert!(
            message.contains("(it answered 404"),
            "{message}"
        );
        assert_eq!(service.status().state, RelayState::Disconnected);
    }

    /// A link task on its way out must not overwrite what its successor, or a
    /// disconnect, has already reported.
    #[tokio::test]
    async fn a_replaced_link_can_no_longer_change_the_status() {
        let (service, _tmp) = service();
        let old = service.inner.generation.load(Ordering::SeqCst);
        service.disconnect();
        let mut events = service.inner.ctx.events.subscribe();

        service
            .inner
            .update(old, |status| status.state = RelayState::Connected);
        assert_eq!(service.status().state, RelayState::Disconnected);
        assert!(events.try_recv().is_err(), "nothing was published");
    }

    /// When the settings cannot be saved, `connect` fails and changes nothing:
    /// a link that is up stays up, and the status stays true.
    #[tokio::test]
    async fn a_connect_that_cannot_be_saved_leaves_the_current_link_alone() {
        let (service, tmp) = service();
        let local = answering("401 Unauthorized").await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let request = ConnectRequest {
            relay_url: Some(format!("http://{}", listener.local_addr().unwrap())),
            ..Default::default()
        };
        service.connect(request.clone(), &local).await.unwrap();
        let (stream, _) = listener.accept().await.unwrap();
        let mut relay = tokio_tungstenite::accept_async(stream).await.unwrap();
        while service.status().state != RelayState::Connected {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }

        // A file where the settings directory should be.
        std::fs::remove_dir_all(tmp.path().join("relay")).unwrap();
        std::fs::write(tmp.path().join("relay"), "").unwrap();
        assert!(matches!(
            service.connect(request, &local).await,
            Err(Error::Io(_))
        ));

        assert_eq!(service.status().state, RelayState::Connected);
        // The link still answers, so it really is connected.
        relay
            .send(Message::Ping("still there?".into()))
            .await
            .unwrap();
        let answered = tokio::time::timeout(Duration::from_secs(10), async {
            while let Some(Ok(message)) = relay.next().await {
                if matches!(message, Message::Pong(_)) {
                    return true;
                }
            }
            false
        })
        .await
        .expect("an answer or an end in time");
        assert!(answered, "the link was dropped");
    }
}
