//! Route tests for `/api/models`. Backends are tiny shell scripts in a temp
//! directory: no real model and no network.

use std::path::Path;
use std::sync::Arc;

use axum::{
    body::Body,
    http::{Request, StatusCode},
    Router,
};
use http_body_util::BodyExt;
use serde_json::{json, Value};
use tower::ServiceExt;
use workspace_core::Core;

fn app() -> (Router, tempfile::TempDir) {
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(tmp.path().join("data")).unwrap());
    (workspace_daemon::app(core, None), tmp)
}

async fn send(app: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response = app.clone().oneshot(request).await.unwrap();
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| panic!("a JSON body, got {:?}", String::from_utf8_lossy(&bytes)));
    (status, body)
}

fn json_request(method: &str, uri: &str, body: Value) -> Request<Body> {
    Request::builder()
        .method(method)
        .uri(uri)
        .header("content-type", "application/json")
        .body(Body::from(body.to_string()))
        .unwrap()
}

fn audio_request(uri: &str, content_type: &str, audio: Vec<u8>) -> Request<Body> {
    Request::post(uri)
        .header("content-type", content_type)
        .body(Body::from(audio))
        .unwrap()
}

/// A config whose one backend runs `script` with the audio path and language.
fn config_running(dir: &Path, script: &str) -> Value {
    let path = dir.join("backend.sh");
    std::fs::write(&path, script).unwrap();
    json!({
        "speech_to_text": {
            "selected": "script",
            "backends": [{
                "name": "script",
                "kind": "command",
                "program": "/bin/sh",
                "args": [path.to_string_lossy(), "{input}", "{language}"],
                "timeout_secs": 20
            }]
        }
    })
}

#[tokio::test]
async fn config_starts_empty_and_can_be_replaced() {
    let (app, tmp) = app();
    let get = || {
        Request::get("/api/models/config")
            .body(Body::empty())
            .unwrap()
    };

    let (status, body) = send(&app, get()).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, json!({ "speech_to_text": { "backends": [] } }));

    let config = json!({
        "speech_to_text": {
            "selected": "server",
            "backends": [
                { "name": "server", "kind": "http", "base_url": "http://127.0.0.1:8000/v1",
                  "model": "small", "api_key_env": "LOCALAI_API_KEY" }
            ]
        }
    });
    let (status, body) = send(
        &app,
        json_request("PUT", "/api/models/config", config.clone()),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, config);

    let (_, body) = send(&app, get()).await;
    assert_eq!(body, config);
    assert!(tmp.path().join("data/models/config.toml").is_file());
}

#[tokio::test]
async fn an_invalid_config_is_refused_and_the_old_one_kept() {
    let (app, tmp) = app();
    let good = config_running(tmp.path(), "echo ok");
    send(
        &app,
        json_request("PUT", "/api/models/config", good.clone()),
    )
    .await;

    let bad = json!({
        "speech_to_text": {
            "selected": "nope",
            "backends": [{ "name": "a", "kind": "command", "program": "x", "args": ["{input}"] }]
        }
    });
    let (status, body) = send(&app, json_request("PUT", "/api/models/config", bad)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");
    assert!(body["message"].as_str().unwrap().contains("does not exist"));

    let get = Request::get("/api/models/config")
        .body(Body::empty())
        .unwrap();
    assert_eq!(send(&app, get).await.1, good);
}

/// A body the routes cannot parse gets the same `{ code, message }` answer as
/// every other error, not axum's plain text (which `send` would panic on).
#[tokio::test]
async fn malformed_bodies_are_refused_in_the_usual_error_shape() {
    let (app, _tmp) = app();
    let raw = |method: &str, uri: &str, body: &'static str| {
        Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json")
            .body(Body::from(body))
            .unwrap()
    };

    // Not JSON at all.
    let (status, body) = send(&app, raw("PUT", "/api/models/config", "nope")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");
    assert!(!body["message"].as_str().unwrap().is_empty());

    // JSON of the wrong shape: a command backend without its program.
    let no_program = json!({
        "speech_to_text": {
            "backends": [{ "name": "a", "kind": "command", "args": ["{input}"] }]
        }
    });
    let (status, body) = send(&app, json_request("PUT", "/api/models/config", no_program)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");
    assert!(body["message"].as_str().unwrap().contains("program"));

    // Nothing was saved.
    let get = Request::get("/api/models/config")
        .body(Body::empty())
        .unwrap();
    assert_eq!(
        send(&app, get).await.1["speech_to_text"]["backends"],
        json!([])
    );

    let (status, body) = send(&app, raw("POST", "/api/models/test", "")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");

    let (status, body) = send(&app, raw("POST", "/api/models/test", r#"{"task":"sing"}"#)).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");

    // No content type at all.
    let bare = Request::post("/api/models/test")
        .body(Body::from(r#"{"task":"speech_to_text"}"#))
        .unwrap();
    let (status, body) = send(&app, bare).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");
}

#[tokio::test]
async fn transcribe_runs_the_selected_backend_on_the_raw_body() {
    let (app, tmp) = app();
    let script = r#"printf 'heard %s in %s' "$(cat "$1")" "$2""#;
    let config = config_running(tmp.path(), script);
    send(&app, json_request("PUT", "/api/models/config", config)).await;

    let request = audio_request(
        "/api/models/transcribe?language=fr",
        "audio/webm;codecs=opus",
        b"bonjour".to_vec(),
    );
    let (status, body) = send(&app, request).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["text"], "heard bonjour in fr");
    assert_eq!(body["backend"], "script");
    assert!(body["duration_ms"].is_u64());
}

#[tokio::test]
async fn transcribe_failures_have_distinct_codes() {
    let (app, tmp) = app();
    let audio =
        |content_type: &str| audio_request("/api/models/transcribe", content_type, b"abc".to_vec());

    // Nothing configured yet.
    let (status, body) = send(&app, audio("audio/wav")).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "not_configured");

    let config = config_running(tmp.path(), "echo 'cannot load model' >&2; exit 1");
    send(&app, json_request("PUT", "/api/models/config", config)).await;

    let (status, body) = send(&app, audio("audio/wav")).await;
    assert_eq!(status, StatusCode::BAD_GATEWAY);
    assert_eq!(body["code"], "backend_failed");
    assert_eq!(
        body["message"],
        "the command ended with exit code 1: cannot load model"
    );

    // No content type, an empty body, a language that could pass for an option.
    let no_type = Request::post("/api/models/transcribe")
        .body(Body::from("abc"))
        .unwrap();
    let (status, body) = send(&app, no_type).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");

    let empty = audio_request("/api/models/transcribe", "audio/wav", Vec::new());
    assert_eq!(send(&app, empty).await.0, StatusCode::BAD_REQUEST);

    let option = audio_request(
        "/api/models/transcribe?language=--help",
        "audio/wav",
        b"abc".to_vec(),
    );
    assert_eq!(send(&app, option).await.0, StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn transcribe_refuses_audio_over_the_size_limit() {
    let (app, tmp) = app();
    let config = config_running(tmp.path(), "echo should-not-run");
    send(&app, json_request("PUT", "/api/models/config", config)).await;

    let oversized = vec![0u8; workspace_core::models::MAX_AUDIO_BYTES + 1];
    let request = audio_request("/api/models/transcribe", "audio/wav", oversized);
    let (status, body) = send(&app, request).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body["code"], "too_large");
}

#[tokio::test]
async fn test_reports_success_and_failure_without_failing_the_request() {
    let (app, tmp) = app();
    let config = config_running(tmp.path(), r#"wc -c < "$1" | tr -d ' '"#);
    send(&app, json_request("PUT", "/api/models/config", config)).await;

    let test = |body: Value| json_request("POST", "/api/models/test", body);

    let (status, body) = send(&app, test(json!({ "task": "speech_to_text" }))).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], true);
    assert_eq!(body["backend"], "script");
    // The built-in sample: half a second of 16 kHz mono WAV.
    assert_eq!(body["output"], "16044");

    let (status, body) = send(
        &app,
        test(json!({ "task": "speech_to_text", "backend": "missing" })),
    )
    .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "not_found");

    let broken = config_running(tmp.path(), "exit 7");
    send(&app, json_request("PUT", "/api/models/config", broken)).await;
    let (status, body) = send(
        &app,
        test(json!({ "task": "speech_to_text", "backend": "script" })),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["ok"], false);
    assert_eq!(body["error"], "the command ended with exit code 7");
}

#[tokio::test]
async fn models_routes_require_the_token() {
    let tmp = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(tmp.path()).unwrap());
    let app = workspace_daemon::app(core, Some("secret".into()));
    let (status, _) = send(
        &app,
        Request::get("/api/models/config")
            .body(Body::empty())
            .unwrap(),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let (status, _) = send(
        &app,
        audio_request("/api/models/transcribe", "audio/wav", b"abc".to_vec()),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
}
