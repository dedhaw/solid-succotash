//! The slash commands each provider's CLI last listed, per worktree.
//!
//! Only a running CLI can say them, and after the daemon starts most chats
//! are asleep. So the lists are also kept in `data_dir/agents/commands.json`,
//! and the `/` menu is not empty until a chat is woken.

use std::path::PathBuf;
use std::sync::{Arc, Mutex as StdMutex};

use serde::{Deserialize, Serialize};
use workspace_protocol::agents::ChatCommand;

/// Lists kept. Past it the one given longest ago goes.
const MAX_LISTS: usize = 40;

#[derive(Default)]
pub(super) struct CommandLists {
    /// The one given last at the end.
    lists: StdMutex<Vec<CommandList>>,
    /// Where they are kept. `None`: in memory only.
    file: Option<PathBuf>,
    /// Held while the file is written, so that an older copy never lands
    /// after a newer one.
    writing: StdMutex<()>,
}

#[derive(Clone, PartialEq, Serialize, Deserialize)]
struct CommandList {
    provider: String,
    worktree: String,
    commands: Vec<ChatCommand>,
}

impl CommandLists {
    /// The lists kept in `file`, or none if it is not there or damaged.
    pub fn load(file: PathBuf) -> Self {
        let lists = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        Self {
            lists: StdMutex::new(lists),
            file: Some(file),
            writing: StdMutex::new(()),
        }
    }

    /// Keeps `commands` as the newest list, in place of the one this
    /// provider gave for this worktree before.
    pub fn set(self: &Arc<Self>, provider: &str, worktree: &str, commands: Vec<ChatCommand>) {
        let new = CommandList {
            provider: provider.to_string(),
            worktree: worktree.trim_end_matches('/').to_string(),
            commands,
        };
        {
            let mut lists = self.lists.lock().unwrap();
            if lists.last() == Some(&new) {
                return;
            }
            lists.retain(|list| !(list.provider == new.provider && list.worktree == new.worktree));
            lists.push(new);
            let excess = lists.len().saturating_sub(MAX_LISTS);
            lists.drain(..excess);
        }
        // The caller holds a chat's state locked: the disk is not waited for.
        if self.file.is_some() {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let this = self.clone();
                runtime.spawn_blocking(move || this.save());
            }
        }
    }

    /// Writes the lists as they are now.
    pub fn save(&self) {
        let Some(file) = &self.file else { return };
        let _writing = self.writing.lock().unwrap();
        let lists = self.lists.lock().unwrap().clone();
        if let Err(error) = super::housekeeping::write_json(file, &lists) {
            tracing::warn!(%error, "could not keep the slash commands");
        }
    }

    /// The list for this worktree; else the newest one the provider gave for
    /// any worktree, which has at least its built-in and personal commands;
    /// else nothing.
    pub fn get(&self, provider: &str, worktree: &str) -> Vec<ChatCommand> {
        let worktree = worktree.trim_end_matches('/');
        let lists = self.lists.lock().unwrap();
        let of_provider = || lists.iter().rev().filter(|list| list.provider == provider);
        of_provider()
            .find(|list| list.worktree == worktree)
            .or_else(|| of_provider().next())
            .map(|list| list.commands.clone())
            .unwrap_or_default()
    }
}
