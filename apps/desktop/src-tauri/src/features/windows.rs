//! Slot for the `windows` feature, filled in by its pull request.

use serde_json::Value;

/// `invoke("windows_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub async fn windows_cmd(
    _app: tauri::AppHandle,
    action: String,
    _args: Value,
) -> Result<Value, String> {
    Err(format!("windows: unknown action {action:?}"))
}
