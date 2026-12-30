//! Wire types for the `worktrees` feature (`/api/worktrees`).
//!
//! The TypeScript mirror is `apps/desktop/src/features/worktrees/api.ts`.

use serde::{Deserialize, Serialize};

/// A git repository the user registered with the daemon.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Repo {
    /// Stable id, used in URLs and request bodies.
    pub id: String,
    /// Absolute path of the repository's main worktree (or of the bare
    /// repository), on the daemon's machine.
    pub path: String,
    /// Last path component, for display.
    pub name: String,
}

/// One worktree of a repository, as `git worktree list` reports it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Worktree {
    /// Id of the [`Repo`] this worktree belongs to.
    pub repo: String,
    /// Absolute path on the daemon's machine.
    pub path: String,
    /// Short branch name (`main`, not `refs/heads/main`). `None` when the
    /// HEAD is detached or the entry is a bare repository.
    pub branch: Option<String>,
    /// Full commit id of HEAD. `None` for a bare repository.
    pub head: Option<String>,
    pub detached: bool,
    pub bare: bool,
    pub locked: bool,
    /// The worktree's directory is gone; `git worktree prune` would drop it.
    pub prunable: bool,
    /// True for the repository's main worktree, which cannot be removed.
    pub main: bool,
    /// True when the worktree has uncommitted or untracked changes.
    pub dirty: bool,
}

/// A repository together with its worktrees. One per repository in
/// `GET /api/worktrees`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoWorktrees {
    pub repo: Repo,
    pub worktrees: Vec<Worktree>,
    /// Set when the worktrees could not be listed (for example the
    /// repository was deleted from disk). `worktrees` is empty then.
    pub error: Option<String>,
}

/// Body of `POST /api/worktrees/repos`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddRepo {
    /// Path of the repository, or of any directory inside it: absolute, or
    /// starting with `~/` for the home directory of the daemon's user.
    pub path: String,
}

/// Body of `POST /api/worktrees`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateWorktree {
    /// Id of the [`Repo`].
    pub repo: String,
    /// Branch to check out in the new worktree.
    pub branch: String,
    /// `true`: create the branch (fails if it exists). `false`: check out an
    /// existing branch. Omitted: check out the local branch if there is one,
    /// else track the branch of that name if exactly one remote has it and no
    /// `base` was given, else create it.
    #[serde(default)]
    pub new_branch: Option<bool>,
    /// What a new branch starts from (branch, tag or commit). Defaults to the
    /// main worktree's HEAD. Ignored for an existing branch.
    #[serde(default)]
    pub base: Option<String>,
    /// Path for the worktree, absolute or starting with `~/`. Defaults to a
    /// sibling of the repository: `<parent>/<repo name>-<branch>`.
    #[serde(default)]
    pub path: Option<String>,
}

/// Query of `DELETE /api/worktrees`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RemoveWorktree {
    /// Id of the [`Repo`].
    pub repo: String,
    /// Absolute path of the worktree to remove.
    pub path: String,
    /// Remove even with uncommitted changes or a lock.
    #[serde(default)]
    pub force: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn create_worktree_needs_only_repo_and_branch() {
        let request: CreateWorktree =
            serde_json::from_str(r#"{ "repo": "r1", "branch": "feature" }"#).unwrap();
        assert_eq!(request.new_branch, None);
        assert_eq!(request.base, None);
        assert_eq!(request.path, None);
    }

    #[test]
    fn remove_worktree_defaults_to_not_forcing() {
        let request: RemoveWorktree =
            serde_json::from_str(r#"{ "repo": "r1", "path": "/x" }"#).unwrap();
        assert!(!request.force);
    }
}
