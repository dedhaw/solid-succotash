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
    /// Whether the worktree is one of the user's workspaces: the main
    /// worktree, one made through the daemon, one an agent started in the app
    /// made, or one the user chose to show (`POST /api/worktrees/show`).
    /// False for every other worktree git lists (made by hand in a terminal
    /// or by another tool): clients list those only where the user manages
    /// worktrees.
    #[serde(default)]
    pub shown: bool,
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

/// Body of `POST /api/worktrees/show` and `POST /api/worktrees/hide`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ShowWorktree {
    /// Absolute path of a worktree of a registered repository.
    pub path: String,
}

/// Who made a worktree.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Origin {
    /// Made through the daemon (`POST /api/worktrees`).
    App,
    /// Made some other way: `git worktree add` in a terminal, an agent, or
    /// another tool.
    External,
}

/// Payload of the `worktrees` / `created` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeCreated {
    /// Path of the repository's main worktree, as in [`Repo::path`].
    pub repo: String,
    /// Id of the [`Repo`].
    pub repo_id: String,
    /// Absolute path of the new worktree.
    pub path: String,
    /// Short branch name. `None` when the HEAD is detached.
    pub branch: Option<String>,
    pub origin: Origin,
    /// As [`Worktree::shown`]: true for one the app made, false for one made
    /// some other way (until an agent of the app is found to have made it, or
    /// the user shows it; `changed` follows then).
    #[serde(default)]
    pub shown: bool,
    /// Path of every worktree of the repository, the new one included.
    pub worktrees: Vec<String>,
}

/// Payload of the `worktrees` / `removed` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeRemoved {
    /// Path of the repository's main worktree, as in [`Repo::path`].
    pub repo: String,
    /// Id of the [`Repo`].
    pub repo_id: String,
    /// Absolute path the worktree had.
    pub path: String,
}

/// Where a pull request stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PullState {
    Open,
    Merged,
    /// Closed without being merged.
    Closed,
}

/// The checks of a pull request's head commit, as one answer.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PullChecks {
    /// No checks ran, or they were not looked up (a merged or closed pull
    /// request).
    None,
    /// At least one check has not finished, and none failed so far.
    Pending,
    Passing,
    /// At least one check failed, timed out, was cancelled or needs action.
    Failing,
}

/// What reviewers decided, when the repository asks for reviews.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PullReview {
    Approved,
    ChangesRequested,
    ReviewRequired,
}

/// A GitHub pull request, as much of it as a worktree row shows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullRequest {
    pub number: u64,
    pub title: String,
    /// Its page on GitHub.
    pub url: String,
    pub state: PullState,
    pub draft: bool,
    pub checks: PullChecks,
    /// Set to merge by itself once its requirements are met.
    pub auto_merge: bool,
    /// GitHub says it cannot be merged cleanly.
    pub conflicts: bool,
    /// `None` when no review is asked for, or for a pull request that is no
    /// longer open.
    pub review: Option<PullReview>,
}

/// The pull request of the branch a worktree has checked out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreePull {
    /// Absolute path of the worktree, as in [`Worktree::path`].
    pub path: String,
    /// Short name of the branch it has checked out.
    pub branch: String,
    pub pull: PullRequest,
}

/// The pull requests of one repository's worktrees. One per repository in
/// `GET /api/worktrees/pulls`. A worktree with no pull request is left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoPulls {
    /// Id of the [`Repo`].
    pub repo: String,
    pub pulls: Vec<WorktreePull>,
    /// Why pull requests could not be looked up for this repository (`gh` is
    /// not installed or not signed in, there is no GitHub remote, it took too
    /// long), in words for the user. `pulls` is empty then.
    pub unavailable: Option<String>,
}

/// Payload of the `worktrees` / `listed` event: everything git lists for a
/// repository, published when the daemon first looks at it (at start, and
/// when it is registered). Whoever remembers worktree paths can drop the ones
/// that went away while nobody was watching, for which no `removed` came.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreesListed {
    /// Path of the repository's main worktree, as in [`Repo::path`].
    pub repo: String,
    /// Id of the [`Repo`].
    pub repo_id: String,
    /// Path of every worktree of the repository, the main one first, shown
    /// or not.
    pub worktrees: Vec<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_created_event_names_its_origin_in_lower_case() {
        let event = WorktreeCreated {
            repo: "/r".into(),
            repo_id: "r1".into(),
            path: "/r-x".into(),
            branch: None,
            origin: Origin::External,
            shown: false,
            worktrees: vec!["/r".into(), "/r-x".into()],
        };
        assert_eq!(
            serde_json::to_value(&event).unwrap(),
            serde_json::json!({
                "repo": "/r",
                "repo_id": "r1",
                "path": "/r-x",
                "branch": null,
                "origin": "external",
                "shown": false,
                "worktrees": ["/r", "/r-x"],
            })
        );
        assert_eq!(serde_json::to_value(Origin::App).unwrap(), "app");
    }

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

    #[test]
    fn a_pull_request_is_snake_case_on_the_wire_with_a_null_review() {
        let pulls = RepoPulls {
            repo: "r1".into(),
            pulls: vec![WorktreePull {
                path: "/r-x".into(),
                branch: "x".into(),
                pull: PullRequest {
                    number: 7,
                    title: "Add x".into(),
                    url: "https://github.com/o/r/pull/7".into(),
                    state: PullState::Open,
                    draft: false,
                    checks: PullChecks::Passing,
                    auto_merge: true,
                    conflicts: false,
                    review: None,
                },
            }],
            unavailable: None,
        };
        assert_eq!(
            serde_json::to_value(&pulls).unwrap(),
            serde_json::json!({
                "repo": "r1",
                "pulls": [{
                    "path": "/r-x",
                    "branch": "x",
                    "pull": {
                        "number": 7,
                        "title": "Add x",
                        "url": "https://github.com/o/r/pull/7",
                        "state": "open",
                        "draft": false,
                        "checks": "passing",
                        "auto_merge": true,
                        "conflicts": false,
                        "review": null,
                    },
                }],
                "unavailable": null,
            })
        );
        assert_eq!(
            serde_json::to_value(PullReview::ChangesRequested).unwrap(),
            "changes_requested"
        );
        assert_eq!(serde_json::to_value(PullChecks::None).unwrap(), "none");
        assert_eq!(serde_json::to_value(PullState::Merged).unwrap(), "merged");
    }
}
