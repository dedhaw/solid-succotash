//! The Tauri shell. It embeds the daemon on a random loopback port and tells
//! the UI where to find it; everything else the UI does goes over the daemon's
//! HTTP/WebSocket API, exactly as it would to a remote machine.
//!
//! Native-only capabilities (browser webviews, extra windows) live in
//! `features/`, one file each.

mod features;

use std::sync::Arc;

use serde::Serialize;
use tauri::Manager;
use workspace_core::Core;

/// Where the embedded daemon is listening. Returned to the UI by `daemon_info`.
#[derive(Clone, Serialize)]
struct DaemonInfo {
    url: String,
    token: String,
}

#[tauri::command]
fn daemon_info(info: tauri::State<'_, DaemonInfo>) -> DaemonInfo {
    info.inner().clone()
}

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
            let core = Arc::new(Core::new(data_dir).map_err(std::io::Error::other)?);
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
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let info = start_embedded_daemon(app)?;
            app.manage(info);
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
