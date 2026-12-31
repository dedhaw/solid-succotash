//! What the shared UI also asks of the Mac app, and a phone does not have. The
//! UI knows these answers: the browser panel then uses a frame, and the Windows
//! settings say that no window is open.

use serde_json::Value;

/// A phone runs no daemon. The UI then asks which machine to connect to.
#[tauri::command]
pub fn daemon_info() -> Result<Value, String> {
    Err("this build has no embedded daemon".to_string())
}

/// Pages as webviews of their own (`browser_cmd` of the Mac app).
#[tauri::command]
pub fn browser_cmd() -> Result<Value, String> {
    // `BrowserView.tsx` looks for these words.
    Err("browser: embedded pages are not available on this platform".to_string())
}

/// More windows (`windows_cmd` of the Mac app).
#[tauri::command]
pub fn windows_cmd(action: String) -> Result<Value, String> {
    match action.as_str() {
        "list" => Ok(Value::Array(Vec::new())),
        _ => Err("windows: not available on this platform".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_browser_panel_knows_the_answer() {
        let ui = include_str!("../../../../../packages/ui/src/features/browser/BrowserView.tsx");
        let words = "not available on this platform";
        assert!(ui.contains(&format!("text.includes(\"{words}\")")));
        assert!(browser_cmd().unwrap_err().contains(words));
    }

    #[test]
    fn no_window_is_open_and_none_can_be() {
        assert_eq!(windows_cmd("list".into()), Ok(serde_json::json!([])));
        assert!(windows_cmd("open".into()).is_err());
    }
}
