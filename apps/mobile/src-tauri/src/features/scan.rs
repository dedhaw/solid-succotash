//! Scans a pairing QR code with the camera. iOS only (ADR-014).
//!
//! Actions (`invoke("scan_cmd", { action })`):
//!
//! | action | returns |
//! |---|---|
//! | `scan` | the pairing link, or `null` when the code was something else |
//! | `cancel` | `null`; a running `scan` ends with the error `cancelled` |
//!
//! `scan` fails with one of [`Failure`]'s codes. The camera picture is behind
//! the page, so the UI makes itself see-through (`features/mobile/Scanner.tsx`).
//!
//! The camera is Tauri's barcode scanner plugin, but only its native half: the
//! plugin itself is not installed, so the page cannot call it (ADR-008). It
//! never sees what a code says unless it is a pairing link.

use serde_json::Value;

use super::links::is_pair_link;

/// Why there is no scan. The UI has the words.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
enum Failure {
    /// The person did not allow the camera.
    Denied,
    Cancelled,
    /// No camera, as in the simulator, or not a phone.
    Unavailable,
}

impl Failure {
    fn code(self) -> String {
        match self {
            Failure::Denied => "denied",
            Failure::Cancelled => "cancelled",
            Failure::Unavailable => "unavailable",
        }
        .to_string()
    }
}

/// `invoke("scan_cmd", { action })`. Returns a JSON value or an error code.
#[tauri::command]
pub async fn scan_cmd(app: tauri::AppHandle, action: String) -> Result<Value, String> {
    match action.as_str() {
        "scan" => camera::scan(&app)
            .await
            .map(only_pair_link)
            .map_err(Failure::code),
        "cancel" => {
            camera::cancel(&app).await;
            Ok(Value::Null)
        }
        _ => Err("scan: unknown action".to_string()),
    }
}

fn only_pair_link(content: String) -> Value {
    if is_pair_link(&content) {
        Value::String(content)
    } else {
        Value::Null
    }
}

#[cfg(target_os = "ios")]
pub use camera::plugin;

#[cfg(target_os = "ios")]
mod camera {
    use std::sync::atomic::{AtomicBool, Ordering};

    use serde::Deserialize;
    use serde_json::json;
    use tauri::plugin::{Builder, PluginHandle, TauriPlugin};
    use tauri::{AppHandle, Manager, Wry};
    // Links the native half.
    use tauri_plugin_barcode_scanner as _;

    use super::Failure;

    tauri::ios_plugin_binding!(init_plugin_barcode_scanner);

    struct Camera {
        plugin: PluginHandle<Wry>,
        /// Set by `cancel`, for a scan that is not under way yet: the person is
        /// still being asked about the camera.
        cancelled: AtomicBool,
    }

    #[derive(Deserialize)]
    struct Permission {
        camera: String,
    }

    #[derive(Deserialize)]
    struct Scanned {
        #[serde(default)]
        content: String,
    }

    /// Has no commands: the page cannot reach the camera through it.
    pub fn plugin() -> TauriPlugin<Wry> {
        Builder::new("scan")
            .setup(|app, api| {
                app.manage(Camera {
                    plugin: api.register_ios_plugin(init_plugin_barcode_scanner)?,
                    cancelled: AtomicBool::new(false),
                });
                Ok(())
            })
            .build()
    }

    pub async fn scan(app: &AppHandle) -> Result<String, Failure> {
        let state = app.state::<Camera>();
        let camera = &state.plugin;
        state.cancelled.store(false, Ordering::SeqCst);
        // Asks the first time, and answers at once after that.
        let allowed = camera
            .run_mobile_plugin_async::<Permission>("requestPermissions", json!({}))
            .await
            .map_err(|_| Failure::Unavailable)?;
        if allowed.camera != "granted" {
            return Err(Failure::Denied);
        }
        // Else the camera would run with nothing on the screen that says so.
        if state.cancelled.load(Ordering::SeqCst) {
            return Err(Failure::Cancelled);
        }
        let options = json!({ "formats": ["QR_CODE"], "windowed": true });
        match camera
            .run_mobile_plugin_async::<Scanned>("scan", options)
            .await
        {
            Ok(scanned) => Ok(scanned.content),
            Err(error) if error.to_string().contains("cancelled") => Err(Failure::Cancelled),
            Err(error) => {
                tracing::warn!(%error, "could not scan");
                Err(Failure::Unavailable)
            }
        }
    }

    pub async fn cancel(app: &AppHandle) {
        let state = app.state::<Camera>();
        state.cancelled.store(true, Ordering::SeqCst);
        let _ = state
            .plugin
            .run_mobile_plugin_async::<serde_json::Value>("cancel", json!({}))
            .await;
    }
}

#[cfg(not(target_os = "ios"))]
mod camera {
    use super::Failure;

    pub async fn scan(_: &tauri::AppHandle) -> Result<String, Failure> {
        Err(Failure::Unavailable)
    }

    pub async fn cancel(_: &tauri::AppHandle) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_page_gets_pairing_links_only() {
        let link = "workspace://pair?url=x&code=y";
        assert_eq!(only_pair_link(link.into()), Value::String(link.into()));
        for other in ["https://example.com", "WIFI:S:home;P:sesame;;", ""] {
            assert_eq!(only_pair_link(other.into()), Value::Null);
        }
    }

    #[test]
    fn the_codes_are_the_ones_the_ui_has_words_for() {
        let ui = include_str!("../../../../../packages/ui/src/features/mobile/Scanner.tsx");
        for failure in [Failure::Denied, Failure::Cancelled, Failure::Unavailable] {
            assert!(
                ui.contains(&format!("\n  {}:", failure.code())),
                "{failure:?}"
            );
        }
    }

    #[test]
    fn the_phone_app_says_why_it_wants_the_camera() {
        // Without this key iOS ends the app when it asks for the camera.
        let plist = include_str!("../../Info.ios.plist");
        let reason = plist.split_once("<key>NSCameraUsageDescription</key>");
        let reason = reason.unwrap().1.trim_start();
        assert!(reason.starts_with("<string>Workspace"), "{reason}");
    }
}
