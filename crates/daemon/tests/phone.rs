//! Tests of `/api/network/phone`: reaching the daemon inside the desktop app.
//!
//! The VPN is made up. Its address for this machine is `::1`, so that nothing
//! leaves the loopback interface.

use std::ops::RangeInclusive;
use std::sync::atomic::{AtomicU16, Ordering};
use std::sync::Arc;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use workspace_core::network::{testing::FakeRunner, Service};
use workspace_core::Core;
use workspace_daemon::{phone::Phone, Access};
use workspace_protocol::network::PhoneAccess;

/// The token of this launch, which only the app's own windows have.
const LAUNCH: &str = "launch";

/// The desktop app's daemon.
struct App {
    url: String,
    runner: Arc<FakeRunner>,
}

const TAILSCALE: &str = "tailscale status --json";

fn vpn() -> FakeRunner {
    FakeRunner::new().ok(TAILSCALE, &vpn_is_up())
}

fn vpn_is_up() -> String {
    let status = json!({
        "BackendState": "Running",
        "Self": { "HostName": "here", "TailscaleIPs": ["::1"], "Online": true },
        "Peer": {},
    });
    status.to_string()
}

impl App {
    /// Starts it on `dir`, as a launch of the app does.
    async fn launch(dir: &tempfile::TempDir, runner: FakeRunner, ports: Ports) -> Self {
        let runner = Arc::new(runner);
        let mut core = Core::new(dir.path()).unwrap();
        core.network = Arc::new(Service::with_runner(core.ctx.clone(), runner.clone()));
        let core = Arc::new(core);
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let access = Access::embedded(
            LAUNCH.into(),
            Phone::start_with(core.clone(), ports, Duration::from_millis(100)),
        );
        tokio::spawn(workspace_daemon::serve_with(core, listener, access));
        Self { url, runner }
    }

    async fn switch(&self, on: bool) -> PhoneAccess {
        let body = json!({ "on": on });
        let (status, answer) = ask(
            "PUT",
            &self.url,
            "/api/network/phone",
            LAUNCH,
            &body.to_string(),
        )
        .await;
        assert_eq!(status, 200, "{answer}");
        serde_json::from_str(&answer).unwrap()
    }

    async fn status(&self) -> PhoneAccess {
        let (status, answer) = ask("GET", &self.url, "/api/network/phone", LAUNCH, "").await;
        assert_eq!(status, 200, "{answer}");
        serde_json::from_str(&answer).unwrap()
    }

    /// What a phone gets for a pairing code it was shown.
    async fn pair(&self, at: &str) -> String {
        let (status, made) = ask("POST", &self.url, "/api/pair", LAUNCH, "").await;
        assert_eq!(status, 200, "{made}");
        let made: Value = serde_json::from_str(&made).unwrap();
        let claim = json!({ "code": made["code"] }).to_string();
        let (status, token) = ask("POST", at, "/pair/claim", "", &claim).await;
        assert_eq!(status, 200, "{token}");
        let token: Value = serde_json::from_str(&token).unwrap();
        token["token"].as_str().unwrap().to_owned()
    }
}

type Ports = RangeInclusive<u16>;

/// A few free ports for one test. Not the real ones: a Workspace may be using
/// those on the machine that runs the tests. And below those that the system
/// gives out, which the tests beside this one get.
async fn ports() -> Ports {
    static NEXT: AtomicU16 = AtomicU16::new(0);
    let start = 20_000 + (std::process::id() % 1000) as u16 * 4;
    loop {
        let first = start + NEXT.fetch_add(4, Ordering::Relaxed);
        let ports = first..=first + 3;
        let mut free = true;
        for port in ports.clone() {
            for address in ["127.0.0.1", "::1"] {
                free &= TcpListener::bind((address, port)).await.is_ok();
            }
        }
        if free {
            return ports;
        }
    }
}

/// One request on a connection of its own: the status and the body.
async fn ask(method: &str, url: &str, path: &str, token: &str, body: &str) -> (u16, String) {
    let host = url.strip_prefix("http://").unwrap();
    let mut socket = TcpStream::connect(host).await.unwrap();
    let request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {host}\r\nAuthorization: Bearer {token}\r\n\
         Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    socket.write_all(request.as_bytes()).await.unwrap();
    let mut answer = String::new();
    socket.read_to_string(&mut answer).await.unwrap();
    let (head, body) = answer.split_once("\r\n\r\n").unwrap();
    let status = head.split(' ').nth(1).unwrap().parse().unwrap();
    (status, body.to_owned())
}

/// Whether anything listens there.
async fn answers(url: &str) -> bool {
    let host = url.strip_prefix("http://").unwrap();
    TcpStream::connect(host).await.is_ok()
}

fn local(port: u16) -> String {
    format!("http://127.0.0.1:{port}")
}

#[tokio::test]
async fn nothing_listens_until_it_is_switched_on() {
    let dir = tempfile::tempdir().unwrap();
    let ports = ports().await;
    let app = App::launch(&dir, vpn(), ports.clone()).await;
    assert_eq!(app.status().await, PhoneAccess::default());
    for port in ports {
        assert!(!answers(&local(port)).await, "{port}");
        assert!(!answers(&format!("http://[::1]:{port}")).await, "{port}");
    }
    // No token was made, no VPN asked, and there is nothing to pair for.
    assert!(!dir.path().join("daemon-token").exists());
    assert!(app.runner.calls.lock().unwrap().is_empty());
    let (status, _) = ask("POST", &app.url, "/api/pair", LAUNCH, "").await;
    assert_eq!(status, 400);
}

#[tokio::test]
async fn switched_on_it_answers_on_the_vpn_and_on_loopback() {
    let dir = tempfile::tempdir().unwrap();
    let ports = ports().await;
    let first = *ports.start();
    let app = App::launch(&dir, vpn(), ports).await;
    let on = app.switch(true).await;
    assert_eq!(
        on,
        PhoneAccess {
            on: true,
            port: Some(first),
            urls: vec![format!("http://[::1]:{first}")],
            local_url: Some(local(first)),
            problem: None,
        }
    );
    assert_eq!(app.status().await, on);
    for url in on.urls.iter().chain(&on.local_url) {
        assert_eq!(ask("GET", url, "/health", "", "").await.0, 200, "{url}");
    }

    let off = app.switch(false).await;
    assert_eq!(off, PhoneAccess::default());
    for url in on.urls.iter().chain(&on.local_url) {
        assert!(!answers(url).await, "{url}");
    }
    // And on again, where it was.
    assert_eq!(app.switch(true).await, on);
}

#[tokio::test]
async fn a_phone_pairs_for_a_token_that_works_and_the_apps_own_does_not() {
    let dir = tempfile::tempdir().unwrap();
    let app = App::launch(&dir, vpn(), ports().await).await;
    let url = app.switch(true).await.urls.remove(0);
    let token = app.pair(&url).await;
    assert_ne!(token, LAUNCH);

    let status = async |token: &str| ask("GET", &url, "/api/terminal", token, "").await.0;
    assert_eq!(status(&token).await, 200);
    assert_eq!(status(LAUNCH).await, 401);
    assert_eq!(status("wrong").await, 401);
    assert_eq!(status("").await, 401);

    // The switch is not for a phone, and the token is in no other answer.
    for (method, body) in [("GET", ""), ("PUT", r#"{"on":false}"#)] {
        let answer = ask(method, &url, "/api/network/phone", &token, body).await;
        assert_eq!(answer.0, 404, "{}", answer.1);
    }
    let shown = ask("GET", &app.url, "/api/network/phone", LAUNCH, "").await;
    assert!(!shown.1.contains(&token), "{}", shown.1);
}

#[tokio::test]
async fn a_code_ends_when_it_is_switched_off() {
    let dir = tempfile::tempdir().unwrap();
    let app = App::launch(&dir, vpn(), ports().await).await;
    app.switch(true).await;
    let (_, made) = ask("POST", &app.url, "/api/pair", LAUNCH, "").await;
    let made: Value = serde_json::from_str(&made).unwrap();
    app.switch(false).await;
    let url = app.switch(true).await.urls.remove(0);
    let claim = json!({ "code": made["code"] }).to_string();
    assert_eq!(ask("POST", &url, "/pair/claim", "", &claim).await.0, 403);
}

#[tokio::test]
async fn switching_off_ends_what_is_connected() {
    let dir = tempfile::tempdir().unwrap();
    let app = App::launch(&dir, vpn(), ports().await).await;
    let url = app.switch(true).await.urls.remove(0);
    let token = app.pair(&url).await;

    let host = url.strip_prefix("http://").unwrap();
    let (mut events, _) =
        tokio_tungstenite::connect_async(format!("ws://{host}/api/events?token={token}"))
            .await
            .unwrap();
    assert!(events.next().await.unwrap().is_ok());
    // One that asked something and is kept open, as browsers do.
    let mut idle = TcpStream::connect(host).await.unwrap();
    idle.write_all(b"GET /health HTTP/1.1\r\nHost: x\r\n\r\n")
        .await
        .unwrap();
    idle.read_exact(&mut [0; 12]).await.unwrap();

    app.switch(false).await;
    let ended = async {
        while let Some(Ok(_)) = events.next().await {}
        let _ = idle.read_to_end(&mut Vec::new()).await;
    };
    // Less than the time between two heartbeats, at which a dead one is noticed.
    tokio::time::timeout(Duration::from_secs(2), ended)
        .await
        .expect("still connected");
    // The app's own windows stay.
    assert!(!app.status().await.on);
}

#[tokio::test]
async fn the_next_launch_has_the_same_port_and_token() {
    let dir = tempfile::tempdir().unwrap();
    let ports = ports().await;
    let (first, second) = (*ports.start(), *ports.start() + 1);
    // The first port is taken, so the one to remember is not the usual one.
    let other = TcpListener::bind(("127.0.0.1", first)).await.unwrap();
    let app = App::launch(&dir, vpn(), ports.clone()).await;
    let on = app.switch(true).await;
    assert_eq!(on.port, Some(second));
    let token = app.pair(&on.urls[0]).await;
    drop(other);
    // Ends what listens, and leaves the files as a quit would.
    let file = dir.path().join("phone-access.json");
    let saved = std::fs::read(&file).unwrap();
    app.switch(false).await;
    std::fs::write(&file, saved).unwrap();

    let app = App::launch(&dir, vpn(), ports.clone()).await;
    let again = async {
        while app.status().await.urls.is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    };
    tokio::time::timeout(Duration::from_secs(10), again)
        .await
        .expect("on again without being asked");
    assert_eq!(app.status().await, on);
    let status = ask("GET", &on.urls[0], "/api/terminal", &token, "").await.0;
    assert_eq!(status, 200);

    // Off is remembered too.
    app.switch(false).await;
    let app = App::launch(&dir, vpn(), ports).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(app.status().await, PhoneAccess::default());
}

#[cfg(unix)]
#[tokio::test]
async fn only_the_user_can_read_the_token() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let app = App::launch(&dir, vpn(), ports().await).await;
    app.switch(true).await;
    let file = std::fs::metadata(dir.path().join("daemon-token")).unwrap();
    assert_eq!(file.permissions().mode() & 0o777, 0o600);
}

/// `workspaced --host` with the VPN address takes the port there only.
#[tokio::test]
async fn a_port_that_is_taken_on_one_address_is_used_on_none() {
    let dir = tempfile::tempdir().unwrap();
    let ports = ports().await;
    let first = *ports.start();
    let _other = TcpListener::bind(("::1", first)).await.unwrap();
    let app = App::launch(&dir, vpn(), ports).await;
    let on = app.switch(true).await;
    assert_eq!(on.local_url, Some(local(first + 1)));
    assert_eq!(on.urls, [format!("http://[::1]:{}", first + 1)]);
    assert_eq!(on.problem, None);
}

#[tokio::test]
async fn with_every_port_taken_the_app_runs_and_says_so() {
    let dir = tempfile::tempdir().unwrap();
    let ports = ports().await;
    let first = *ports.start();
    let other = TcpListener::bind(("127.0.0.1", first)).await.unwrap();
    let app = App::launch(&dir, vpn(), first..=first).await;
    let on = app.switch(true).await;
    assert!(on.on);
    assert_eq!((on.port, on.urls.len()), (None, 0));
    let problem = on.problem.unwrap();
    assert!(problem.contains(&first.to_string()), "{problem}");
    drop(other);
    assert_eq!(app.switch(true).await.port, Some(first), "tried again");
}

#[tokio::test]
async fn without_a_vpn_only_this_machine_can_connect() {
    let dir = tempfile::tempdir().unwrap();
    let app = App::launch(&dir, FakeRunner::new(), ports().await).await;
    let on = app.switch(true).await;
    assert!(on.on && on.urls.is_empty() && on.local_url.is_some());
    assert_eq!(on.problem, None);
}

/// Nobody touches the switch: it looks again by itself.
#[tokio::test]
async fn a_vpn_that_comes_up_or_changes_its_address_later_is_noticed() {
    let dir = tempfile::tempdir().unwrap();
    let app = App::launch(&dir, FakeRunner::new(), ports().await).await;
    let before = app.switch(true).await;
    assert!(before.urls.is_empty());

    let until = async |wanted: usize| {
        let seen = async {
            while app.status().await.urls.len() != wanted {
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        };
        // What a VPN answered is reused for 3 seconds.
        tokio::time::timeout(Duration::from_secs(10), seen)
            .await
            .unwrap_or_else(|_| panic!("not at {wanted} addresses"));
        app.status().await
    };
    app.runner.now(TAILSCALE, &vpn_is_up());
    let up = until(1).await;
    assert_eq!((up.port, &up.local_url), (before.port, &before.local_url));
    assert!(answers(&up.urls[0]).await);

    // 192.0.2.1 is kept for examples: this machine does not have it.
    let moved = vpn_is_up().replace("::1", "192.0.2.1");
    app.runner.now(TAILSCALE, &moved);
    let after = until(0).await;
    assert!(!answers(&up.urls[0]).await);
    assert!(after.problem.unwrap().contains("192.0.2.1"));
}

#[tokio::test]
async fn workspaced_does_not_offer_it() {
    let dir = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(dir.path()).unwrap());
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(workspace_daemon::serve(core, listener, Some("t".into())));
    for (method, body) in [("GET", ""), ("PUT", r#"{"on":true}"#)] {
        let answer = ask(method, &url, "/api/network/phone", "t", body).await;
        assert_eq!(answer.0, 404, "{}", answer.1);
    }
    assert!(!dir.path().join("phone-access.json").exists());
}
