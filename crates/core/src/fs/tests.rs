use std::fs;
use std::path::Path;
use std::time::{Duration, SystemTime};

use tempfile::TempDir;
use workspace_protocol::fs::{CreateRequest, EntryKind, ListQuery, RenameRequest, WriteRequest};

use super::*;

/// A temp directory holding a `worktree` (the root) and, beside it, an
/// `outside` directory with a secret no request may reach.
struct Fixture {
    _tmp: TempDir,
    root: String,
    outside: std::path::PathBuf,
}

fn fixture() -> Fixture {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path().join("worktree");
    let outside = tmp.path().join("outside");
    fs::create_dir_all(&root).unwrap();
    fs::create_dir_all(&outside).unwrap();
    fs::write(outside.join("secret.txt"), "secret").unwrap();
    Fixture {
        root: root.to_str().unwrap().to_string(),
        outside,
        _tmp: tmp,
    }
}

impl Fixture {
    fn path(&self, rel: &str) -> std::path::PathBuf {
        Path::new(&self.root).join(rel)
    }

    fn put(&self, rel: &str, content: impl AsRef<[u8]>) {
        let path = self.path(rel);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, content).unwrap();
    }

    fn list(&self, path: &str, show_ignored: bool) -> Result<Vec<String>> {
        let listing = list(&ListQuery {
            root: self.root.clone(),
            path: path.into(),
            show_ignored,
        })?;
        Ok(listing.entries.into_iter().map(|e| e.name).collect())
    }

    fn save(&self, path: &str, content: &str, expected: Option<u64>) -> Result<WriteOutcome> {
        write(&WriteRequest {
            root: self.root.clone(),
            path: path.into(),
            content: content.into(),
            expected_modified_ms: expected,
        })
    }
}

fn invalid(result: Result<impl std::fmt::Debug>) -> String {
    match result {
        Err(Error::Invalid(message)) => message,
        other => panic!("expected an invalid-request error, got {other:?}"),
    }
}

fn not_found(result: Result<impl std::fmt::Debug>) -> String {
    match result {
        Err(Error::NotFound(message)) => message,
        other => panic!("expected a not-found error, got {other:?}"),
    }
}

fn saved(outcome: WriteOutcome) -> FileStat {
    match outcome {
        WriteOutcome::Saved(stat) => stat,
        other => panic!("expected the write to be saved, got {other:?}"),
    }
}

// ---- roots and traversal ----

#[test]
fn root_must_be_an_absolute_existing_directory() {
    let fx = fixture();
    fx.put("a.txt", "a");
    invalid(read("", "a.txt"));
    invalid(read("worktree", "a.txt"));
    not_found(read(&format!("{}/missing", fx.root), "a.txt"));
    invalid(read(&format!("{}/a.txt", fx.root), ""));
}

#[test]
fn parent_and_absolute_paths_are_refused_everywhere() {
    let fx = fixture();
    fx.put("a.txt", "a");
    let secret = fx.outside.join("secret.txt");
    let secret = secret.to_str().unwrap();

    for path in [
        "../outside/secret.txt",
        "sub/../../outside/secret.txt",
        secret,
    ] {
        invalid(read(&fx.root, path));
        invalid(fx.save(path, "overwritten", None));
        invalid(fx.list(path, false));
        invalid(delete(&fx.root, path));
        invalid(create(&CreateRequest {
            root: fx.root.clone(),
            path: path.into(),
            kind: EntryKind::File,
        }));
        invalid(rename(&RenameRequest {
            root: fx.root.clone(),
            from: "a.txt".into(),
            to: path.into(),
        }));
    }
    invalid(fx.list("..", false));
    assert_eq!(fs::read_to_string(secret).unwrap(), "secret");
    assert!(fx.path("a.txt").exists());
}

#[cfg(unix)]
#[test]
fn symlinks_that_leave_the_root_are_refused() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    symlink(fx.outside.join("secret.txt"), fx.path("file-link")).unwrap();
    symlink(&fx.outside, fx.path("dir-link")).unwrap();
    symlink(fx.outside.join("not-there.txt"), fx.path("dangling")).unwrap();

    assert!(invalid(read(&fx.root, "file-link")).contains("outside the worktree"));
    assert!(invalid(read(&fx.root, "dir-link/secret.txt")).contains("outside the worktree"));
    invalid(fx.list("dir-link", false));

    invalid(fx.save("file-link", "overwritten", None));
    invalid(fx.save("dir-link/secret.txt", "overwritten", None));
    invalid(fx.save("dir-link/new.txt", "planted", None));
    // Writing through a dangling link would create the file outside the root.
    invalid(fx.save("dangling", "planted", None));
    invalid(create(&CreateRequest {
        root: fx.root.clone(),
        path: "dir-link/sub/new.txt".into(),
        kind: EntryKind::File,
    }));
    invalid(delete(&fx.root, "dir-link/secret.txt"));
    invalid(rename(&RenameRequest {
        root: fx.root.clone(),
        from: "dir-link/secret.txt".into(),
        to: "stolen.txt".into(),
    }));

    assert_eq!(
        fs::read_to_string(fx.outside.join("secret.txt")).unwrap(),
        "secret"
    );
    assert!(!fx.outside.join("new.txt").exists());
    assert!(!fx.outside.join("not-there.txt").exists());
    assert!(!fx.outside.join("sub").exists());
}

#[cfg(unix)]
#[test]
fn symlinks_that_stay_inside_the_root_work_and_survive_a_save() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    fx.put("real.txt", "one");
    symlink(fx.path("real.txt"), fx.path("link.txt")).unwrap();

    assert_eq!(read(&fx.root, "link.txt").unwrap().content, "one");
    let stat = saved(fx.save("link.txt", "two", None).unwrap());
    assert_eq!(stat.path, "link.txt");
    assert_eq!(fs::read_to_string(fx.path("real.txt")).unwrap(), "two");
    assert!(fs::symlink_metadata(fx.path("link.txt"))
        .unwrap()
        .file_type()
        .is_symlink());
}

#[cfg(unix)]
#[test]
fn deleting_a_symlink_removes_the_link_not_its_target() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    symlink(&fx.outside, fx.path("dir-link")).unwrap();
    delete(&fx.root, "dir-link").unwrap();
    assert!(fs::symlink_metadata(fx.path("dir-link")).is_err());
    assert!(fx.outside.join("secret.txt").exists());
}

#[test]
fn a_nul_byte_is_refused_in_the_root_and_the_path() {
    let fx = fixture();
    fx.put("a.txt", "a");
    assert!(invalid(read(&fx.root, "a.txt\0.png")).contains("NUL"));
    invalid(fx.save("new\0.txt", "x", None));
    invalid(read(&format!("{}\0", fx.root), "a.txt"));
}

#[test]
fn clean_relative_keeps_plain_names_and_refuses_every_way_up_or_out() {
    for (path, clean) in [
        ("", ""),
        (".", ""),
        ("a/b.txt", "a/b.txt"),
        ("./a//b/./c/", "a/b/c"),
        // Dots that are part of a name are not a way up.
        ("..a/b..", "..a/b.."),
        (".../x", ".../x"),
    ] {
        assert_eq!(
            paths::clean_relative(path).unwrap(),
            Path::new(clean),
            "{path:?}"
        );
    }
    // Refused even where the result would still be inside.
    for path in ["..", "a/..", "a/../b", "./..", "/", "/etc/hosts", "//a"] {
        invalid(paths::clean_relative(path));
    }
}

#[cfg(unix)]
#[test]
fn a_folder_whose_name_starts_like_the_root_is_still_outside() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    // `<tmp>/worktree-secrets` beside `<tmp>/worktree`.
    let beside = format!("{}-secrets", fx.root);
    fs::create_dir_all(&beside).unwrap();
    fs::write(Path::new(&beside).join("key"), "secret").unwrap();
    symlink(&beside, fx.path("beside")).unwrap();
    symlink("../worktree-secrets/key", fx.path("relative")).unwrap();

    for path in ["beside/key", "relative"] {
        assert!(invalid(read(&fx.root, path)).contains("outside the worktree"));
        assert!(invalid(fx.save(path, "x", None)).contains("outside the worktree"));
    }
    assert_eq!(
        fs::read_to_string(Path::new(&beside).join("key")).unwrap(),
        "secret"
    );
}

#[cfg(unix)]
#[test]
fn a_link_out_is_refused_however_many_links_lead_to_it() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    fx.put("dir/inner.txt", "inner");
    symlink(&fx.outside, fx.path("dir/out")).unwrap();
    symlink(fx.path("dir/out"), fx.path("second")).unwrap();
    symlink(fx.path("dir"), fx.path("in")).unwrap();
    // A link to itself resolves to nothing.
    symlink(fx.path("loop"), fx.path("loop")).unwrap();

    invalid(read(&fx.root, "second/secret.txt"));
    invalid(read(&fx.root, "in/out/secret.txt"));
    invalid(fx.save("in/out/new.txt", "planted", None));
    not_found(read(&fx.root, "loop"));
    invalid(fx.save("loop", "x", None));
    assert!(!fx.outside.join("new.txt").exists());

    // Through the link that stays inside, everything still works.
    assert_eq!(read(&fx.root, "in/inner.txt").unwrap().content, "inner");
    saved(fx.save("in/new.txt", "new", None).unwrap());
    assert_eq!(fs::read_to_string(fx.path("dir/new.txt")).unwrap(), "new");
}

#[cfg(unix)]
#[test]
fn a_root_that_is_a_link_is_the_folder_it_points_at() {
    let fx = fixture();
    fx.put("a.txt", "a");
    let link = format!("{}-link", fx.root);
    std::os::unix::fs::symlink(&fx.root, &link).unwrap();
    assert_eq!(read(&link, "a.txt").unwrap().content, "a");
    invalid(read(&link, "../outside/secret.txt"));
}

#[test]
fn a_file_is_not_a_folder_to_put_things_in() {
    let fx = fixture();
    fx.put("a.txt", "a");
    fx.put("b.txt", "b");

    let moved = rename(&RenameRequest {
        root: fx.root.clone(),
        from: "b.txt".into(),
        to: "a.txt/b.txt".into(),
    });
    assert!(invalid(moved).contains("not inside a folder"));
    assert!(fx.save("a.txt/new.txt", "x", None).is_err());
    assert!(create(&CreateRequest {
        root: fx.root.clone(),
        path: "a.txt/new.txt".into(),
        kind: EntryKind::File,
    })
    .is_err());
    assert_eq!(fs::read_to_string(fx.path("a.txt")).unwrap(), "a");
    assert_eq!(fs::read_to_string(fx.path("b.txt")).unwrap(), "b");
}

// ---- listing ----

#[test]
fn lists_one_level_with_directories_first() {
    let fx = fixture();
    fx.put("zeta.txt", "12345");
    fx.put("Alpha.txt", "");
    fx.put("src/main.rs", "fn main() {}");
    fx.put("docs/deep/readme.md", "#");
    fx.put(".env.example", "A=1");

    let listing = list(&ListQuery {
        root: fx.root.clone(),
        ..Default::default()
    })
    .unwrap();
    let rows: Vec<_> = listing
        .entries
        .iter()
        .map(|e| (e.name.as_str(), e.kind, e.size))
        .collect();
    assert_eq!(
        rows,
        vec![
            ("docs", EntryKind::Dir, 0),
            ("src", EntryKind::Dir, 0),
            (".env.example", EntryKind::File, 3),
            ("Alpha.txt", EntryKind::File, 0),
            ("zeta.txt", EntryKind::File, 5),
        ]
    );
    assert_eq!(listing.path, "");
    assert!(!listing.truncated);

    let nested = list(&ListQuery {
        root: fx.root.clone(),
        path: "docs".into(),
        show_ignored: false,
    })
    .unwrap();
    assert_eq!(nested.path, "docs");
    assert_eq!(nested.entries.len(), 1);
    assert_eq!(nested.entries[0].path, "docs/deep");
}

#[test]
fn listing_honours_gitignore_and_always_hides_dot_git() {
    let fx = fixture();
    // The ignore rules only apply inside a repository, as with git itself.
    fx.put(".git/HEAD", "ref: refs/heads/main");
    fx.put(".gitignore", "target/\n*.log\nsub/generated.txt\n");
    fx.put("target/debug/app", "bin");
    fx.put("build.log", "log");
    fx.put("keep.rs", "");
    fx.put("sub/generated.txt", "");
    fx.put("sub/kept.txt", "");
    fx.put("sub/nested.log", "");

    assert_eq!(
        fx.list("", false).unwrap(),
        vec!["sub", ".gitignore", "keep.rs"]
    );
    // Rules from the root's .gitignore still apply one level down.
    assert_eq!(fx.list("sub", false).unwrap(), vec!["kept.txt"]);

    assert_eq!(
        fx.list("", true).unwrap(),
        vec!["sub", "target", ".gitignore", "build.log", "keep.rs"]
    );
    assert_eq!(
        fx.list("sub", true).unwrap(),
        vec!["generated.txt", "kept.txt", "nested.log"]
    );
}

#[test]
fn files_lists_the_whole_tree_without_ignored_files_or_dot_git() {
    let fx = fixture();
    fx.put(".git/HEAD", "ref: refs/heads/main");
    fx.put(".git/info/exclude", "local.txt\n");
    fx.put(".gitignore", "target/\n*.log\n");
    fx.put("sub/.gitignore", "generated.txt\n");
    fx.put("target/debug/app", "bin");
    fx.put("build.log", "log");
    fx.put("local.txt", "");
    fx.put("README.md", "#");
    fx.put(".github/workflows/ci.yml", "");
    fx.put("src/main.rs", "");
    fx.put("src/deep/er/mod.rs", "");
    fx.put("sub/generated.txt", "");
    fx.put("sub/kept.txt", "");
    fx.put("sub/nested.log", "");
    fs::create_dir_all(fx.path("empty")).unwrap();

    let list = files(&fx.root, MAX_FILES).unwrap();
    assert_eq!(
        list.files,
        vec![
            ".github/workflows/ci.yml",
            ".gitignore",
            "README.md",
            "src/deep/er/mod.rs",
            "src/main.rs",
            "sub/.gitignore",
            "sub/kept.txt",
        ]
    );
    assert!(!list.truncated);
}

#[test]
fn files_stops_at_the_cap_and_says_so() {
    let fx = fixture();
    for name in ["a.txt", "b.txt", "c/d.txt", "e.txt"] {
        fx.put(name, "");
    }
    let list = files(&fx.root, 3).unwrap();
    assert_eq!(list.files, vec!["a.txt", "b.txt", "c/d.txt"]);
    assert!(list.truncated);

    // Exactly at the cap nothing was left out.
    let list = files(&fx.root, 4).unwrap();
    assert_eq!(list.files.len(), 4);
    assert!(!list.truncated);
}

#[test]
fn files_validates_the_root_like_every_other_call() {
    let fx = fixture();
    fx.put("a.txt", "a");
    invalid(files("", MAX_FILES));
    invalid(files("worktree", MAX_FILES));
    invalid(files(&format!("{}/a.txt", fx.root), MAX_FILES));
    not_found(files(&format!("{}/missing", fx.root), MAX_FILES));
    assert!(files(&fx.root, MAX_FILES).unwrap().files == vec!["a.txt"]);
}

#[cfg(unix)]
#[test]
fn files_lists_links_to_files_but_does_not_walk_linked_folders() {
    let fx = fixture();
    fx.put("real/a.txt", "a");
    std::os::unix::fs::symlink(fx.path("real/a.txt"), fx.path("link.txt")).unwrap();
    std::os::unix::fs::symlink(fx.path("real"), fx.path("loop")).unwrap();
    std::os::unix::fs::symlink(&fx.outside, fx.path("out")).unwrap();
    std::os::unix::fs::symlink(fx.path("missing"), fx.path("dangling")).unwrap();

    let list = files(&fx.root, MAX_FILES).unwrap();
    assert_eq!(list.files, vec!["link.txt", "real/a.txt"]);
}

#[test]
fn listing_a_file_or_a_missing_folder_fails_clearly() {
    let fx = fixture();
    fx.put("a.txt", "a");
    assert!(invalid(fx.list("a.txt", false)).contains("not a folder"));
    assert!(not_found(fx.list("nope", false)).contains("nope"));
}

#[cfg(unix)]
#[test]
fn a_folder_that_cannot_be_read_is_an_error_not_an_empty_folder() {
    use std::os::unix::fs::PermissionsExt;
    let fx = fixture();
    fx.put("locked/a.txt", "a");
    let dir = fx.path("locked");
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o000)).unwrap();
    let root_can_read_it = fs::read_dir(&dir).is_ok();
    let listed = fx.list("locked", false);
    let beside = fx.list("", false);
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();
    if root_can_read_it {
        return;
    }
    assert!(invalid(listed).contains("locked could not be read"));
    // The folder that holds it is still listed.
    assert!(beside.unwrap().iter().any(|name| name.contains("locked")));
}

#[cfg(unix)]
#[test]
fn listing_reports_symlinks_with_the_kind_of_their_target() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    fx.put("dir/a.txt", "a");
    symlink(fx.path("dir"), fx.path("dir-link")).unwrap();
    symlink(fx.path("gone"), fx.path("dangling")).unwrap();

    let listing = list(&ListQuery {
        root: fx.root.clone(),
        ..Default::default()
    })
    .unwrap();
    let rows: Vec<_> = listing
        .entries
        .iter()
        .map(|e| (e.name.as_str(), e.kind, e.symlink))
        .collect();
    assert_eq!(
        rows,
        vec![
            ("dir", EntryKind::Dir, false),
            ("dir-link", EntryKind::Dir, true),
            ("dangling", EntryKind::File, true),
        ]
    );
}

// ---- reading ----

#[test]
fn reads_text_with_its_size_and_modified_time() {
    let fx = fixture();
    fx.put("src/héllo.txt", "héllo\n");
    let file = read(&fx.root, "src/héllo.txt").unwrap();
    assert_eq!(file.content, "héllo\n");
    assert_eq!(file.path, "src/héllo.txt");
    assert_eq!(file.size, 7);
    assert!(file.modified_ms > 0);
}

#[test]
fn refuses_binary_and_non_utf8_files() {
    let fx = fixture();
    fx.put("image.png", [0x89, b'P', b'N', b'G', 0, 0, 0, 13]);
    fx.put("latin1.txt", [b'c', b'a', b'f', 0xE9]);
    assert!(invalid(read(&fx.root, "image.png")).contains("binary file"));
    assert!(invalid(read(&fx.root, "latin1.txt")).contains("not UTF-8"));
}

#[test]
fn refuses_files_over_the_size_cap_but_reads_one_at_the_cap() {
    let fx = fixture();
    fx.put("big.txt", vec![b'a'; MAX_FILE_BYTES as usize + 1]);
    fx.put("fits.txt", vec![b'a'; MAX_FILE_BYTES as usize]);
    let message = invalid(read(&fx.root, "big.txt"));
    assert!(message.contains("too large"), "{message}");
    assert!(message.contains("5.0 MB"), "{message}");
    assert_eq!(read(&fx.root, "fits.txt").unwrap().size, MAX_FILE_BYTES);
}

#[test]
fn reading_a_folder_or_a_missing_file_fails_clearly() {
    let fx = fixture();
    fx.put("dir/a.txt", "a");
    assert!(invalid(read(&fx.root, "dir")).contains("folder"));
    assert!(not_found(read(&fx.root, "dir/missing.txt")).contains("dir/missing.txt"));
}

/// Reading a pipe nobody writes to would never end.
#[cfg(unix)]
#[test]
fn a_pipe_is_refused_instead_of_waited_for() {
    let fx = fixture();
    let made = std::process::Command::new("mkfifo")
        .arg(fx.path("pipe"))
        .arg(fx.path("pipe.png"))
        .status()
        .unwrap();
    assert!(made.success());
    assert!(invalid(read(&fx.root, "pipe")).contains("not a regular file"));
    assert!(invalid(image(&fx.root, "pipe.png")).contains("not a regular file"));
    assert!(invalid(fx.save("pipe", "x", None)).contains("not a regular file"));
}

#[test]
fn an_image_is_read_as_it_is_with_the_type_its_name_says() {
    let fx = fixture();
    let bytes = [0x89, b'P', b'N', b'G', 0, 0xFF];
    for (name, media_type) in [
        ("a.png", "image/png"),
        ("UPPER.PNG", "image/png"),
        ("a.jpg", "image/jpeg"),
        ("a.jpeg", "image/jpeg"),
        ("a.gif", "image/gif"),
        ("a.webp", "image/webp"),
        ("a.avif", "image/avif"),
        ("a.bmp", "image/bmp"),
        ("favicon.ico", "image/x-icon"),
        ("dir/logo.svg", "image/svg+xml"),
    ] {
        fx.put(name, bytes);
        let read = image(&fx.root, name).unwrap();
        assert_eq!(read.media_type, media_type, "{name}");
        assert_eq!(read.bytes, bytes, "{name}");
    }
}

#[test]
fn only_image_files_inside_the_root_are_read_as_images() {
    let fx = fixture();
    fx.put("notes.txt", "text");
    fx.put("png", "no extension");
    fs::create_dir_all(fx.path("folder.png")).unwrap();
    fs::write(fx.outside.join("private.png"), "secret").unwrap();

    assert!(invalid(image(&fx.root, "notes.txt")).contains("not an image"));
    assert!(invalid(image(&fx.root, "png")).contains("not an image"));
    assert!(invalid(image(&fx.root, "folder.png")).contains("folder"));
    not_found(image(&fx.root, "missing.png"));
    invalid(image(&fx.root, "../outside/private.png"));
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(fx.outside.join("private.png"), fx.path("link.png")).unwrap();
        assert!(invalid(image(&fx.root, "link.png")).contains("outside the worktree"));
    }
}

#[test]
fn an_image_over_the_size_cap_is_refused() {
    let fx = fixture();
    // Sparse: no real disk space is used.
    fs::File::create(fx.path("big.png"))
        .unwrap()
        .set_len(MAX_IMAGE_BYTES + 1)
        .unwrap();
    let message = invalid(image(&fx.root, "big.png"));
    assert!(
        message.contains("too large") && message.contains("20.0 MB"),
        "{message}"
    );
}

// ---- writing ----

#[test]
fn write_replaces_content_and_leaves_no_temporary_file() {
    let fx = fixture();
    fx.put("a.txt", "old");
    let stat = saved(fx.save("a.txt", "new content", None).unwrap());
    assert_eq!(stat.size, 11);
    assert_eq!(fs::read_to_string(fx.path("a.txt")).unwrap(), "new content");
    assert_eq!(fx.list("", true).unwrap(), vec!["a.txt"]);
    assert_eq!(
        read(&fx.root, "a.txt").unwrap().modified_ms,
        stat.modified_ms
    );
}

#[test]
fn write_creates_a_new_file_but_not_missing_folders() {
    let fx = fixture();
    saved(fx.save("new.txt", "hi", None).unwrap());
    assert_eq!(fs::read_to_string(fx.path("new.txt")).unwrap(), "hi");
    not_found(fx.save("no/such/dir/new.txt", "hi", None));
    assert!(!fx.path("no").exists());
}

#[cfg(unix)]
#[test]
fn write_preserves_permissions() {
    use std::os::unix::fs::PermissionsExt;
    let fx = fixture();
    fx.put("run.sh", "#!/bin/sh\n");
    fs::set_permissions(fx.path("run.sh"), fs::Permissions::from_mode(0o750)).unwrap();
    saved(fx.save("run.sh", "#!/bin/sh\necho hi\n", None).unwrap());
    let mode = fs::metadata(fx.path("run.sh"))
        .unwrap()
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o750);
}

#[cfg(unix)]
#[test]
fn a_failed_write_leaves_the_original_and_no_temporary_file() {
    use std::os::unix::fs::PermissionsExt;
    let fx = fixture();
    fx.put("locked/a.txt", "original");
    let dir = fx.path("locked");
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o555)).unwrap();
    let result = fx.save("locked/a.txt", "changed", None);
    fs::set_permissions(&dir, fs::Permissions::from_mode(0o755)).unwrap();

    // Root ignores directory permissions, so the write succeeds there.
    if result.is_err() {
        assert_eq!(fs::read_to_string(dir.join("a.txt")).unwrap(), "original");
    }
    assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
}

#[test]
fn write_refuses_folders_and_oversized_content() {
    let fx = fixture();
    fx.put("dir/a.txt", "a");
    assert!(invalid(fx.save("dir", "x", None)).contains("folder"));
    invalid(fx.save("", "x", None));
    let big = "a".repeat(MAX_FILE_BYTES as usize + 1);
    assert!(invalid(fx.save("big.txt", &big, None)).contains("too large"));
    assert!(!fx.path("big.txt").exists());
}

#[test]
fn write_with_the_expected_time_succeeds_and_returns_the_new_time() {
    let fx = fixture();
    fx.put("a.txt", "one");
    let opened = read(&fx.root, "a.txt").unwrap();
    let stat = saved(fx.save("a.txt", "two", Some(opened.modified_ms)).unwrap());
    // The returned time is what the next save must present.
    saved(fx.save("a.txt", "three", Some(stat.modified_ms)).unwrap());
    assert_eq!(fs::read_to_string(fx.path("a.txt")).unwrap(), "three");
}

#[test]
fn write_reports_a_conflict_when_the_file_changed_on_disk() {
    let fx = fixture();
    fx.put("a.txt", "one");
    let opened = read(&fx.root, "a.txt").unwrap();

    // An agent rewrites the file after the editor read it.
    fx.put("a.txt", "changed by an agent");
    let later = SystemTime::now() + Duration::from_secs(10);
    fs::File::options()
        .write(true)
        .open(fx.path("a.txt"))
        .unwrap()
        .set_modified(later)
        .unwrap();
    let on_disk = read(&fx.root, "a.txt").unwrap().modified_ms;
    assert_ne!(on_disk, opened.modified_ms);

    let outcome = fx.save("a.txt", "mine", Some(opened.modified_ms)).unwrap();
    assert_eq!(
        outcome,
        WriteOutcome::Conflict {
            modified_ms: Some(on_disk)
        }
    );
    assert_eq!(
        fs::read_to_string(fx.path("a.txt")).unwrap(),
        "changed by an agent"
    );

    // Overwriting on purpose: no expectation.
    saved(fx.save("a.txt", "mine", None).unwrap());
    assert_eq!(fs::read_to_string(fx.path("a.txt")).unwrap(), "mine");
}

#[test]
fn write_reports_a_conflict_when_the_file_was_deleted() {
    let fx = fixture();
    fx.put("a.txt", "one");
    let opened = read(&fx.root, "a.txt").unwrap();
    fs::remove_file(fx.path("a.txt")).unwrap();
    let outcome = fx.save("a.txt", "mine", Some(opened.modified_ms)).unwrap();
    assert_eq!(outcome, WriteOutcome::Conflict { modified_ms: None });
    assert!(!fx.path("a.txt").exists());
}

// ---- create, rename, delete ----

#[test]
fn create_makes_files_and_folders_with_missing_parents() {
    let fx = fixture();
    let file = create(&CreateRequest {
        root: fx.root.clone(),
        path: "a/b/new.rs".into(),
        kind: EntryKind::File,
    })
    .unwrap();
    assert_eq!(
        (file.name.as_str(), file.path.as_str()),
        ("new.rs", "a/b/new.rs")
    );
    assert_eq!(fs::read_to_string(fx.path("a/b/new.rs")).unwrap(), "");

    create(&CreateRequest {
        root: fx.root.clone(),
        path: "x/y".into(),
        kind: EntryKind::Dir,
    })
    .unwrap();
    assert!(fx.path("x/y").is_dir());

    let again = create(&CreateRequest {
        root: fx.root.clone(),
        path: "a/b/new.rs".into(),
        kind: EntryKind::File,
    });
    assert!(invalid(again).contains("already exists"));
}

#[test]
fn rename_moves_an_entry_and_refuses_to_replace_one() {
    let fx = fixture();
    fx.put("a.txt", "a");
    fx.put("b.txt", "b");
    fx.put("dir/keep", "");

    let moved = rename(&RenameRequest {
        root: fx.root.clone(),
        from: "a.txt".into(),
        to: "dir/c.txt".into(),
    })
    .unwrap();
    assert_eq!(moved.path, "dir/c.txt");
    assert_eq!(moved.kind, EntryKind::File);
    assert_eq!(fs::read_to_string(fx.path("dir/c.txt")).unwrap(), "a");
    assert!(!fx.path("a.txt").exists());

    let clobber = rename(&RenameRequest {
        root: fx.root.clone(),
        from: "b.txt".into(),
        to: "dir/c.txt".into(),
    });
    assert!(invalid(clobber).contains("already exists"));
    not_found(rename(&RenameRequest {
        root: fx.root.clone(),
        from: "missing.txt".into(),
        to: "d.txt".into(),
    }));
}

#[test]
fn a_name_can_change_only_its_case() {
    let fx = fixture();
    fx.put("a.txt", "a");
    fx.put("dir/keep", "kept");
    fx.put("dir/été", "summer");
    for (from, to, kind) in [
        ("a.txt", "A.txt", EntryKind::File),
        ("dir/été", "dir/ÉTÉ", EntryKind::File),
        ("dir", "Dir", EntryKind::Dir),
    ] {
        let moved = rename(&RenameRequest {
            root: fx.root.clone(),
            from: from.into(),
            to: to.into(),
        })
        .unwrap();
        assert_eq!((moved.path.as_str(), moved.kind), (to, kind));
    }
    // What the folder lists is the new spelling, not just another way in.
    assert_eq!(fx.list("", true).unwrap(), vec!["Dir", "A.txt"]);
    assert_eq!(fs::read_to_string(fx.path("A.txt")).unwrap(), "a");
    assert_eq!(fs::read_to_string(fx.path("Dir/keep")).unwrap(), "kept");
    assert_eq!(fs::read_to_string(fx.path("Dir/ÉTÉ")).unwrap(), "summer");
}

#[test]
fn a_rename_never_replaces_another_name_of_the_same_file() {
    let fx = fixture();
    let refused = |from: &str, to: &str| {
        let result = rename(&RenameRequest {
            root: fx.root.clone(),
            from: from.into(),
            to: to.into(),
        });
        assert!(invalid(result).contains("already exists"), "{from} to {to}");
    };
    fx.put("a.txt", "a");
    fx.put("dir/keep", "");
    fs::hard_link(fx.path("a.txt"), fx.path("b.txt")).unwrap();
    fs::hard_link(fx.path("a.txt"), fx.path("dir/A.txt")).unwrap();
    refused("a.txt", "a.txt");
    refused("a.txt", "b.txt");
    refused("a.txt", "dir/A.txt");

    // Two files whose names differ only in case: only where the disk allows.
    if !fx.path("A.TXT").exists() {
        fs::hard_link(fx.path("a.txt"), fx.path("A.txt")).unwrap();
        refused("a.txt", "A.txt");
        fx.put("other", "one");
        fx.put("Other", "two");
        refused("other", "Other");
        assert_eq!(fs::read_to_string(fx.path("Other")).unwrap(), "two");
        assert!(fx.path("A.txt").exists());
    }
    assert!(fx.path("a.txt").exists() && fx.path("b.txt").exists());
}

#[test]
fn renaming_a_folder_moves_what_is_in_it() {
    let fx = fixture();
    fx.put("old/sub/a.txt", "a");
    let moved = rename(&RenameRequest {
        root: fx.root.clone(),
        from: "old".into(),
        to: "new".into(),
    })
    .unwrap();
    assert_eq!(
        (moved.name.as_str(), moved.kind, moved.size, moved.symlink),
        ("new", EntryKind::Dir, 0, false)
    );
    assert_eq!(fs::read_to_string(fx.path("new/sub/a.txt")).unwrap(), "a");
    assert!(!fx.path("old").exists());
}

#[cfg(unix)]
#[test]
fn renaming_a_link_moves_the_link_even_when_it_leads_nowhere() {
    let fx = fixture();
    std::os::unix::fs::symlink("gone", fx.path("old")).unwrap();
    let moved = rename(&RenameRequest {
        root: fx.root.clone(),
        from: "old".into(),
        to: "new".into(),
    })
    .unwrap();
    assert_eq!(
        (moved.kind, moved.size, moved.symlink),
        (EntryKind::File, 0, true)
    );
    assert_eq!(fs::read_link(fx.path("new")).unwrap(), Path::new("gone"));
}

#[test]
fn delete_removes_files_and_folder_trees_but_never_the_root_or_dot_git() {
    let fx = fixture();
    fx.put("a.txt", "a");
    fx.put("dir/sub/b.txt", "b");
    fx.put(".git/HEAD", "ref");

    delete(&fx.root, "a.txt").unwrap();
    delete(&fx.root, "dir").unwrap();
    assert!(!fx.path("a.txt").exists());
    assert!(!fx.path("dir").exists());

    not_found(delete(&fx.root, "a.txt"));
    invalid(delete(&fx.root, ""));
    invalid(delete(&fx.root, "."));
    invalid(delete(&fx.root, ".git"));
    invalid(delete(&fx.root, ".git/HEAD"));
    assert!(fx.path(".git/HEAD").exists());
    assert!(Path::new(&fx.root).is_dir());
}

#[tokio::test]
async fn the_service_runs_the_same_operations() {
    let fx = fixture();
    let tmp = tempfile::tempdir().unwrap();
    let service = Service::new(Context {
        events: crate::EventBus::new(),
        data_dir: tmp.path().to_path_buf(),
    });
    let outcome = service
        .write(WriteRequest {
            root: fx.root.clone(),
            path: "a.txt".into(),
            content: "hi".into(),
            expected_modified_ms: None,
        })
        .await
        .unwrap();
    saved(outcome);
    let file = service.read(fx.root.clone(), "a.txt".into()).await.unwrap();
    assert_eq!(file.content, "hi");
    let listing = service
        .list(ListQuery {
            root: fx.root.clone(),
            ..Default::default()
        })
        .await
        .unwrap();
    assert_eq!(listing.entries.len(), 1);
    let all = service.files(fx.root.clone()).await.unwrap();
    assert_eq!(all.files, vec!["a.txt"]);
    let made = service
        .create(CreateRequest {
            root: fx.root.clone(),
            path: "b.png".into(),
            kind: EntryKind::File,
        })
        .await
        .unwrap();
    assert_eq!(made.path, "b.png");
    let moved = service
        .rename(RenameRequest {
            root: fx.root.clone(),
            from: "b.png".into(),
            to: "c.png".into(),
        })
        .await
        .unwrap();
    assert_eq!(moved.path, "c.png");
    let drawn = service
        .image(fx.root.clone(), "c.png".into())
        .await
        .unwrap();
    assert_eq!((drawn.bytes.len(), drawn.media_type), (0, "image/png"));

    // A dropped file is kept with the daemon's data, not in the worktree.
    let dropped = service
        .save_drop("shot.png".into(), b"png".to_vec())
        .await
        .unwrap();
    assert!(Path::new(&dropped.path).starts_with(tmp.path().join("drops")));
    assert_eq!(fs::read(&dropped.path).unwrap(), b"png");

    service
        .delete(fx.root.clone(), "a.txt".into())
        .await
        .unwrap();
    assert!(!fx.path("a.txt").exists());
}

/// `.GIT` is `.git` on a file system that ignores case (macOS by default),
/// and git itself refuses that name everywhere.
#[test]
fn dot_git_is_protected_however_it_is_spelled() {
    let fx = fixture();
    fx.put(".git/HEAD", "ref");
    fx.put("a.txt", "a");
    for path in [".GIT", ".Git/HEAD", "./.gIT"] {
        assert!(invalid(delete(&fx.root, path)).contains(".git cannot be changed"));
        for (from, to) in [(path, "moved"), ("a.txt", path)] {
            invalid(rename(&RenameRequest {
                root: fx.root.clone(),
                from: from.into(),
                to: to.into(),
            }));
        }
    }
    assert_eq!(fs::read_to_string(fx.path(".git/HEAD")).unwrap(), "ref");
}

fn add_file(fx: &Fixture, path: &str, bytes: &[u8], replace: bool) -> Result<AddOutcome> {
    add(
        &AddQuery {
            root: fx.root.clone(),
            path: path.into(),
            replace,
        },
        bytes,
    )
}

#[test]
fn add_writes_any_bytes_into_a_folder_that_exists() {
    let fx = fixture();
    fs::create_dir(fx.path("assets")).unwrap();
    let AddOutcome::Added(stat) = add_file(&fx, "assets/a.png", b"\x89PNG\0\xff", false).unwrap()
    else {
        panic!("not added");
    };
    assert_eq!((stat.path.as_str(), stat.size), ("assets/a.png", 6));
    assert_eq!(fs::read(fx.path("assets/a.png")).unwrap(), b"\x89PNG\0\xff");
    // An empty file and a dotfile are files too.
    assert!(matches!(
        add_file(&fx, ".keep", b"", false),
        Ok(AddOutcome::Added(_))
    ));
    assert!(matches!(
        add_file(&fx, "missing/a.png", b"x", false),
        Err(Error::NotFound(_))
    ));
    assert!(!fx.path("missing").exists());
}

#[test]
fn add_replaces_a_file_only_when_told_to() {
    let fx = fixture();
    fx.put("a.txt", "mine");
    assert_eq!(
        add_file(&fx, "a.txt", b"new", false).unwrap(),
        AddOutcome::Exists
    );
    assert_eq!(fs::read(fx.path("a.txt")).unwrap(), b"mine");
    assert!(matches!(
        add_file(&fx, "a.txt", b"new", true),
        Ok(AddOutcome::Added(_))
    ));
    assert_eq!(fs::read(fx.path("a.txt")).unwrap(), b"new");
    assert_eq!(fx.list("", true).unwrap(), ["a.txt"]);

    // A folder is never replaced, and nobody is asked to.
    fx.put("dir/kept.txt", "kept");
    for replace in [false, true] {
        assert!(matches!(
            add_file(&fx, "dir", b"x", replace),
            Err(Error::Invalid(_))
        ));
    }
    assert_eq!(fs::read(fx.path("dir/kept.txt")).unwrap(), b"kept");
}

#[test]
fn add_stays_inside_the_root_and_out_of_dot_git() {
    let fx = fixture();
    fs::create_dir(fx.path(".git")).unwrap();
    for path in ["../x", "/x", "", ".git/config", ".GIT/hooks", ".git"] {
        assert!(
            matches!(add_file(&fx, path, b"x", true), Err(Error::Invalid(_))),
            "{path}"
        );
    }
    let big = vec![0u8; MAX_DROP_BYTES + 1];
    assert!(matches!(
        add_file(&fx, "big", &big, false),
        Err(Error::Invalid(_))
    ));
    assert!(!fx.path("big").exists());
}

#[cfg(unix)]
#[test]
fn add_does_not_follow_a_link_out_of_the_root() {
    use std::os::unix::fs::symlink;
    let fx = fixture();
    let secret = fx.outside.join("secret.txt");
    symlink(&fx.outside, fx.path("out")).unwrap();
    symlink(&secret, fx.path("link.txt")).unwrap();
    symlink(fx.outside.join("new.txt"), fx.path("broken.txt")).unwrap();
    assert!(add_file(&fx, "out/new.txt", b"x", true).is_err());
    // Even a link that leads nowhere has the name.
    for path in ["link.txt", "broken.txt"] {
        assert_eq!(
            add_file(&fx, path, b"x", false).unwrap(),
            AddOutcome::Exists
        );
        assert!(add_file(&fx, path, b"x", true).is_err());
    }
    assert_eq!(fs::read(&secret).unwrap(), b"secret");
    assert!(!fx.outside.join("new.txt").exists());
}
