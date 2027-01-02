//! The Tauri shell. On desktop it embeds the daemon on a random loopback port
//! and tells the UI where to find it; everything else the UI does goes over the
//! daemon's HTTP/WebSocket API, exactly as it would to a remote machine.
//!
//! The iPhone app is a project of its own, `apps/mobile` (ADR-022).
//!
//! Native-only capabilities (browser webviews, extra windows, folder dialogs) live in
//! `features/`, one file each.

mod features;

use serde::Serialize;
use tauri::Manager;

/// The embedded daemon's services, kept so that quitting can tell them.
#[cfg(desktop)]
type EmbeddedCore = std::sync::Arc<workspace_core::Core>;

/// Where the embedded daemon is listening. Returned to the UI by `daemon_info`.
#[derive(Clone, Serialize)]
struct DaemonInfo {
    url: String,
    token: String,
}

/// Fails when this build has no embedded daemon (mobile). The UI treats a
/// rejected `daemon_info` as "ask the user which daemon to connect to".
#[tauri::command]
fn daemon_info(app: tauri::AppHandle) -> Result<DaemonInfo, String> {
    app.try_state::<DaemonInfo>()
        .map(|info| info.inner().clone())
        .ok_or_else(|| "this build has no embedded daemon".to_string())
}

/// Prints `tracing` output (the embedded daemon's, and this crate's) in the
/// terminal that launched the app, and on desktop also into
/// `<app data dir>/logs/workspace.log` once that directory is known (see
/// `workspace_daemon::logging`). Same filter and defaults as `workspaced`:
/// set `RUST_LOG` to change it.
fn init_logging() {
    #[cfg(desktop)]
    workspace_daemon::logging::init();
    // `try_init`: a second call (tests, or an embedder that set its own
    // subscriber) must not panic.
    #[cfg(mobile)]
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,tower_http=warn".into()),
        )
        .try_init();
}

/// Starts the daemon inside this process, with its state in `data_dir`.
///
/// Everything that can fail at launch (owning the data dir, building the
/// services, binding the port) happens before this returns, so the caller can
/// refuse to start instead of showing a UI that says "Daemon offline" forever.
///
/// While another daemon uses `data_dir` this waits a few seconds for it to go.
#[cfg(desktop)]
fn start_embedded_daemon(
    data_dir: std::path::PathBuf,
) -> Result<(DaemonInfo, EmbeddedCore), String> {
    let fail = |error: &dyn std::fmt::Display| {
        format!(
            "could not start the embedded daemon (data directory {}): {error}",
            data_dir.display()
        )
    };

    workspace_daemon::data_lock::own(&data_dir).map_err(|error| match error.kind() {
        // Says all there is to say, to a person.
        std::io::ErrorKind::WouldBlock => error.to_string(),
        _ => fail(&error),
    })?;
    // Before the daemon does anything, so that what it does at startup
    // (resuming agents, linking worktrees) is in the file too.
    workspace_daemon::logging::open_file(&data_dir);

    // `/monitor-pr` in a chat runs it (ADR-025). First, so that an agent that
    // is carried on finds it.
    workspace_core::agents::skills::install_at_start();

    // `Core::new` must run inside a Tokio runtime: services may spawn tasks.
    let core: EmbeddedCore = std::sync::Arc::new(
        tauri::async_runtime::block_on(async { workspace_core::Core::new(data_dir.clone()) })
            .map_err(|error| fail(&error))?,
    );
    // Bind synchronously so the port is known before the UI asks for it.
    let listener = std::net::TcpListener::bind("127.0.0.1:0").map_err(|error| fail(&error))?;
    listener
        .set_nonblocking(true)
        .map_err(|error| fail(&error))?;
    let port = listener.local_addr().map_err(|error| fail(&error))?.port();
    // A fresh token per launch: other local processes cannot use the daemon.
    let token = uuid::Uuid::new_v4().simple().to_string();

    let serve_token = token.clone();
    let serve_core = core.clone();
    tauri::async_runtime::spawn(async move {
        let result = async {
            let listener = tokio::net::TcpListener::from_std(listener)?;
            // Off until the user switches it on (ADR-028).
            let phone = workspace_daemon::phone::Phone::start(serve_core.clone());
            let access = workspace_daemon::Access::embedded(serve_token, phone);
            workspace_daemon::serve_with(serve_core, listener, access).await
        }
        .await;
        match result {
            Ok(()) => tracing::error!("embedded daemon stopped"),
            Err(error) => tracing::error!(%error, "embedded daemon stopped"),
        }
    });

    let info = DaemonInfo {
        url: format!("http://127.0.0.1:{port}"),
        token,
    };
    Ok((info, core))
}

/// Says why there is no daemon, and ends the app once that has been read. An
/// error from Tauri's setup would be a crash without a word on the screen.
#[cfg(desktop)]
fn cannot_start(app: &tauri::AppHandle, error: &str) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

    tracing::error!("Workspace cannot start: {error}");
    // It has nothing to show.
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.hide();
    }
    let handle = app.clone();
    app.dialog()
        .message(error)
        .title("Workspace cannot start")
        .kind(MessageDialogKind::Error)
        .show(move |_| handle.exit(1));
}

/// The app is about to end, and the embedded daemon with it. Tells the daemon
/// first, so that the terminals and agents it is about to take down are
/// remembered as running and come back at the next launch.
#[cfg(desktop)]
fn shut_down_embedded_daemon(app: &tauri::AppHandle) {
    if let Some(core) = app.try_state::<EmbeddedCore>() {
        tauri::async_runtime::block_on(core.quit());
        tracing::info!("embedded daemon shut down");
    }
}

/// Label of the window declared in `tauri.conf.json`: the one with the shell.
const MAIN_WINDOW: &str = "main";

/// How long macOS takes to animate a window out of fullscreen.
#[cfg(desktop)]
const LEAVE_FULLSCREEN: std::time::Duration = std::time::Duration::from_millis(1000);

/// What a close request (red button, Cmd+W) does to a window.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum CloseAction {
    /// Destroy the window: the default.
    Close,
    /// Keep the window and its webview alive, just out of sight.
    Hide,
    /// As `Hide`, but leave fullscreen first: hiding a fullscreen window
    /// leaves its empty Space on screen.
    LeaveFullscreenThenHide,
}

/// Closing the main window must not take the embedded daemon (and with it every
/// terminal and running agent) down, and must not strand the app without its
/// shell. Where the app can be brought back without a window (`can_reopen`:
/// the macOS Dock icon) the main window is hidden instead of destroyed; its
/// webview keeps running, so notifications keep arriving. Elsewhere, and for
/// every other window, closing closes.
fn on_close(label: &str, can_reopen: bool, fullscreen: bool) -> CloseAction {
    match (label == MAIN_WINDOW && can_reopen, fullscreen) {
        (false, _) => CloseAction::Close,
        (true, false) => CloseAction::Hide,
        (true, true) => CloseAction::LeaveFullscreenThenHide,
    }
}

/// Whether a Dock icon click should bring the main window back: yes when it is
/// hidden, and yes when nothing at all is on screen (it may be minimised).
/// A visible main window among other visible windows is left where it is.
fn reveal_main_on_reopen(main_visible: bool, has_visible_windows: bool) -> bool {
    !main_visible || !has_visible_windows
}

/// True where a windowless app can be brought back: the macOS Dock icon.
/// Other desktops have no equivalent here (no tray icon), so hiding the main
/// window there would leave an invisible process.
const CAN_REOPEN: bool = cfg!(target_os = "macos");

#[cfg(desktop)]
fn handle_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    let tauri::WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    let fullscreen = window.is_fullscreen().unwrap_or(false);
    let action = on_close(window.label(), CAN_REOPEN, fullscreen);
    if action == CloseAction::Close {
        return;
    }
    api.prevent_close();
    let hide = |window: &tauri::Window| {
        if let Err(error) = window.hide() {
            tracing::warn!(%error, "could not hide the main window");
        }
    };
    if action == CloseAction::LeaveFullscreenThenHide {
        let _ = window.set_fullscreen(false);
        let window = window.clone();
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(LEAVE_FULLSCREEN).await;
            hide(&window);
        });
    } else {
        hide(window);
    }
}

/// Dock icon click (`applicationShouldHandleReopen`): bring the main window
/// back if closing it hid it.
#[cfg(target_os = "macos")]
fn handle_reopen(app: &tauri::AppHandle, has_visible_windows: bool) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else {
        return;
    };
    let main_visible = window.is_visible().unwrap_or(false);
    if !reveal_main_on_reopen(main_visible, has_visible_windows) {
        return;
    }
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if let Err(error) = window.show().and_then(|()| window.set_focus()) {
        tracing::warn!(%error, "could not show the main window");
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logging();

    // On macOS this replaces the default menu: see `features::windows::menu`.
    let builder = features::windows::with_app_menu(tauri::Builder::default())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // Phones and tablets run no daemon of their own.
            #[cfg(desktop)]
            {
                let data_dir = app.path().app_data_dir()?;
                let (info, core) = match start_embedded_daemon(data_dir) {
                    Ok(started) => started,
                    Err(error) => {
                        cannot_start(app.handle(), &error);
                        return Ok(());
                    }
                };
                tracing::info!(url = %info.url, "embedded daemon listening");
                app.manage(info);
                app.manage(core);
                features::windows::focus_first_page(app.handle());
                features::updates::on_launch(app.handle());
            }
            #[cfg(mobile)]
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon_info,
            features::browser::browser_cmd,
            features::native::native_cmd,
            features::secrets::secrets_cmd,
            features::updates::updates_cmd,
            features::windows::windows_cmd,
        ]);
    // The dialog and updater plugins are used from Rust only
    // (`features::native`, `features::updates`): the UI is granted no
    // permission of theirs.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(features::updates::plugin())
        .on_window_event(handle_window_event);

    #[cfg_attr(mobile, allow(unused_mut))]
    let mut context = tauri::generate_context!();
    #[cfg(desktop)]
    features::updates::configure(&mut context);

    builder
        .build(context)
        .expect("error while building Workspace")
        // Quit (Cmd+Q, the app menu) is not intercepted: it ends the process,
        // and the embedded daemon with it. The daemon is told just before. The
        // restart after an update ends the process the same way.
        .run(|app, event| {
            #[cfg(desktop)]
            if matches!(event, tauri::RunEvent::Exit) {
                shut_down_embedded_daemon(app);
            }
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows,
                ..
            } = event
            {
                handle_reopen(app, has_visible_windows);
            }
            #[cfg(not(target_os = "macos"))]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closing_main_hides_it_where_the_app_can_be_reopened() {
        assert_eq!(on_close("main", true, false), CloseAction::Hide);
        assert_eq!(
            on_close("main", true, true),
            CloseAction::LeaveFullscreenThenHide
        );
    }

    #[test]
    fn closing_main_closes_where_nothing_could_bring_it_back() {
        assert_eq!(on_close("main", false, false), CloseAction::Close);
        assert_eq!(on_close("main", false, true), CloseAction::Close);
    }

    #[test]
    fn other_windows_always_close() {
        for label in ["panel:terminal", "panel:main", "widget:agents", "Main", ""] {
            for fullscreen in [false, true] {
                assert_eq!(on_close(label, true, fullscreen), CloseAction::Close);
                assert_eq!(on_close(label, false, fullscreen), CloseAction::Close);
            }
        }
    }

    #[test]
    fn the_main_label_is_the_one_in_tauri_conf() {
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(conf["app"]["windows"][0]["label"], MAIN_WINDOW);
    }

    #[test]
    fn dock_click_reveals_a_hidden_or_lone_minimised_main_window() {
        // Hidden behind a visible widget: the only way back to the shell.
        assert!(reveal_main_on_reopen(false, true));
        // Hidden, nothing else open.
        assert!(reveal_main_on_reopen(false, false));
        // Nothing on screen at all (main is minimised).
        assert!(reveal_main_on_reopen(true, false));
        // Already on screen: leave the window order alone.
        assert!(!reveal_main_on_reopen(true, true));
    }

    /// The value of a top-level string key in an XML property list.
    fn plist_string<'a>(plist: &'a str, key: &str) -> Option<&'a str> {
        let rest = plist.split_once(&format!("<key>{key}</key>"))?.1;
        let rest = rest.trim_start().strip_prefix("<string>")?;
        Some(rest.split_once("</string>")?.0)
    }

    #[test]
    fn info_plist_says_why_the_app_wants_the_microphone() {
        // Without this key macOS denies `getUserMedia` outright, with no prompt.
        let plist = include_str!("../Info.plist");
        let reason = plist_string(plist, "NSMicrophoneUsageDescription").unwrap_or_default();
        assert!(
            reason.trim().len() >= 10,
            "Info.plist needs a real NSMicrophoneUsageDescription, found {reason:?}"
        );
    }

    #[test]
    fn a_signed_build_may_use_the_microphone() {
        // Under the hardened runtime, which notarizing needs, Info.plist is not
        // enough: without this entitlement macOS denies the microphone.
        let conf: serde_json::Value =
            serde_json::from_str(include_str!("../tauri.conf.json")).unwrap();
        assert_eq!(
            conf["bundle"]["macOS"]["entitlements"],
            "Entitlements.plist"
        );
        let after = include_str!("../Entitlements.plist")
            .split_once("<key>com.apple.security.device.audio-input</key>")
            .map(|(_, rest)| rest.trim_start());
        assert!(after.is_some_and(|rest| rest.starts_with("<true/>")));
    }

    #[cfg(desktop)]
    fn temp_dir(name: &str) -> std::path::PathBuf {
        std::env::temp_dir().join(format!("workspace-{name}-{}", uuid::Uuid::new_v4()))
    }

    /// The daemon's whole response to one request.
    #[cfg(desktop)]
    fn get(info: &DaemonInfo, path: &str, token: Option<&str>) -> String {
        use std::io::{Read, Write};

        let address = info.url.strip_prefix("http://").unwrap();
        let mut stream = std::net::TcpStream::connect(address).unwrap();
        stream
            .set_read_timeout(Some(std::time::Duration::from_secs(10)))
            .unwrap();
        let authorization = token.map_or(String::new(), |token| {
            format!("Authorization: Bearer {token}\r\n")
        });
        write!(
            stream,
            "GET {path} HTTP/1.1\r\nHost: localhost\r\n{authorization}Connection: close\r\n\r\n"
        )
        .unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        response
    }

    #[cfg(desktop)]
    #[test]
    fn daemon_that_cannot_use_its_data_dir_fails_at_launch() {
        // A data dir underneath a regular file can never be created.
        let dir = temp_dir("blocked");
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("not-a-directory");
        std::fs::write(&file, b"").unwrap();

        let error = start_embedded_daemon(file.join("data"))
            .err()
            .expect("an unusable data dir must fail the launch");
        assert!(error.contains("embedded daemon"), "{error}");
        assert!(error.contains("not-a-directory"), "{error}");

        std::fs::remove_dir_all(&dir).unwrap();
    }

    /// Another copy of the app, or `workspaced`, on the same data.
    #[cfg(desktop)]
    #[test]
    fn a_data_dir_in_use_is_waited_for_and_then_named_in_plain_words() {
        let dir = temp_dir("in-use");
        std::fs::create_dir_all(&dir).unwrap();
        let other = std::fs::File::create(dir.join("daemon.lock")).unwrap();
        other.lock().unwrap();
        let error = start_embedded_daemon(dir.clone()).err().unwrap();
        assert!(error.starts_with("another Workspace is using"), "{error}");
        assert!(!dir.join("logs").exists(), "it wrote there");

        let start = std::thread::spawn({
            let dir = dir.clone();
            move || start_embedded_daemon(dir).is_ok()
        });
        std::thread::sleep(std::time::Duration::from_millis(100));
        assert!(!start.is_finished());
        drop(other);
        assert!(start.join().unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(desktop)]
    #[test]
    fn daemon_answers_on_the_url_it_reports() {
        let dir = temp_dir("daemon");
        let (info, _core) = start_embedded_daemon(dir.clone()).unwrap();
        assert_eq!(info.token.len(), 32);

        let response = get(&info, "/health", None);
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[cfg(desktop)]
    #[test]
    fn only_the_token_of_this_launch_opens_the_daemon() {
        let dirs = [temp_dir("first"), temp_dir("second")];
        let (first, _first_core) = start_embedded_daemon(dirs[0].clone()).unwrap();
        let (second, _second_core) = start_embedded_daemon(dirs[1].clone()).unwrap();
        // Loopback only, and each launch on its own port with its own token.
        assert!(first.url.starts_with("http://127.0.0.1:"), "{}", first.url);
        assert_ne!(first.url, second.url);
        assert_ne!(first.token, second.token);

        let status = |token| {
            let response = get(&first, "/api/terminal", token);
            response.split(' ').nth(1).unwrap_or_default().to_string()
        };
        assert_eq!(status(Some(&first.token)), "200");
        assert_eq!(status(None), "401");
        assert_eq!(status(Some(&second.token)), "401");

        for dir in dirs {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    /// Off: a launch must not open anything to other devices by itself.
    #[cfg(desktop)]
    #[test]
    fn the_embedded_daemon_offers_phone_access_and_has_it_off() {
        let dir = temp_dir("phone");
        let (info, _core) = start_embedded_daemon(dir.clone()).unwrap();
        let response = get(&info, "/api/network/phone", Some(&info.token));
        assert!(response.starts_with("HTTP/1.1 200"), "{response}");
        assert!(response.contains(r#""on":false,"port":null"#), "{response}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn daemon_info_has_the_fields_the_ui_reads() {
        let info = DaemonInfo {
            url: "http://127.0.0.1:7433".into(),
            token: "secret".into(),
        };
        assert_eq!(
            serde_json::to_value(info).unwrap(),
            serde_json::json!({ "url": "http://127.0.0.1:7433", "token": "secret" })
        );
    }
}
