//! Route tests for `/api/fs`, driving the real router against a temp directory.

use std::sync::Arc;

use axum::{
    body::Body,
    http::{Method, Request, StatusCode},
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
    std::fs::write(root.join("src/main.rs"), "fn main() {}\n").unwrap();
    std::fs::write(root.join("README.md"), "# hi\n").unwrap();
    std::fs::write(tree.path().join("secret.txt"), "secret").unwrap();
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

    /// Sends a request; `query` values are percent-encoded.
    async fn call(
        &self,
        method: Method,
        path: &str,
        query: &[(&str, &str)],
        body: Option<Value>,
    ) -> (StatusCode, Value) {
        let mut uri = path.to_string();
        for (index, (key, value)) in query.iter().enumerate() {
            uri.push(if index == 0 { '?' } else { '&' });
            uri.push_str(key);
            uri.push('=');
            uri.push_str(&encode(value));
        }
        let mut request = Request::builder().method(method).uri(uri);
        let body = match body {
            Some(value) => {
                request = request.header("content-type", "application/json");
                Body::from(value.to_string())
            }
            None => Body::empty(),
        };
        let response = self
            .app
            .clone()
            .oneshot(request.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let value = if bytes.is_empty() {
            Value::Null
        } else {
            serde_json::from_slice(&bytes)
                .unwrap_or_else(|_| panic!("non-JSON body: {}", String::from_utf8_lossy(&bytes)))
        };
        (status, value)
    }

    async fn get(&self, path: &str, query: &[(&str, &str)]) -> (StatusCode, Value) {
        self.call(Method::GET, path, query, None).await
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
async fn tree_lists_a_directory_level() {
    let h = harness();
    let (status, body) = h.get("/api/fs/tree", &[("root", h.root())]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["path"], "");
    assert_eq!(
        body["entries"],
        json!([
            { "name": "src", "path": "src", "kind": "dir", "size": 0, "symlink": false },
            { "name": "README.md", "path": "README.md", "kind": "file", "size": 5, "symlink": false },
        ])
    );

    let (status, body) = h
        .get("/api/fs/tree", &[("root", h.root()), ("path", "src")])
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body["entries"][0]["path"], "src/main.rs");
}

#[tokio::test]
async fn files_lists_the_whole_worktree_without_ignored_files() {
    let h = harness();
    std::fs::create_dir_all(h.root.join(".git")).unwrap();
    std::fs::write(h.root.join(".git/HEAD"), "ref: refs/heads/main").unwrap();
    std::fs::write(h.root.join(".gitignore"), "target/\n").unwrap();
    std::fs::create_dir_all(h.root.join("target/debug")).unwrap();
    std::fs::write(h.root.join("target/debug/app"), "bin").unwrap();

    let (status, body) = h.get("/api/fs/files", &[("root", h.root())]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        body,
        json!({
            "files": [".gitignore", "README.md", "src/main.rs"],
            "truncated": false,
        })
    );
}

#[tokio::test]
async fn files_errors_are_json() {
    let h = harness();
    let (status, body) = h.get("/api/fs/files", &[]).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");

    let (status, body) = h.get("/api/fs/files", &[("root", "relative")]).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");

    let missing = h.root.join("missing");
    let (status, body) = h
        .get("/api/fs/files", &[("root", missing.to_str().unwrap())])
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "not_found");
}

#[tokio::test]
async fn read_then_write_round_trips_and_detects_conflicts() {
    let h = harness();
    let (status, file) = h
        .get(
            "/api/fs/file",
            &[("root", h.root()), ("path", "src/main.rs")],
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(file["content"], "fn main() {}\n");
    let opened = file["modified_ms"].as_u64().unwrap();

    let (status, stat) = h
        .call(
            Method::PUT,
            "/api/fs/file",
            &[],
            Some(json!({
                "root": h.root(),
                "path": "src/main.rs",
                "content": "fn main() { run() }\n",
                "expected_modified_ms": opened,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{stat}");
    assert_eq!(stat["size"], 20);
    assert_eq!(
        std::fs::read_to_string(h.root.join("src/main.rs")).unwrap(),
        "fn main() { run() }\n"
    );

    // A second save still presenting a time the file no longer has.
    let stale = stat["modified_ms"].as_u64().unwrap() + 5000;
    let (status, error) = h
        .call(
            Method::PUT,
            "/api/fs/file",
            &[],
            Some(json!({
                "root": h.root(),
                "path": "src/main.rs",
                "content": "lost",
                "expected_modified_ms": stale,
            })),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error["code"], "conflict");
    assert!(error["message"]
        .as_str()
        .unwrap()
        .contains("changed on disk"));
    assert_eq!(
        std::fs::read_to_string(h.root.join("src/main.rs")).unwrap(),
        "fn main() { run() }\n"
    );

    // Without an expectation the write goes through.
    let (status, _) = h
        .call(
            Method::PUT,
            "/api/fs/file",
            &[],
            Some(json!({ "root": h.root(), "path": "src/main.rs", "content": "forced" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(
        std::fs::read_to_string(h.root.join("src/main.rs")).unwrap(),
        "forced"
    );
}

/// Query parameters, then the expected status, error code and message fragment.
type Case<'a> = (Vec<(&'a str, &'a str)>, StatusCode, &'a str, &'a str);

#[tokio::test]
async fn errors_are_json_with_invalid_or_not_found_codes() {
    let h = harness();
    std::fs::write(h.root.join("blob.bin"), [1u8, 0, 2, 0]).unwrap();

    let cases: Vec<Case> = vec![
        (
            vec![("root", h.root()), ("path", "../secret.txt")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "..",
        ),
        (
            vec![("root", h.root()), ("path", "/etc/hosts")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "relative",
        ),
        (
            vec![("root", h.root()), ("path", "blob.bin")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "binary file",
        ),
        (
            vec![("root", h.root()), ("path", "nope.txt")],
            StatusCode::NOT_FOUND,
            "not_found",
            "nope.txt",
        ),
        (
            vec![("root", "relative/root"), ("path", "a")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "absolute",
        ),
        // A missing parameter is still a JSON error.
        (
            vec![("path", "README.md")],
            StatusCode::BAD_REQUEST,
            "invalid",
            "root",
        ),
    ];
    for (query, status, code, fragment) in cases {
        let (got, body) = h.get("/api/fs/file", &query).await;
        assert_eq!(got, status, "{query:?}: {body}");
        assert_eq!(body["code"], code, "{query:?}");
        let message = body["message"].as_str().unwrap();
        assert!(message.contains(fragment), "{query:?}: {message}");
        // Shown to the user as it is, so no generic prefix.
        assert!(!message.starts_with("invalid request"), "{message}");
        assert!(!message.starts_with("not found"), "{message}");
    }

    let (status, body) = h
        .call(
            Method::PUT,
            "/api/fs/file",
            &[],
            Some(json!({ "root": h.root(), "path": "../secret.txt", "content": "x" })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");
    assert_eq!(
        std::fs::read_to_string(h.root.parent().unwrap().join("secret.txt")).unwrap(),
        "secret"
    );

    let (status, body) = h
        .call(
            Method::PUT,
            "/api/fs/file",
            &[],
            Some(json!({ "root": h.root() })),
        )
        .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");
}

#[tokio::test]
async fn write_accepts_a_file_at_the_size_cap() {
    let h = harness();
    // Larger than axum's default 2 MB body limit, and full of characters that
    // JSON has to escape.
    let content = "\"\n".repeat(workspace_core::fs::MAX_FILE_BYTES as usize / 2);
    let (status, stat) = h
        .call(
            Method::PUT,
            "/api/fs/file",
            &[],
            Some(json!({ "root": h.root(), "path": "big.txt", "content": content })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{stat}");
    assert_eq!(stat["size"], workspace_core::fs::MAX_FILE_BYTES);
}

#[tokio::test]
async fn create_rename_and_delete() {
    let h = harness();
    let (status, entry) = h
        .call(
            Method::POST,
            "/api/fs/create",
            &[],
            Some(json!({ "root": h.root(), "path": "notes/todo.md", "kind": "file" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{entry}");
    assert_eq!(entry["path"], "notes/todo.md");

    let (status, entry) = h
        .call(
            Method::POST,
            "/api/fs/rename",
            &[],
            Some(json!({ "root": h.root(), "from": "notes/todo.md", "to": "notes/done.md" })),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{entry}");
    assert!(h.root.join("notes/done.md").is_file());

    let (status, _) = h
        .call(
            Method::DELETE,
            "/api/fs/file",
            &[("root", h.root()), ("path", "notes")],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert!(!h.root.join("notes").exists());

    let (status, body) = h
        .call(
            Method::DELETE,
            "/api/fs/file",
            &[("root", h.root()), ("path", "notes")],
            None,
        )
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(body["code"], "not_found");
}

#[tokio::test]
async fn fs_routes_require_the_token() {
    let h = harness();
    let data = tempfile::tempdir().unwrap();
    let core = Arc::new(Core::new(data.path()).unwrap());
    let app = workspace_daemon::app(core, Some("secret".into()));
    let uri = format!("/api/fs/tree?root={}", encode(h.root()));
    let response = app
        .oneshot(Request::get(uri).body(Body::empty()).unwrap())
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
}

impl Harness {
    /// Sends raw bytes, as the app does for a dropped file.
    async fn drop_file(&self, name: &str, bytes: Vec<u8>) -> (StatusCode, Value) {
        let request = Request::builder()
            .method(Method::POST)
            .uri(format!("/api/fs/drop?name={}", encode(name)))
            .header("content-type", "image/png")
            .body(Body::from(bytes))
            .unwrap();
        let response = self.app.clone().oneshot(request).await.unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        (status, serde_json::from_slice(&bytes).unwrap())
    }
}

#[tokio::test]
async fn a_dropped_file_is_kept_and_its_path_returned() {
    let h = harness();
    let image = vec![0x89, b'P', b'N', b'G', 0, 0xff, 0xfe];
    let (status, body) = h.drop_file("Screen Shot 1.png", image.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["name"], "Screen Shot 1.png");
    assert_eq!(body["size"], 7);
    let path = std::path::Path::new(body["path"].as_str().unwrap());
    assert!(path.is_absolute());
    assert!(path.starts_with(h._data.path()));
    assert_eq!(std::fs::read(path).unwrap(), image);
}

#[tokio::test]
async fn a_dropped_file_cannot_be_written_outside_the_drops_directory() {
    let h = harness();
    let (status, body) = h.drop_file("../../../escape.png", vec![1]).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["name"], "escape.png");
    let path = std::path::Path::new(body["path"].as_str().unwrap());
    assert!(path.starts_with(h._data.path().join("drops")));
}

#[tokio::test]
async fn a_dropped_file_over_the_limit_or_empty_is_refused_as_json() {
    let h = harness();
    let (status, body) = h.drop_file("empty.png", Vec::new()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["code"], "invalid");

    let big = vec![0u8; workspace_core::fs::MAX_DROP_BYTES + 1];
    let (status, body) = h.drop_file("big.png", big).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body["code"], "too_large");

    // Larger than the editor's own body limit, which must not apply here.
    let fine = vec![7u8; 20 * 1024 * 1024];
    let (status, _) = h.drop_file("fine.bin", fine).await;
    assert_eq!(status, StatusCode::OK);
}

#[tokio::test]
async fn an_image_is_served_as_an_image_and_nothing_else_is() {
    let h = harness();
    let png = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 1, 2];
    std::fs::write(h.root.join("shot.PNG"), png).unwrap();
    std::fs::write(
        h.root.join("logo.svg"),
        "<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>",
    )
    .unwrap();

    let fetch = |path: &'static str| {
        let uri = format!("/api/fs/image?root={}&path={}", encode(h.root()), path);
        let app = h.app.clone();
        async move {
            let request = Request::builder().uri(uri).body(Body::empty()).unwrap();
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let headers = response.headers().clone();
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            (status, headers, bytes)
        }
    };

    let (status, headers, bytes) = fetch("shot.PNG").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "image/png");
    assert_eq!(headers["x-content-type-options"], "nosniff");
    assert_eq!(&bytes[..], &png[..]);

    // An SVG can hold script: opened as a page of its own it stays sandboxed.
    let (status, headers, _) = fetch("logo.svg").await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(headers["content-type"], "image/svg+xml");
    let policy = headers["content-security-policy"].to_str().unwrap();
    assert!(policy.contains("sandbox") && policy.contains("default-src 'none'"));

    // Not named like an image, outside the root, or missing: refused.
    for (path, expected) in [
        ("README.md", StatusCode::BAD_REQUEST),
        ("src/main.rs", StatusCode::BAD_REQUEST),
        ("..%2Fsecret.txt", StatusCode::BAD_REQUEST),
        ("..%2Fsecret.png", StatusCode::BAD_REQUEST),
        ("missing.png", StatusCode::NOT_FOUND),
    ] {
        let (status, headers, _) = fetch(path).await;
        assert_eq!(status, expected, "{path}");
        assert_eq!(headers["content-type"], "application/json", "{path}");
    }
}

#[tokio::test]
async fn saving_a_file_that_was_deleted_meanwhile_is_a_conflict() {
    let h = harness();
    let path = "src/main.rs";
    let (_, file) = h
        .get("/api/fs/file", &[("root", h.root()), ("path", path)])
        .await;
    std::fs::remove_file(h.root.join(path)).unwrap();

    let save = json!({
        "root": h.root(),
        "path": path,
        "content": "mine",
        "expected_modified_ms": file["modified_ms"],
    });
    let (status, error) = h.call(Method::PUT, "/api/fs/file", &[], Some(save)).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(error["code"], "conflict");
    assert_eq!(
        error["message"],
        "src/main.rs was deleted on disk since it was opened"
    );
    assert!(!h.root.join(path).exists(), "it was not brought back");
}

/// A connection that breaks in the middle of the upload.
#[tokio::test]
async fn a_dropped_file_that_arrives_in_part_is_refused() {
    let h = harness();
    let parts = [
        Ok(b"half".to_vec()),
        Err(std::io::Error::other("connection reset")),
    ];
    let request = Request::post("/api/fs/drop?name=a.png")
        .body(Body::from_stream(futures_util::stream::iter(parts)))
        .unwrap();
    let response = h.app.clone().oneshot(request).await.unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let error: Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(error["code"], "invalid");
    assert_eq!(error["message"], "the file could not be read");
}

#[tokio::test]
async fn a_file_is_added_to_the_worktree_and_replaced_only_when_asked() {
    let h = harness();
    let add = |path: &'static str, replace: bool, bytes: Vec<u8>| {
        let uri = format!(
            "/api/fs/add?root={}&path={}&replace={replace}",
            encode(h.root()),
            encode(path)
        );
        let app = h.app.clone();
        async move {
            let request = Request::post(uri).body(Body::from(bytes)).unwrap();
            let response = app.oneshot(request).await.unwrap();
            let status = response.status();
            let bytes = response.into_body().collect().await.unwrap().to_bytes();
            let body: Value = serde_json::from_slice(&bytes).unwrap();
            (status, body)
        }
    };

    let image = vec![0x89, b'P', b'N', b'G', 0, 0xff];
    let (status, body) = add("src/my logo.png", false, image.clone()).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["path"], "src/my logo.png");
    let on_disk = h.root.join("src/my logo.png");
    assert_eq!(std::fs::read(&on_disk).unwrap(), image);

    let (status, body) = add("src/my logo.png", false, vec![1]).await;
    assert_eq!(status, StatusCode::CONFLICT);
    assert_eq!(body["code"], "exists");
    assert_eq!(std::fs::read(&on_disk).unwrap(), image);

    let (status, _) = add("src/my logo.png", true, vec![1]).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(std::fs::read(&on_disk).unwrap(), [1]);

    // Past the editor's 5 MB, up to the limit for a dropped file.
    let (status, _) = add("big.bin", false, vec![7; 20 * 1024 * 1024]).await;
    assert_eq!(status, StatusCode::OK);
    let over = vec![0; workspace_core::fs::MAX_DROP_BYTES + 1];
    let (status, body) = add("over.bin", false, over).await;
    assert_eq!(status, StatusCode::PAYLOAD_TOO_LARGE);
    assert_eq!(body["code"], "too_large");
}
