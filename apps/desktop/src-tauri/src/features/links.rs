//! `workspace://pair` links: how a phone gets what a QR code on the computer
//! says, from its own Camera app or a tapped link. iOS only: the scheme is
//! registered in `Info.ios.plist` (ADR-014).
//!
//! Actions (`invoke("links_cmd", { action, args })`):
//!
//! | action | args | returns |
//! |---|---|---|
//! | `take_pair` | none | the link that opened the app, once, or `null` |
//!
//! A link holds a one-time code. It is kept in memory until the UI takes it,
//! and is never logged. The event only says that there is one.

use std::sync::Mutex;

use serde_json::Value;
use tauri::{Emitter, Manager};

/// Emitted when a link arrived. No payload: the UI takes the link.
pub const OPENED_EVENT: &str = "links:pair";

const PAIR_PREFIX: &str = "workspace://pair?";
const MAX_LINK_LEN: usize = 2048;

pub fn is_pair_link(link: &str) -> bool {
    link.starts_with(PAIR_PREFIX) && link.len() <= MAX_LINK_LEN
}

/// The newest link nobody took yet.
#[derive(Default)]
pub struct Opened(Mutex<Option<String>>);

impl Opened {
    fn put(&self, link: &str) -> bool {
        if !is_pair_link(link) {
            return false;
        }
        *self.0.lock().unwrap_or_else(|e| e.into_inner()) = Some(link.to_string());
        true
    }

    fn take(&self) -> Option<String> {
        self.0.lock().unwrap_or_else(|e| e.into_inner()).take()
    }
}

/// The system opened the app with `links`. Any app or web page can cause this,
/// so nothing happens beyond asking the person (`features/mobile/PairScreen`).
#[cfg_attr(not(target_os = "ios"), allow(dead_code))]
pub fn opened(app: &tauri::AppHandle, links: &[tauri::Url]) {
    let state = app.state::<Opened>();
    if links.iter().any(|link| state.put(link.as_str())) {
        let _ = app.emit(OPENED_EVENT, ());
    }
}

/// `invoke("links_cmd", { action, args })`. Returns a JSON value or an error
/// message.
#[tauri::command]
pub fn links_cmd(opened: tauri::State<'_, Opened>, action: String) -> Result<Value, String> {
    match action.as_str() {
        "take_pair" => Ok(opened.take().map_or(Value::Null, Value::String)),
        _ => Err("links: unknown action".to_string()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_link_is_taken_once_and_the_newest_wins() {
        let opened = Opened::default();
        assert!(opened.put("workspace://pair?code=1"));
        assert!(opened.put("workspace://pair?code=2"));
        assert_eq!(opened.take().as_deref(), Some("workspace://pair?code=2"));
        assert_eq!(opened.take(), None);
    }

    #[test]
    fn other_links_are_left_alone() {
        let opened = Opened::default();
        let long = format!("{PAIR_PREFIX}{}", "x".repeat(MAX_LINK_LEN));
        for link in ["workspace://run?x", "https://pair?code=1", "", &long] {
            assert!(!opened.put(link));
        }
        assert_eq!(opened.take(), None);
    }

    /// What `PairCode.tsx` puts in the QR code must open the app.
    #[test]
    fn the_phone_app_registers_the_scheme() {
        let plist = include_str!("../../Info.ios.plist");
        let schemes = plist.split_once("<key>CFBundleURLSchemes</key>").unwrap().1;
        let schemes = schemes.split_once("</array>").unwrap().0;
        assert!(schemes.contains("<string>workspace</string>"));
    }
}
