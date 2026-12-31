//! The operating system's own folder UI: a "choose a folder" dialog and
//! "show this folder in the file manager" (Finder, Explorer, ...).
//!
//! Both act on the machine the app runs on, so the UI only offers them while
//! it is connected to the daemon embedded in this app (see
//! `apps/desktop/src/lib/native.ts`). Desktop only.
//!
//! Actions (`invoke("native_cmd", { action, args })`):
//!
//! | action | args | returns |
//! |---|---|---|
//! | `pick_folder` | `{ title? }` | the chosen folder's absolute path, or `null` if cancelled |
//! | `reveal` | `{ path }` | `null` |
//!
//! `reveal` is deliberately not a general "open": it accepts only an absolute
//! path to an existing directory and only ever hands it to the file manager.
//! It never opens files or URLs, and never launches anything (on macOS a
//! directory can be an application bundle, so the folder is shown selected in
//! its parent, not "opened").

use std::path::{Path, PathBuf};

use serde_json::Value;

const MAX_TITLE_LEN: usize = 80;
const DEFAULT_TITLE: &str = "Choose a folder";

/// `invoke("native_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub async fn native_cmd(
    window: tauri::Window,
    action: String,
    args: Value,
) -> Result<Value, String> {
    match action.as_str() {
        "pick_folder" => {
            let title = parse_title(&args)?;
            let chosen = os::pick_folder(&window, title).await?;
            Ok(chosen.map_or(Value::Null, Value::String))
        }
        "reveal" => {
            let dir = existing_dir(parse_path(&args)?)?;
            os::reveal(&dir)?;
            Ok(Value::Null)
        }
        _ => Err(format!("native: unknown action {action:?}")),
    }
}

/// The dialog's title: `args.title`, or a default when absent.
fn parse_title(args: &Value) -> Result<String, String> {
    let title = match args.get("title") {
        None | Some(Value::Null) => return Ok(DEFAULT_TITLE.to_string()),
        Some(Value::String(title)) => title.trim(),
        Some(_) => return Err("native: title must be a string".to_string()),
    };
    if title.is_empty() {
        return Ok(DEFAULT_TITLE.to_string());
    }
    if title.chars().count() > MAX_TITLE_LEN || title.chars().any(char::is_control) {
        return Err("native: invalid title".to_string());
    }
    Ok(title.to_string())
}

/// `args.path` as an absolute path. Says nothing about what is there.
fn parse_path(args: &Value) -> Result<PathBuf, String> {
    let text = args
        .get("path")
        .and_then(Value::as_str)
        .ok_or("native: path must be a string")?;
    if text.is_empty() || text.contains('\0') {
        return Err("native: invalid path".to_string());
    }
    let path = PathBuf::from(text);
    // A relative path would depend on the app's working directory, and could
    // start with `-` and be read as an option by the program it is handed to.
    if !path.is_absolute() {
        return Err(format!("native: not an absolute path: {text}"));
    }
    Ok(path)
}

/// Refuses anything that is not a directory right now. Symbolic links are
/// followed: a link to a directory is a directory.
fn existing_dir(path: PathBuf) -> Result<PathBuf, String> {
    match std::fs::metadata(&path) {
        Ok(meta) if meta.is_dir() => Ok(path),
        Ok(_) => Err(format!("native: not a folder: {}", path.display())),
        Err(error) => Err(format!("native: cannot open {}: {error}", path.display())),
    }
}

/// The program, and its arguments, that shows `dir` in the file manager.
/// `dir` is passed as one argument, never through a shell.
#[cfg_attr(not(desktop), allow(dead_code))]
fn reveal_command(dir: &Path) -> (&'static str, Vec<std::ffi::OsString>) {
    if cfg!(target_os = "macos") {
        // `-R`: select it in Finder. A plain `open` would launch a directory
        // that happens to be an application bundle.
        ("open", vec!["-R".into(), dir.into()])
    } else if cfg!(target_os = "windows") {
        // Explorer wants `/select,<path>` as a single argument.
        let mut select = std::ffi::OsString::from("/select,");
        select.push(dir);
        ("explorer", vec![select])
    } else {
        // No portable "select" exists; a directory handed to xdg-open opens
        // in the file manager.
        ("xdg-open", vec![dir.into()])
    }
}

/// The folder a dialog returned, as the text the UI sends to the daemon, whose
/// API takes paths as JSON strings.
#[cfg(desktop)]
fn chosen_path(folder: tauri_plugin_dialog::FilePath) -> Result<String, String> {
    folder
        .into_path()
        .map_err(|error| format!("native: {error}"))?
        .into_os_string()
        .into_string()
        .map_err(|_| "native: that folder's name is not valid Unicode".to_string())
}

#[cfg(desktop)]
mod os {
    use std::path::Path;

    use tauri_plugin_dialog::DialogExt;

    /// Shows the system folder dialog attached to `window`. `None`: cancelled.
    pub async fn pick_folder(
        window: &tauri::Window,
        title: String,
    ) -> Result<Option<String>, String> {
        let (sender, receiver) = tokio::sync::oneshot::channel();
        window
            .dialog()
            .file()
            .set_title(title)
            .set_parent(window)
            .pick_folder(move |folder| {
                let _ = sender.send(folder);
            });
        receiver
            .await
            .map_err(|_| "native: the folder dialog closed unexpectedly".to_string())?
            .map(super::chosen_path)
            .transpose()
    }

    pub fn reveal(dir: &Path) -> Result<(), String> {
        let (program, args) = super::reveal_command(dir);
        let mut child = std::process::Command::new(program)
            .args(args)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .map_err(|error| format!("native: could not start {program}: {error}"))?;
        // Reap it when it exits (they all return at once) without blocking.
        std::thread::spawn(move || {
            let _ = child.wait();
        });
        Ok(())
    }
}

#[cfg(not(desktop))]
mod os {
    use std::path::Path;

    const UNAVAILABLE: &str = "native: not available on this platform";

    pub async fn pick_folder(_: &tauri::Window, _: String) -> Result<Option<String>, String> {
        Err(UNAVAILABLE.to_string())
    }

    pub fn reveal(_: &Path) -> Result<(), String> {
        Err(UNAVAILABLE.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("workspace-native-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn title_defaults_and_is_bounded() {
        assert_eq!(parse_title(&json!({})).unwrap(), DEFAULT_TITLE);
        assert_eq!(
            parse_title(&json!({ "title": null })).unwrap(),
            DEFAULT_TITLE
        );
        assert_eq!(
            parse_title(&json!({ "title": "  " })).unwrap(),
            DEFAULT_TITLE
        );
        assert_eq!(
            parse_title(&json!({ "title": " Open a repository " })).unwrap(),
            "Open a repository"
        );
        assert!(parse_title(&json!({ "title": 3 })).is_err());
        assert!(parse_title(&json!({ "title": "a\nb" })).is_err());
        assert!(parse_title(&json!({ "title": "x".repeat(MAX_TITLE_LEN + 1) })).is_err());
    }

    #[test]
    fn reveal_needs_an_absolute_path() {
        for args in [
            json!({}),
            json!({ "path": 7 }),
            json!({ "path": "" }),
            json!({ "path": "relative/dir" }),
            json!({ "path": "-R" }),
            json!({ "path": "--args" }),
            json!({ "path": "~/code" }),
            json!({ "path": "https://example.com" }),
            json!({ "path": "file:///tmp" }),
            json!({ "path": "/tmp/a\0b" }),
        ] {
            assert!(parse_path(&args).is_err(), "{args}");
        }
        let dir = temp_dir();
        assert_eq!(
            parse_path(&json!({ "path": dir.to_str().unwrap() })).unwrap(),
            dir
        );
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn reveal_accepts_only_existing_directories() {
        let dir = temp_dir();
        let file = dir.join("run-me.sh");
        std::fs::write(&file, b"#!/bin/sh\n").unwrap();

        assert_eq!(existing_dir(dir.clone()).unwrap(), dir);
        let error = existing_dir(file).unwrap_err();
        assert!(error.contains("not a folder"), "{error}");
        let error = existing_dir(dir.join("missing")).unwrap_err();
        assert!(error.contains("cannot open"), "{error}");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn a_link_counts_as_what_it_points_to() {
        let dir = temp_dir();
        let file = dir.join("file");
        std::fs::write(&file, b"").unwrap();
        std::os::unix::fs::symlink(&file, dir.join("to-file")).unwrap();
        std::os::unix::fs::symlink(&dir, dir.join("to-dir")).unwrap();

        assert!(existing_dir(dir.join("to-file")).is_err());
        assert!(existing_dir(dir.join("to-dir")).is_ok());

        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn the_folder_is_one_argument_to_the_file_manager() {
        let dir = Path::new(if cfg!(windows) {
            r"C:\code\my repo; rm -rf"
        } else {
            "/code/my repo; rm -rf $(x)"
        });
        let (program, args) = reveal_command(dir);
        let last = args.last().unwrap().to_string_lossy().into_owned();
        assert!(last.ends_with(&*dir.to_string_lossy()), "{last}");
        if cfg!(target_os = "macos") {
            assert_eq!(program, "open");
            // Reveal, never launch: a folder can be an application bundle.
            assert_eq!(args, ["-R".into(), dir.as_os_str().to_owned()]);
        } else {
            assert_eq!(args.len(), 1);
        }
    }

    #[test]
    fn a_title_is_measured_in_characters() {
        // Two bytes each: a limit in bytes would refuse this one.
        let longest = "é".repeat(MAX_TITLE_LEN);
        assert_eq!(parse_title(&json!({ "title": longest })), Ok(longest));
    }

    #[cfg(unix)]
    #[test]
    fn the_chosen_folder_reaches_the_ui_as_a_plain_path() {
        use std::os::unix::ffi::OsStringExt;
        use tauri_plugin_dialog::FilePath;

        let path = |bytes: &[u8]| PathBuf::from(std::ffi::OsString::from_vec(bytes.to_vec()));
        assert_eq!(
            chosen_path(FilePath::Path(path("/code/my répo".as_bytes()))),
            Ok("/code/my répo".to_string())
        );
        // A dialog may answer with a file URL, whose escapes are undone.
        let url = url::Url::parse("file:///code/my%20repo").unwrap();
        assert_eq!(
            chosen_path(FilePath::Url(url)),
            Ok("/code/my repo".to_string())
        );
        let url = url::Url::parse("https://example.com/repo").unwrap();
        assert!(chosen_path(FilePath::Url(url)).is_err());
        // Never a mangled path to a folder that does not exist.
        let error = chosen_path(FilePath::Path(path(b"/code/\xff"))).unwrap_err();
        assert!(error.contains("not valid Unicode"), "{error}");
    }
}
