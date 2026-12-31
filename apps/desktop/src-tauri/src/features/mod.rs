//! Native-only features. Each file exposes one Tauri command that dispatches
//! on `action`, so a feature pull request never edits the shared
//! `invoke_handler` list in `lib.rs`.
//!
//! From the UI: `invoke("<feature>_cmd", { action: "open", args: { ... } })`.

pub mod browser;
pub mod links;
pub mod native;
pub mod scan;
pub mod secrets;
pub mod windows;
