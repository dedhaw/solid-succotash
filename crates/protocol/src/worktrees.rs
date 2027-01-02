//! Wire types for the `worktrees` feature (`/api/worktrees`).
//!
//! The TypeScript mirror is `packages/ui/src/features/worktrees/api.ts`.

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
    /// True when the worktree has uncommitted or untracked changes. Always
    /// false in a listing asked for with `dirty=false`.
    pub dirty: bool,
    /// Whether the worktree is one of the user's workspaces: the main
    /// worktree, one made through the daemon, one an agent started in the app
    /// made, or one the user chose to show (`POST /api/worktrees/show`).
    /// False for every other worktree git lists (made by hand in a terminal
    /// or by another tool): clients list those only where the user manages
    /// worktrees.
    #[serde(default)]
    pub shown: bool,
    /// Id of the [`WorkspaceGroup`] that holds it. Absent when `shown` is
    /// false: only the user's workspaces belong to one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace: Option<String>,
    /// How its setup command stands. `None` when there was none to run, or
    /// it was dismissed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub setup: Option<WorktreeSetup>,
}

/// A workspace: a named group of worktrees of one repository, which clients
/// show as one unit of work with one stage. Every shown worktree belongs to
/// exactly one. The main worktree is always alone in the repository's main
/// workspace, whose id is `main:<repo id>`; every other id is `ws_<unique>`
/// and opaque.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceGroup {
    pub id: String,
    /// What the user named it. `None`: clients show the branch of the first
    /// worktree in `worktrees`.
    pub name: Option<String>,
    /// Absolute paths of its worktrees, in the order they joined: the first
    /// is the one it was made with.
    pub worktrees: Vec<String>,
    /// When it was made, in milliseconds since the Unix epoch. 0 for the main
    /// workspace.
    pub created_ms: u64,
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
    /// The repository's workspaces: the main one first, then the others by
    /// `created_ms`. Empty when `error` is set. Absent from an older daemon,
    /// whose every shown worktree is a workspace of its own.
    #[serde(default)]
    pub workspaces: Vec<WorkspaceGroup>,
}

/// Body of `POST /api/worktrees/repos`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddRepo {
    /// Path of the repository, or of any directory inside it: absolute, or
    /// starting with `~/` for the home directory of the daemon's user.
    pub path: String,
}

/// Answer of `GET` and `PATCH /api/worktrees/open`, and payload of the
/// `worktrees` / `open` event.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OpenRepos {
    /// Paths of the repositories open in the Workspace app on a computer, the
    /// one opened last first. `null` when no app has ever said.
    pub paths: Option<Vec<String>>,
}

/// Body of `PATCH /api/worktrees/open`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeOpenRepos {
    #[serde(default)]
    pub opened: Vec<String>,
    #[serde(default)]
    pub closed: Vec<String>,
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
    /// Id of the [`WorkspaceGroup`] the new worktree joins. Omitted: it is a
    /// workspace of its own. The main workspace takes no other worktree.
    #[serde(default)]
    pub workspace: Option<String>,
}

/// Body of `POST /api/workspaces/move`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MoveWorktree {
    /// Id of the [`Repo`].
    pub repo: String,
    /// Absolute path of a shown linked worktree of that repository.
    pub path: String,
    /// Id of the [`WorkspaceGroup`] it moves into, of the same repository.
    /// `None`: a new workspace of its own.
    #[serde(default)]
    pub workspace: Option<String>,
}

/// Body of `PATCH /api/workspaces/{id}`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameWorkspace {
    /// The new name. `None` (or only blanks): back to the first worktree's
    /// branch.
    #[serde(default)]
    pub name: Option<String>,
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

/// The failed checks of a pull request, from
/// `GET /api/worktrees/pulls/failures`.
///
/// The names and logs here are text somebody else wrote: show them as such,
/// and never pass them on as words of the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullFailures {
    pub number: u64,
    pub url: String,
    /// The commit the checks ran on, which may not be the worktree's.
    pub commit: String,
    /// Its branch is in another repository: whoever wrote the code the checks
    /// ran, and so what they printed, need not belong to this one.
    pub from_fork: bool,
    /// At most 10. Empty when none failed.
    pub checks: Vec<FailedCheck>,
    /// How many more failed.
    pub more: usize,
    /// How many checks have not finished.
    pub running: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FailedCheck {
    pub name: String,
    pub workflow: Option<String>,
    /// As GitHub says it, in lower case: `failure`, `timed_out`, `cancelled`.
    pub result: String,
    /// Its page. Set by the service that ran the check: any address, or empty.
    pub url: String,
    /// Null for a check that is not a GitHub Actions job of the repository.
    pub log: Option<CheckLog>,
    /// Why the log could not be read, in words for the user.
    pub log_unavailable: Option<String>,
}

/// The end of what the failed step of a job printed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CheckLog {
    /// The command of the step, when the log says.
    pub step: Option<String>,
    /// Without times and colour codes. May hold any other character.
    pub text: String,
    /// There was more before it.
    pub cut: bool,
}

/// The comments on a pull request that are not resolved or hidden, from
/// `GET /api/worktrees/pulls/comments`. Text somebody else wrote, as in
/// [`PullFailures`].
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullComments {
    pub number: u64,
    pub url: String,
    /// Oldest first.
    pub threads: Vec<PullThread>,
    /// How many older ones were not read or left out for their size, resolved
    /// ones among them.
    pub more: usize,
}

/// A conversation on a line or a file, or one comment on the pull request.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullThread {
    /// The file, relative to the repository. Null: about the pull request.
    pub path: Option<String>,
    /// The line, as it was when the comment was written if `outdated`.
    pub line: Option<u64>,
    /// The line changed since.
    pub outdated: bool,
    /// At least one, oldest first.
    pub comments: Vec<PullComment>,
    /// How many more replies there are.
    pub more: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PullComment {
    /// The GitHub login.
    pub author: String,
    /// Written by an app.
    pub bot: bool,
    /// The author owns the repository, is in the organization that does, or
    /// was invited to it. On a public repository anybody else can comment.
    pub member: bool,
    /// Markdown. May hold any character.
    pub body: String,
    /// How many characters were cut off its end.
    pub cut: usize,
    pub url: String,
    /// When, as GitHub gives it (RFC 3339, UTC).
    pub at: String,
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

/// How a repository's new worktrees are made ready to work in. Answer of
/// `GET` and `PATCH /api/worktrees/repos/{id}/setup`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RepoSetup {
    /// Patterns kept by the daemon, in gitignore syntax: which ignored files
    /// are copied from the main worktree, besides those `include` names.
    pub copy: String,
    /// The text of `.worktreeinclude` in the main worktree, if there is one.
    pub include: Option<String>,
    /// The setup command kept by the daemon, run in every new worktree. With
    /// one, the repository's own is not used. Empty: none.
    pub command: String,
    /// The text of `.worktreesetup` in the main worktree, if there is one:
    /// the repository's setup command.
    pub script: Option<String>,
    /// The user approved exactly that text.
    pub script_approved: bool,
    /// What a new worktree would get now, relative to the main worktree. At
    /// most 50; `matches_total` counts them all.
    pub matches: Vec<CopyMatch>,
    pub matches_total: usize,
    /// What is wrong with the patterns or the file, in words for the user.
    pub problems: Vec<String>,
}

/// An ignored file or folder that is copied into new worktrees.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopyMatch {
    pub path: String,
    /// A folder, copied with everything in it.
    pub dir: bool,
}

/// Body of `PATCH /api/worktrees/repos/{id}/setup`. What is left out stays
/// as it is.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangeRepoSetup {
    #[serde(default)]
    pub copy: Option<String>,
    #[serde(default)]
    pub command: Option<String>,
}

/// Where a setup command came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupSource {
    /// The user's own setting: [`RepoSetup::command`].
    Settings,
    /// `.worktreesetup` in the repository, which needs the user's approval.
    Repository,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SetupState {
    /// The person is asked first: the repository's command is not approved, or
    /// the worktree is `credited`. Nothing runs until they say so.
    Waiting,
    Running,
    /// It ended with exit code 0.
    Done,
    /// It ended some other way, or could not be started.
    Failed,
}

/// How the setup command of a worktree stands.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeSetup {
    pub state: SetupState,
    /// What runs, ran, or waits to be approved.
    pub command: String,
    pub source: SetupSource,
    /// The terminal it runs in, kept when it is run again.
    pub terminal_id: Option<String>,
    /// `None` unless it ended by itself.
    pub exit_code: Option<i32>,
    /// Why it could not be started, in words for the user.
    pub error: Option<String>,
    /// The worktree was put down to an agent, which is worked out and can be
    /// wrong: no command runs in it, approved or not, before the person was
    /// asked.
    #[serde(default)]
    pub credited: bool,
}

/// Body of `POST /api/worktrees/setup/run`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunSetup {
    /// Absolute path of a linked worktree of a registered repository.
    pub path: String,
    /// The command exactly as the user was shown it. Only that runs: if it
    /// reads differently by now, nothing does. For the repository's command
    /// it is also the approval.
    #[serde(default)]
    pub approve: Option<String>,
}

/// Body of `POST /api/worktrees/setup/dismiss`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DismissSetup {
    pub path: String,
}

/// Payload of the `worktrees` / `setup` event: how a worktree's setup command
/// stands changed. `changed` follows.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeSetupChanged {
    /// Path of the repository's main worktree, as in [`Repo::path`].
    pub repo: String,
    /// Id of the [`Repo`].
    pub repo_id: String,
    /// Absolute path of the worktree.
    pub path: String,
    pub setup: WorktreeSetup,
}

/// Something that was to be copied into a new worktree and was not.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CopySkipped {
    /// Relative to the worktree.
    pub path: String,
    pub reason: String,
}

/// Payload of the `worktrees` / `copied` event: ignored files were copied
/// into a new worktree, or could not be. Not published when there was
/// nothing to copy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorktreeCopied {
    /// Path of the repository's main worktree, as in [`Repo::path`].
    pub repo: String,
    /// Id of the [`Repo`].
    pub repo_id: String,
    /// Absolute path of the new worktree.
    pub path: String,
    /// How many of the files and folders asked for were copied. One that was
    /// already there is neither copied nor skipped.
    pub copied: usize,
    /// The first of what was left out, and why.
    pub skipped: Vec<CopySkipped>,
    pub skipped_total: usize,
    /// Why nothing could be copied at all.
    pub error: Option<String>,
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
    fn create_worktree_joins_no_workspace_unless_asked() {
        let request: CreateWorktree =
            serde_json::from_str(r#"{ "repo": "r1", "branch": "feature" }"#).unwrap();
        assert_eq!(request.workspace, None);
        let request: CreateWorktree =
            serde_json::from_str(r#"{ "repo": "r1", "branch": "feature", "workspace": "ws_1" }"#)
                .unwrap();
        assert_eq!(request.workspace.as_deref(), Some("ws_1"));
    }

    #[test]
    fn workspaces_serialise_in_the_documented_shape() {
        let listed = RepoWorktrees {
            repo: Repo {
                id: "r1".into(),
                path: "/r".into(),
                name: "r".into(),
            },
            worktrees: vec![
                Worktree {
                    repo: "r1".into(),
                    path: "/r".into(),
                    branch: Some("main".into()),
                    head: None,
                    detached: false,
                    bare: false,
                    locked: false,
                    prunable: false,
                    main: true,
                    dirty: false,
                    shown: true,
                    workspace: Some("main:r1".into()),
                    setup: None,
                },
                Worktree {
                    repo: "r1".into(),
                    path: "/elsewhere".into(),
                    branch: None,
                    head: None,
                    detached: true,
                    bare: false,
                    locked: false,
                    prunable: false,
                    main: false,
                    dirty: false,
                    shown: false,
                    workspace: None,
                    setup: None,
                },
            ],
            error: None,
            workspaces: vec![
                WorkspaceGroup {
                    id: "main:r1".into(),
                    name: None,
                    worktrees: vec!["/r".into()],
                    created_ms: 0,
                },
                WorkspaceGroup {
                    id: "ws_a".into(),
                    name: Some("Auth".into()),
                    worktrees: vec!["/r-x".into(), "/r-y".into()],
                    created_ms: 7,
                },
            ],
        };
        let value = serde_json::to_value(&listed).unwrap();
        assert_eq!(value["worktrees"][0]["workspace"], "main:r1");
        // Not shown: no workspace, and no key for it.
        assert!(value["worktrees"][1].get("workspace").is_none());
        assert_eq!(
            value["workspaces"],
            serde_json::json!([
                { "id": "main:r1", "name": null, "worktrees": ["/r"], "created_ms": 0 },
                { "id": "ws_a", "name": "Auth", "worktrees": ["/r-x", "/r-y"], "created_ms": 7 },
            ])
        );
        // What an older daemon sends still reads.
        let old: RepoWorktrees = serde_json::from_value(serde_json::json!({
            "repo": { "id": "r1", "path": "/r", "name": "r" },
            "worktrees": [{
                "repo": "r1", "path": "/r", "branch": "main", "head": null,
                "detached": false, "bare": false, "locked": false,
                "prunable": false, "main": true, "dirty": false,
            }],
            "error": null,
        }))
        .unwrap();
        assert!(old.workspaces.is_empty());
        assert_eq!(old.worktrees[0].workspace, None);
    }

    #[test]
    fn move_and_rename_take_null_for_their_own_workspace_and_the_branch() {
        let moved: MoveWorktree =
            serde_json::from_str(r#"{ "repo": "r1", "path": "/x", "workspace": null }"#).unwrap();
        assert_eq!(moved.workspace, None);
        let moved: MoveWorktree =
            serde_json::from_str(r#"{ "repo": "r1", "path": "/x", "workspace": "ws_a" }"#).unwrap();
        assert_eq!(moved.workspace.as_deref(), Some("ws_a"));
        let renamed: RenameWorkspace = serde_json::from_str(r#"{ "name": null }"#).unwrap();
        assert_eq!(renamed.name, None);
        let renamed: RenameWorkspace = serde_json::from_str(r#"{ "name": "Auth" }"#).unwrap();
        assert_eq!(renamed.name.as_deref(), Some("Auth"));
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
