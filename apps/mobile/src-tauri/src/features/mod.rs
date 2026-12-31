//! Native-only features. Each file exposes one Tauri command that dispatches
//! on `action`, as in the desktop app.
//!
//! From the UI: `invoke("<feature>_cmd", { action: "open", args: { ... } })`.

pub mod links;
pub mod not_here;
pub mod scan;
pub mod secrets;
