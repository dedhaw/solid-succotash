//! The Tauri shell. On desktop it embeds the daemon on a random loopback port
//! and tells the UI where to find it; everything else the UI does goes over the
//! daemon's HTTP/WebSocket API, exactly as it would to a remote machine.
//!
//! On mobile there is no embedded daemon: the app is a remote control for a
//! daemon on another machine, and `daemon_info` reports that none exists.
//!
//! Native-only capabilities (browser webviews, extra windows) live in
//! `features/`, one file each.

mod features;

use serde::Serialize;
use tauri::Manager;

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

#[cfg(desktop)]
fn start_embedded_daemon(app: &tauri::App) -> Result<DaemonInfo, Box<dyn std::error::Error>> {
    let data_dir = app.path().app_data_dir()?;
    // Bind synchronously so the port is known before the UI asks for it.
    let listener = std::net::TcpListener::bind("127.0.0.1:0")?;
    listener.set_nonblocking(true)?;
    let port = listener.local_addr()?.port();
    // A fresh token per launch: other local processes cannot use the daemon.
    let token = uuid::Uuid::new_v4().simple().to_string();

    let serve_token = token.clone();
    tauri::async_runtime::spawn(async move {
        let result = async {
            let core = std::sync::Arc::new(
                workspace_core::Core::new(data_dir).map_err(std::io::Error::other)?,
            );
            let listener = tokio::net::TcpListener::from_std(listener)?;
            workspace_daemon::serve(core, listener, Some(serve_token)).await
        }
        .await;
        if let Err(error) = result {
            tracing::error!(%error, "embedded daemon stopped");
        }
    });

    Ok(DaemonInfo {
        url: format!("http://127.0.0.1:{port}"),
        token,
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // On macOS this replaces the default menu: see `features::windows::menu`.
    features::windows::with_app_menu(tauri::Builder::default())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            // Phones and tablets run no daemon of their own.
            #[cfg(desktop)]
            app.manage(start_embedded_daemon(app)?);
            #[cfg(desktop)]
            features::windows::focus_first_page(app.handle());
            #[cfg(mobile)]
            let _ = app;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            daemon_info,
            features::browser::browser_cmd,
            features::windows::windows_cmd,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Workspace");
}
