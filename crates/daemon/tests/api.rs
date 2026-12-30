//! Tests of the daemon's shared surface: health, authentication, events.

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

    let frame = tokio::time::timeout(std::time::Duration::from_secs(5), socket.next())
        .await
        .expect("an event within 5s")
        .unwrap()
        .unwrap();
    let event: Event = serde_json::from_str(frame.to_text().unwrap()).unwrap();
    assert_eq!(
        (event.topic.as_str(), event.kind.as_str()),
        ("agents", "finished")
    );
    assert_eq!(event.payload["id"], "a1");

    publisher.abort();
    server.abort();
}
