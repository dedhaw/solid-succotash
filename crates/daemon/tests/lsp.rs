//! Tests of `/api/lsp`, the WebSocket included, with a script in the
//! repository's `node_modules/.bin` standing in for a language server.

#![cfg(unix)]

use std::net::SocketAddr;
use std::os::unix::fs::PermissionsExt;
use std::path::Path;
use std::process::Command;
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
use tokio::time::timeout;
use tokio_tungstenite::{connect_async, tungstenite::Error as WsError, tungstenite::Message};
use tower::ServiceExt;
use workspace_core::Core;

const TOKEN: &str = "secret";
const PATIENCE: Duration = Duration::from_secs(20);

/// Runs git for test setup, ignoring the user's and the system's git config.
fn git(dir: &Path, args: &[&str]) {
    let output = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env_remove("GIT_INDEX_FILE")
        .output()
        .expect("git runs");
    assert!(output.status.success(), "git {args:?} failed");
}

struct Daemon {
    app: Router,
    addr: SocketAddr,
    /// A registered repository whose TypeScript server sends back what it is sent.
    repo: String,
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
    let root = tmp.path().canonicalize().unwrap();
    let repo = root.join("repo");
    let bin = repo.join("node_modules/.bin");
    std::fs::create_dir_all(&bin).unwrap();
    git(&repo, &["init", "--quiet", "--initial-branch=main"]);
    let program = bin.join("typescript-language-server");
    std::fs::write(&program, "#!/bin/sh\nexec cat\n").unwrap();
    std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();

    let core = Arc::new(Core::new(root.join("data")).unwrap());
    let repo = repo.to_str().unwrap().to_string();
    core.worktrees.add_repo(&repo).await.unwrap();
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
        repo,
        server,
        _tmp: tmp,
    }
}

fn encode(value: &str) -> String {
    value
        .bytes()
        .map(|byte| match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (byte as char).to_string()
            }
            other => format!("%{other:02X}"),
        })
        .collect()
}

impl Daemon {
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
        (
            status,
            serde_json::from_slice(&bytes).unwrap_or(Value::Null),
        )
    }

    async fn servers(&self) -> Value {
        let uri = format!("/api/lsp/servers?root={}", encode(&self.repo));
        let (status, body) = self.call("GET", &uri, None).await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }

    async fn approve(&self, approved: bool) -> (StatusCode, Value) {
        let body = json!({ "root": self.repo, "approved": approved });
        self.call("POST", "/api/lsp/approve", Some(body)).await
    }

    fn ws_url(&self, server: &str, token: &str) -> String {
        let root = encode(&self.repo);
        format!(
            "ws://{}/api/lsp/ws?root={root}&server={server}&token={token}",
            self.addr
        )
    }

    /// The status a connection is refused with.
    async fn refused(&self, server: &str, token: &str) -> StatusCode {
        match connect_async(self.ws_url(server, token)).await {
            Err(WsError::Http(response)) => response.status(),
            other => panic!("not refused: {:?}", other.map(|_| ())),
        }
    }
}

#[tokio::test]
async fn servers_are_listed_with_what_the_machine_has() {
    let daemon = daemon().await;
    let body = daemon.servers().await;
    assert_eq!(body["approved"], false);
    assert!(body["repo"].as_str().is_some_and(|id| !id.is_empty()));
    let servers = body["servers"].as_array().unwrap();
    let typescript = servers.iter().find(|s| s["id"] == "typescript").unwrap();
    assert_eq!(typescript["program"], "typescript-language-server");
    assert!(servers.iter().any(|s| s["id"] == "rust"));
    assert!(servers
        .iter()
        .all(|s| s["install"].as_str().is_some_and(|text| !text.is_empty())));

    for uri in ["/api/lsp/servers", "/api/lsp/servers?root=relative"] {
        let (status, body) = daemon.call("GET", uri, None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{uri}: {body}");
        assert_eq!(body["code"], "invalid");
    }
    let (status, body) = daemon.call("GET", "/api/lsp/servers?root=/", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    let (status, body) = daemon
        .call("POST", "/api/lsp/approve", Some(json!({ "root": "/" })))
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

#[tokio::test]
async fn a_socket_is_refused_until_the_repository_is_approved() {
    let daemon = daemon().await;
    assert_eq!(
        daemon.refused("typescript", TOKEN).await,
        StatusCode::FORBIDDEN
    );

    let (status, body) = daemon.approve(true).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["approved"], true);
    assert_eq!(daemon.servers().await["approved"], true);

    assert_eq!(
        daemon.refused("typescript", "wrong").await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(daemon.refused("cobol", TOKEN).await, StatusCode::NOT_FOUND);

    daemon.approve(false).await;
    assert_eq!(
        daemon.refused("typescript", TOKEN).await,
        StatusCode::FORBIDDEN
    );
}

#[tokio::test]
async fn messages_cross_the_socket_one_per_frame() {
    let daemon = daemon().await;
    daemon.approve(true).await;
    let (mut socket, _) = connect_async(daemon.ws_url("typescript", TOKEN))
        .await
        .unwrap();

    for message in [
        r#"{"jsonrpc":"2.0","id":1,"method":"initialize"}"#,
        r#"{"text":"é→"}"#,
    ] {
        socket.send(Message::Text(message.into())).await.unwrap();
        let frame = timeout(PATIENCE, socket.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert_eq!(frame, Message::Text(message.into()));
    }
}
