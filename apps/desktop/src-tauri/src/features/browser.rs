//! Slot for the `browser` feature, filled in by its pull request.

use serde_json::Value;

/// `invoke("browser_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub async fn browser_cmd(
    _app: tauri::AppHandle,
    action: String,
    _args: Value,
) -> Result<Value, String> {
    Err(format!("browser: unknown action {action:?}"))
}
