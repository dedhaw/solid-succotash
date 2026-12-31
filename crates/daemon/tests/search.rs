//! Route tests for `/api/search`, driving the real router against a temp directory.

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

struct Harness {
    app: Router,
    root: std::path::PathBuf,
    _data: tempfile::TempDir,
    _tree: tempfile::TempDir,
}

fn harness() -> Harness {
    let data = tempfile::tempdir().unwrap();
    let tree = tempfile::tempdir().unwrap();
    let root = tree.path().join("worktree");
    std::fs::create_dir_all(root.join("src")).unwrap();
    std::fs::create_dir_all(root.join(".git")).unwrap();
    std::fs::write(root.join(".gitignore"), "dist/\n").unwrap();
    std::fs::create_dir_all(root.join("dist")).unwrap();
    std::fs::write(root.join("dist/out.js"), "greet()\n").unwrap();
    std::fs::write(
        root.join("src/main.rs"),
        "fn main() {\n    greet();\n}\n\nfn Greet2() {}\n",
    )
    .unwrap();
    std::fs::write(root.join("README.md"), "# Greeter\n").unwrap();
    std::fs::write(root.join("blob.bin"), b"greet\0").unwrap();
    let core = Arc::new(Core::new(data.path()).unwrap());
    Harness {
        app: workspace_daemon::app(core, None),
        root,
        _data: data,
        _tree: tree,
    }
}

impl Harness {
    fn root(&self) -> &str {
        self.root.to_str().unwrap()
    }

    /// `GET /api/search`; `query` values are percent-encoded.
    async fn search(&self, query: &[(&str, &str)]) -> (StatusCode, Value) {
        let mut uri = "/api/search".to_string();
        for (index, (key, value)) in query.iter().enumerate() {
            uri.push(if index == 0 { '?' } else { '&' });
            uri.push_str(key);
            uri.push('=');
            uri.push_str(&encode(value));
        }
        let response = self
            .app
            .clone()
            .oneshot(Request::get(uri).body(Body::empty()).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let value = serde_json::from_slice(&bytes)
            .unwrap_or_else(|_| panic!("non-JSON body: {}", String::from_utf8_lossy(&bytes)));
        (status, value)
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

#[tokio::test]
async fn search_returns_matching_lines() {
    let h = harness();
    let (status, body) = h.search(&[("root", h.root()), ("q", "greet")]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    // Not the ignored dist/out.js, and not the binary file.
    assert_eq!(
        body,
        json!({
            "matches": [
                { "path": "README.md", "line": 1, "column": 3, "text": "# Greeter" },
                { "path": "src/main.rs", "line": 2, "column": 5, "text": "greet();" },
                { "path": "src/main.rs", "line": 5, "column": 4, "text": "fn Greet2() {}" },
            ],
            "truncated": false,
        })
    );
}

#[tokio::test]
async fn case_and_regex_flags_are_read_from_the_query() {
    let h = harness();
    let (status, body) = h
        .search(&[("root", h.root()), ("q", "Greet"), ("case", "true")])
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let lines: Vec<_> = body["matches"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| (m["path"].as_str().unwrap(), m["line"].as_u64().unwrap()))
        .collect();
    assert_eq!(lines, vec![("README.md", 1), ("src/main.rs", 5)]);

    let (status, body) = h
        .search(&[
            ("root", h.root()),
            ("q", r"greet\d"),
            ("regex", "true"),
            ("case", "false"),
        ])
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["matches"].as_array().unwrap().len(), 1);
    assert_eq!(body["matches"][0]["line"], 5);

    // No query text is an empty answer, not an error.
    let (status, body) = h.search(&[("root", h.root())]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body, json!({ "matches": [], "truncated": false }));
}

#[tokio::test]
async fn the_cap_is_reported_as_truncated() {
    let h = harness();
    let cap = workspace_core::search::MAX_MATCHES;
    std::fs::write(h.root.join("many.txt"), "zebra\n".repeat(cap + 5)).unwrap();
    let (status, body) = h.search(&[("root", h.root()), ("q", "zebra")]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["matches"].as_array().unwrap().len(), cap);
    assert_eq!(body["truncated"], true);
}

/// Query parameters, then the expected status, error code and message fragment.
type Case<'a> = (Vec<(&'a str, &'a str)>, StatusCode, &'a str, &'a str);

#[tokio::test]
async fn errors_are_json_with_invalid_or_not_found_codes() {
    let h = harness();
    let missing = format!("{}/nope", h.root());
    let cases: Vec<Case> = vec![
        (
            vec![("root", h.root()), ("q", "a("), ("regex", "true")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "not a valid regular expression",
        ),
        (
            vec![("root", "relative/root"), ("q", "a")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "absolute",
        ),
        (
            vec![("root", &missing), ("q", "a")],
            StatusCode::NOT_FOUND,
            "not_found",
            "does not exist",
        ),
        // A missing or malformed parameter is still a JSON error.
        (vec![("q", "a")], StatusCode::BAD_REQUEST, "invalid", "root"),
        (
            vec![("root", h.root()), ("q", "a"), ("regex", "maybe")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "regex",
        ),
    ];
    for (query, status, code, fragment) in cases {
        let (got, body) = h.search(&query).await;
        assert_eq!(got, status, "{query:?}: {body}");
        assert_eq!(body["code"], code, "{query:?}");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains(fragment), "{query:?}: {message}");
        // Shown to the user as it is, so no generic prefix.
        assert!(!message.starts_with("invalid request"), "{message}");
        assert!(!message.starts_with("not found"), "{message}");
    }
}

#[tokio::test]
async fn search_requires_the_token() {
    let h = harness();
    let data = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(data.path()).unwrap());
    let app = workspace_daemon::app(core, Some("secret".into()));
    let uri = format!("/api/search?root={}&q=greet", encode(h.root()));
    let response = app
        .oneshot(Request::get(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}
