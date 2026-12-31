//! Tests of `/api/notify`.

use std::sync::Arc;
use std::time::Duration;

use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use workspace_core::Core;
use workspace_protocol::notify::{History, Notification, Settings, TerminalRule};
use workspace_protocol::ApiError;

struct Daemon {
    app: Router,
    core: Arc<Core>,
    _tmp: tempfile::TempDir,
}

fn daemon(token: Option<&str>) -> Daemon {
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(tmp.path()).unwrap());
    Daemon {
        app: workspace_daemon::app(core.clone(), token.map(str::to_string)),
        core,
        _tmp: tmp,
    }
}

impl Daemon {
    async fn send(&self, method: Method, uri: &str, body: Option<&str>) -> (StatusCode, Vec<u8>) {
        let mut request = Request::builder().method(method).uri(uri);
        if body.is_some() {
            request = request.header("content-type", "application/json");
        }
        let request = request
            .body(body.map_or_else(Body::empty, |b| Body::from(b.to_string())))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, bytes.to_vec())
    }

    async fn json<T: serde::de::DeserializeOwned>(
        &self,
        method: Method,
        uri: &str,
        body: Option<Value>,
    ) -> (StatusCode, T) {
        let text = body.map(|b| b.to_string());
        let (status, bytes) = self.send(method, uri, text.as_deref()).await;
        let parsed = serde_json::from_slice(&bytes).unwrap_or_else(|error| {
            panic!(
                "{uri}: {status}: {error}: {}",
                String::from_utf8_lossy(&bytes)
            )
        });
        (status, parsed)
    }

    async fn history(&self) -> History {
        let (status, history) = self.json(Method::GET, "/api/notify", None).await;
        assert_eq!(status, StatusCode::OK);
        history
    }
}

#[tokio::test]
async fn history_starts_empty() {
    let d = daemon(None);
    let history = d.history().await;
    assert!(history.notifications.is_empty());
    assert_eq!(history.unread, 0);
}

#[tokio::test]
async fn an_outside_caller_can_post_a_notification() {
    let d = daemon(None);
    let mut events = d.core.ctx.events.subscribe();

    let (status, created): (_, Notification) = d
        .json(
            Method::POST,
            "/api/notify",
            Some(json!({ "title": "Build finished", "body": "All green", "level": "success" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created.title, "Build finished");
    assert_eq!(created.source, "external");
    assert!(!created.read);

    // Connected clients hear about it with the contract payload.
    let event = events.recv().await.unwrap();
    assert_eq!(
        (event.topic.as_str(), event.kind.as_str()),
        ("notify", "notification")
    );
    assert_eq!(
        event.payload,
        json!({
            "id": created.id,
            "title": "Build finished",
            "body": "All green",
            "level": "success",
            "source": "external",
        })
    );

    let history = d.history().await;
    assert_eq!(history.unread, 1);
    assert_eq!(history.notifications, [created]);
}

#[tokio::test]
async fn a_posted_notification_needs_only_a_title() {
    let d = daemon(None);
    let (status, created): (_, Notification) = d
        .json(
            Method::POST,
            "/api/notify",
            Some(json!({ "title": "Done" })),
        )
        .await;
    assert_eq!(status, StatusCode::CREATED);
    assert_eq!(created.body, "");
    assert_eq!(serde_json::to_value(created.level).unwrap(), "info");
}

#[tokio::test]
async fn bad_posts_are_rejected_with_the_usual_error_shape() {
    let d = daemon(None);
    let long_title = "x".repeat(201);
    let long_body = "x".repeat(2001);
    let huge = "x".repeat(64 * 1024);
    let cases = [
        (json!({ "title": "" }).to_string(), StatusCode::BAD_REQUEST),
        (
            json!({ "title": "   \n" }).to_string(),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({ "title": long_title }).to_string(),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({ "title": "ok", "body": long_body }).to_string(),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({ "title": "ok", "level": "catastrophic" }).to_string(),
            StatusCode::BAD_REQUEST,
        ),
        (
            json!({ "body": "no title" }).to_string(),
            StatusCode::BAD_REQUEST,
        ),
        (json!({ "title": 7 }).to_string(), StatusCode::BAD_REQUEST),
        ("{ not json".to_string(), StatusCode::BAD_REQUEST),
        (
            json!({ "title": "ok", "body": huge }).to_string(),
            StatusCode::PAYLOAD_TOO_LARGE,
        ),
    ];
    for (body, expected) in cases {
        let (status, bytes) = d.send(Method::POST, "/api/notify", Some(&body)).await;
        let shown: String = body.chars().take(60).collect();
        assert_eq!(status, expected, "{shown}");
        let error: ApiError = serde_json::from_slice(&bytes)
            .unwrap_or_else(|e| panic!("{shown}: {e}: {}", String::from_utf8_lossy(&bytes)));
        assert_eq!(error.code, "invalid", "{shown}");
    }
    assert!(d.history().await.notifications.is_empty());
}

#[tokio::test]
async fn posting_requires_the_token() {
    let d = daemon(Some("secret"));
    let body = json!({ "title": "Done" }).to_string();
    let (status, _) = d.send(Method::POST, "/api/notify", Some(&body)).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = d
        .send(Method::POST, "/api/notify?token=secret", Some(&body))
        .await;
    assert_eq!(status, StatusCode::CREATED);
}

#[tokio::test]
async fn marking_read_and_clearing() {
    let d = daemon(None);
    let (_, first): (_, Notification) = d.json(Method::POST, "/api/notify/test", None).await;
    assert_eq!(first.source, "test");
    let (_, _second): (_, Notification) = d.json(Method::POST, "/api/notify/test", None).await;
    assert_eq!(d.history().await.unread, 2);

    let (status, read): (_, Notification) = d
        .json(
            Method::POST,
            &format!("/api/notify/{}/read", first.id),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert!(read.read);
    assert_eq!(d.history().await.unread, 1);

    let (status, error): (_, ApiError) = d.json(Method::POST, "/api/notify/nope/read", None).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(error.code, "not_found");

    let (status, marked): (_, Value) = d.json(Method::POST, "/api/notify/read", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(marked, json!({ "marked": 1 }));
    let history = d.history().await;
    assert_eq!(history.unread, 0);
    assert_eq!(history.notifications.len(), 2);

    let (status, bytes) = d.send(Method::DELETE, "/api/notify", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(bytes.is_empty());
    assert!(d.history().await.notifications.is_empty());
}

#[tokio::test]
async fn settings_can_be_read_and_partly_updated() {
    let d = daemon(None);
    let (status, settings): (_, Settings) = d.json(Method::GET, "/api/notify/settings", None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(settings, Settings::default());
    assert!(settings.agents);
    assert_eq!(settings.terminals, TerminalRule::Off);

    let (status, updated): (_, Settings) = d
        .json(
            Method::PATCH,
            "/api/notify/settings",
            Some(json!({ "terminals": "failures", "sound": false })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        updated,
        Settings {
            agents: true,
            terminals: TerminalRule::Failures,
            sound: false,
        }
    );
    let (_, again): (_, Settings) = d.json(Method::GET, "/api/notify/settings", None).await;
    assert_eq!(again, updated);

    let (status, error): (_, ApiError) = d
        .json(
            Method::PATCH,
            "/api/notify/settings",
            Some(json!({ "terminals": "sometimes" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(error.code, "invalid");
    let (_, unchanged): (_, Settings) = d.json(Method::GET, "/api/notify/settings", None).await;
    assert_eq!(unchanged, updated);
}

#[tokio::test]
async fn an_agent_finishing_reaches_the_history() {
    let d = daemon(None);
    let mut events = d.core.ctx.events.subscribe();
    d.core.ctx.events.publish(
        "agents",
        "finished",
        json!({ "id": "a1", "provider": "claude", "worktree": "/repos/app/feat", "exit_code": 0 }),
    );
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if events.recv().await.unwrap().topic == "notify" {
                break;
            }
        }
    })
    .await
    .expect("a notification within 5s");

    let history = d.history().await;
    assert_eq!(history.notifications.len(), 1);
    assert_eq!(history.notifications[0].title, "claude finished in feat");
    assert_eq!(history.notifications[0].source, "agents");
}

#[tokio::test]
async fn marking_read_and_clearing_tell_other_clients() {
    let d = daemon(None);
    let (_, first): (_, Notification) = d.json(Method::POST, "/api/notify/test", None).await;
    let (_, _second): (_, Notification) = d.json(Method::POST, "/api/notify/test", None).await;
    let mut events = d.core.ctx.events.subscribe();
    // What the routes published since the last look, as `(kind, payload)`.
    let mut published = move || {
        let mut seen = Vec::new();
        while let Ok(event) = events.try_recv() {
            assert_eq!(event.topic, "notify");
            seen.push((event.kind, event.payload));
        }
        seen
    };
    let history = |unread: u64| vec![("history".to_string(), json!({ "unread": unread }))];

    let uri = format!("/api/notify/{}/read", first.id);
    d.send(Method::POST, &uri, None).await;
    assert_eq!(published(), history(1));
    d.send(Method::POST, "/api/notify/read", None).await;
    assert_eq!(published(), history(0));
    d.send(Method::DELETE, "/api/notify", None).await;
    assert_eq!(published(), history(0));

    // Nothing left to change: nothing is published.
    d.send(Method::POST, "/api/notify/read", None).await;
    d.send(Method::DELETE, "/api/notify", None).await;
    assert_eq!(published(), vec![]);
}
