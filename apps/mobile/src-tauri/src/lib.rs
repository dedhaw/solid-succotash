//! The iPhone app's shell. It runs no daemon (ADR-005): the UI in it connects
//! to one on another machine, over the daemon's HTTP/WebSocket API.
//!
//! What only a phone has (pairing links, the camera, the Keychain) lives in
//! `features/`, one file each. The Mac app is `apps/desktop`.

mod features;

/// Prints `tracing` output in the terminal that launched the app. Set
/// `RUST_LOG` to change what is printed.
fn init_logging() {
    // `try_init`: a second call must not panic.
    let _ = tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| "info,tower_http=warn".into()),
        )
        .try_init();
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    init_logging();

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        // Before the app is built: a link can be what starts it.
        .manage(features::links::Opened::default())
        .invoke_handler(tauri::generate_handler![
            features::links::links_cmd,
            features::not_here::browser_cmd,
            features::not_here::daemon_info,
            features::not_here::windows_cmd,
            features::scan::scan_cmd,
            features::secrets::secrets_cmd,
        ]);

    #[cfg(target_os = "ios")]
    let builder = builder.plugin(features::scan::plugin());

    builder
        .build(tauri::generate_context!())
        .expect("error while building Workspace")
        .run(|app, event| {
            #[cfg(target_os = "ios")]
            if let tauri::RunEvent::Opened { urls } = &event {
                features::links::opened(app, urls);
            }
            #[cfg(not(target_os = "ios"))]
            let _ = (app, event);
        });
}

#[cfg(test)]
mod tests {
    #[test]
    fn the_phone_app_has_no_daemon() {
        let manifest = include_str!("../Cargo.toml");
        for line in manifest.lines().filter(|line| !line.starts_with('#')) {
            assert!(!line.starts_with("workspace-core"), "{line}");
            assert!(!line.starts_with("workspace-daemon"), "{line}");
        }
    }

    #[test]
    fn the_phone_app_may_use_plain_http() {
        // Without this key iOS blocks http:// to a VPN address, which the UI
        // can only report as "couldn't reach".
        let plist = include_str!("../Info.ios.plist");
        let value = plist
            .split_once("<key>NSAllowsArbitraryLoadsInWebContent</key>")
            .map(|(_, rest)| rest.trim_start());
        assert!(value.is_some_and(|value| value.starts_with("<true/>")));
    }

    #[test]
    fn the_phone_app_says_why_it_wants_the_microphone() {
        // Without this key iOS ends the app when dictation asks for it.
        let plist = include_str!("../Info.ios.plist");
        let reason = plist.split_once("<key>NSMicrophoneUsageDescription</key>");
        let reason = reason.unwrap().1.trim_start();
        assert!(reason.starts_with("<string>Workspace"), "{reason}");
    }
}
