//! Wire types shared by the daemon, the relay and every client.
//!
//! One module per feature. A feature pull request edits only its own module.
//! The TypeScript mirror of each module lives next to the feature's UI in
//! `packages/ui/src/features/<feature>/`.

pub mod agents;
pub mod changes;
pub mod event;
pub mod fs;
pub mod lsp;
pub mod models;
pub mod network;
pub mod notify;
pub mod pair;
pub mod relay;
pub mod search;
pub mod statusline;
pub mod terminal;
pub mod worktrees;

pub use event::{ApiError, Event, Health};
