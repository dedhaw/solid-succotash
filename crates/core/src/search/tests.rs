use std::fs;
use std::path::Path;

use tempfile::TempDir;

use super::*;

/// A temp directory holding a `worktree` (the root) and, beside it, an
/// `outside` directory no search may read.
struct Fixture {
    _tmp: TempDir,
    root: String,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("worktree");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(tmp.path().join("outside")).unwrap();
    fs::write(tmp.path().join("outside/secret.txt"), "needle outside").unwrap();
    Fixture {
        root: root.to_str().unwrap().to_string(),
        _tmp: tmp,
    }
}

fn generous() -> Limits {
    Limits {
        max_matches: MAX_MATCHES,
        deadline: Instant::now() + Duration::from_secs(60),
    }
}

fn wanted() -> AtomicBool {
    AtomicBool::new(false)
}

impl Fixture {
    fn put(&self, rel: &str, content: impl AsRef<[u8]>) {
        let path = Path::new(&self.root).join(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn query(&self, q: &str) -> SearchQuery {
        SearchQuery {
            root: self.root.clone(),
            q: q.into(),
            ..Default::default()
        }
    }

    fn run(&self, query: &SearchQuery) -> Results {
        search(query, &generous(), &wanted()).unwrap()
    }

    /// Each match as `path:line:column text`.
    fn find(&self, query: &SearchQuery) -> Vec<String> {
        let results = self.run(query);
        assert!(!results.truncated);
        results
            .matches
            .iter()
            .map(|m| format!("{}:{}:{} {}", m.path, m.line, m.column, m.text))
            .collect()
    }
}

fn invalid(result: Result<Results>) -> String {
    match result {
        Err(Error::Invalid(message)) => message,
        other => panic!("expected an invalid-request error, got {other:?}"),
    }
}

#[test]
fn finds_matching_lines_with_their_place_in_file_name_order() {
    let fx = fixture();
    fx.put("src/main.rs", "fn main() {\n    let needle = 1;\n}\n");
    fx.put("README.md", "# Title\n\nA needle, and a second needle.\r\n");
    fx.put(".github/ci.yml", "name: needle\n");
    fx.put("notes.txt", "nothing here\n");

    assert_eq!(
        fx.find(&fx.query("needle")),
        vec![
            // Dotfiles are searched; one row per line, at its first match.
            ".github/ci.yml:1:7 name: needle",
            "README.md:3:3 A needle, and a second needle.",
            // The text has no indentation; the column counts it.
            "src/main.rs:2:9 let needle = 1;",
        ]
    );
}

#[test]
fn an_empty_query_finds_nothing() {
    let fx = fixture();
    fx.put("a.txt", "text\n");
    assert_eq!(fx.run(&fx.query("")), Results::default());
}

#[test]
fn ignored_files_and_dot_git_are_skipped() {
    let fx = fixture();
    // The ignore rules only apply inside a repository, as with git itself.
    fx.put(".git/HEAD", "ref: refs/heads/needle");
    fx.put(".git/info/exclude", "local.txt\n");
    fx.put(".gitignore", "target/\n*.log\n");
    fx.put("target/debug/out.txt", "needle");
    fx.put("build.log", "needle");
    fx.put("local.txt", "needle");
    fx.put("sub/.gitignore", "generated.txt\n");
    fx.put("sub/generated.txt", "needle");
    fx.put("sub/nested.log", "needle");
    fx.put("sub/kept.txt", "needle");

    assert_eq!(
        fx.find(&fx.query("needle")),
        vec!["sub/kept.txt:1:1 needle"]
    );
}

#[test]
fn binary_oversized_and_non_utf8_files_are_skipped() {
    let fx = fixture();
    fx.put("blob.bin", b"needle\0needle");
    fx.put("latin1.txt", b"needle caf\xe9\n");
    let mut big = b"needle\n".to_vec();
    big.resize(MAX_FILE_BYTES as usize + 1, b'a');
    fx.put("big.txt", big);
    fx.put("ok.txt", "needle\n");

    assert_eq!(fx.find(&fx.query("needle")), vec!["ok.txt:1:1 needle"]);
}

#[cfg(unix)]
#[test]
fn links_are_not_followed_out_of_the_worktree() {
    let fx = fixture();
    let outside = Path::new(&fx.root).parent().unwrap().join("outside");
    std::os::unix::fs::symlink(&outside, Path::new(&fx.root).join("dir-link")).unwrap();
    std::os::unix::fs::symlink(
        outside.join("secret.txt"),
        Path::new(&fx.root).join("file-link.txt"),
    )
    .unwrap();
    fx.put("real.txt", "needle\n");

    assert_eq!(fx.find(&fx.query("needle")), vec!["real.txt:1:1 needle"]);
}

#[test]
fn case_is_ignored_unless_asked_for() {
    let fx = fixture();
    fx.put("a.txt", "Needle\nneedle\nNEEDLE\n");

    assert_eq!(fx.find(&fx.query("needle")).len(), 3);
    let exact = SearchQuery {
        case: true,
        ..fx.query("Needle")
    };
    assert_eq!(fx.find(&exact), vec!["a.txt:1:1 Needle"]);
}

#[test]
fn text_is_literal_unless_regex_is_asked_for() {
    let fx = fixture();
    fx.put("a.txt", "a.c\nabc\nfoo(bar)\nfoo42\n");

    assert_eq!(fx.find(&fx.query("a.c")), vec!["a.txt:1:1 a.c"]);
    // Characters that mean something in a regular expression are plain text.
    assert_eq!(fx.find(&fx.query("foo(")), vec!["a.txt:3:1 foo(bar)"]);

    let regex = |q: &str| SearchQuery {
        regex: true,
        ..fx.query(q)
    };
    assert_eq!(
        fx.find(&regex("a.c")),
        vec!["a.txt:1:1 a.c", "a.txt:2:1 abc"]
    );
    // `^` and `$` are the ends of a line, not of the file.
    assert_eq!(fx.find(&regex(r"^FOO\d+$")), vec!["a.txt:4:1 foo42"]);
    let exact = SearchQuery {
        case: true,
        ..regex(r"FOO\d+")
    };
    assert!(fx.find(&exact).is_empty());
}

#[test]
fn a_bad_regex_is_an_invalid_request_said_in_one_line() {
    let fx = fixture();
    fx.put("a.txt", "text\n");
    let query = SearchQuery {
        regex: true,
        ..fx.query("foo(")
    };
    let message = invalid(search(&query, &generous(), &wanted()));
    assert!(
        message.starts_with("foo( is not a valid regular expression: "),
        "{message}"
    );
    assert!(message.contains("unclosed group"), "{message}");
    assert!(!message.contains('\n'), "{message}");

    // The same text is fine when it is not a regular expression.
    assert!(fx.run(&fx.query("foo(")).matches.is_empty());
}

#[test]
fn the_root_and_the_query_are_checked() {
    let fx = fixture();
    let relative = SearchQuery {
        root: "relative/root".into(),
        q: "x".into(),
        ..Default::default()
    };
    let message = invalid(search(&relative, &generous(), &wanted()));
    assert!(message.contains("absolute"), "{message}");

    let missing = SearchQuery {
        root: format!("{}/nope", fx.root),
        q: "x".into(),
        ..Default::default()
    };
    assert!(matches!(
        search(&missing, &generous(), &wanted()),
        Err(Error::NotFound(_))
    ));

    let long = fx.query(&"x".repeat(MAX_QUERY_BYTES + 1));
    let message = invalid(search(&long, &generous(), &wanted()));
    assert!(message.contains("too long"), "{message}");
}

#[test]
fn stops_at_the_cap_and_says_so() {
    let fx = fixture();
    fx.put("a.txt", "needle\n".repeat(150));
    fx.put("b.txt", "needle\n".repeat(150));

    let results = fx.run(&fx.query("needle"));
    assert_eq!(results.matches.len(), MAX_MATCHES);
    assert!(results.truncated);
    let last = results.matches.last().unwrap();
    assert_eq!((last.path.as_str(), last.line), ("b.txt", 50));

    // Exactly as many matches as the cap is the whole answer.
    let limits = Limits {
        max_matches: 300,
        ..generous()
    };
    let results = search(&fx.query("needle"), &limits, &wanted()).unwrap();
    assert_eq!(results.matches.len(), 300);
    assert!(!results.truncated);
}

#[test]
fn stops_when_out_of_time_or_no_longer_wanted() {
    let fx = fixture();
    fx.put("a.txt", "needle\n");

    let late = Limits {
        max_matches: MAX_MATCHES,
        deadline: Instant::now(),
    };
    let results = search(&fx.query("needle"), &late, &wanted()).unwrap();
    assert!(results.matches.is_empty());
    assert!(results.truncated);

    let dropped = AtomicBool::new(true);
    let results = search(&fx.query("needle"), &generous(), &dropped).unwrap();
    assert!(results.matches.is_empty());
    assert!(results.truncated);
}

#[test]
fn a_long_line_is_shortened_around_the_match() {
    let fx = fixture();
    let long = format!("  {}needle{}", "a".repeat(500), "b".repeat(500));
    fx.put(
        "min.js",
        format!("needle {}\n{long}\nshort needle\n", "c".repeat(500)),
    );

    let results = fx.run(&fx.query("needle"));
    let texts: Vec<&str> = results.matches.iter().map(|m| m.text.as_str()).collect();
    // A match near the start: the line's beginning, cut at the end.
    assert_eq!(
        texts[0],
        format!("needle {}…", "c".repeat(MAX_TEXT_CHARS - 7))
    );
    // A match far in: cut at both ends, with the match in view.
    assert_eq!(
        texts[1],
        format!(
            "…{}needle{}…",
            "a".repeat(LEAD_CHARS),
            "b".repeat(MAX_TEXT_CHARS - LEAD_CHARS - 6)
        )
    );
    assert_eq!(texts[2], "short needle");
    // The column is the place in the real line, whatever the text shows.
    assert_eq!(results.matches[1].column, 503);
}

#[test]
fn columns_count_characters_not_bytes() {
    let fx = fixture();
    fx.put("a.txt", "héllo wörld needle\n");
    assert_eq!(
        fx.find(&fx.query("needle")),
        vec!["a.txt:1:13 héllo wörld needle"]
    );
}

#[tokio::test]
async fn the_service_searches_off_the_async_workers() {
    let fx = fixture();
    fx.put("a.txt", "needle\n");
    let tmp = tempfile::tempdir().unwrap();
    let service = Service::new(Context {
        events: crate::EventBus::new(),
        data_dir: tmp.path().to_path_buf(),
    });
    let results = service.search(fx.query("needle")).await.unwrap();
    assert_eq!(results.matches.len(), 1);
    assert!(!results.truncated);
}
