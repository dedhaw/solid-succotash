//! Wire types for the `changes` feature (`/api/changes`): what is uncommitted
//! in a worktree, or everything its branch changed.
//!
//! The TypeScript mirror is
//! `apps/desktop/src/features/environment/changes.ts`.

use serde::{Deserialize, Serialize};

/// What the files of a worktree are compared with.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Against {
    /// HEAD: what is uncommitted.
    #[default]
    Head,
    /// The commit where the branch left the repository's default branch:
    /// everything it changed, committed or not.
    Branch,
}

/// The commit a branch is compared with.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Base {
    /// The branch it was found on: `main`, or `origin/main` for the default
    /// branch itself, which is compared with what was pushed of it.
    pub name: String,
    /// Full object id. [`DiffQuery::base`] takes it.
    pub commit: String,
}

/// What happened to a file since the commit it is compared with.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ChangeStatus {
    /// New and staged (`git add`ed), so git already tracks it.
    Added,
    /// Content or mode differs. A change of type (file to symlink) is also
    /// reported as modified.
    Modified,
    Deleted,
    /// Moved, possibly with edits. `old_path` says from where. Git only
    /// notices a rename once the new path is staged; before that it is a
    /// `deleted` file and an `untracked` one.
    Renamed,
    /// New and not staged. Ignored files are never listed.
    Untracked,
    /// A merge, rebase or cherry-pick left the file with conflicts.
    Conflicted,
}

/// One changed file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileChange {
    /// Relative to the worktree, `/`-separated. An untracked nested
    /// repository is a single entry ending in `/`.
    pub path: String,
    /// Where a renamed file used to be. `None` for every other status.
    pub old_path: Option<String>,
    pub status: ChangeStatus,
    /// Lines added and removed. Both 0 when `binary` is true.
    pub added: u32,
    pub removed: u32,
    /// True when there are no line counts: git considers the file binary, or
    /// it is untracked and too large to read.
    pub binary: bool,
}

/// Sums over [`Changes::files`].
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct Totals {
    pub files: u32,
    pub added: u32,
    pub removed: u32,
}

/// `GET /api/changes` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Changes {
    /// The worktree that was inspected, as git reports its path.
    pub worktree: String,
    /// Sorted by path.
    pub files: Vec<FileChange>,
    /// Totals of the files listed.
    pub totals: Totals,
    /// True when the worktree has more changed files than the daemon lists.
    /// `files` and `totals` then cover only the first ones.
    pub truncated: bool,
    /// What a branch was compared with. Left out when that is HEAD: it was not
    /// asked for, or there is no default branch to compare with.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub base: Option<Base>,
}

/// `GET /api/changes` query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChangesQuery {
    /// Absolute path of a worktree of a registered repository.
    pub worktree: String,
    #[serde(default)]
    pub against: Against,
}

/// `GET /api/changes/diff` query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DiffQuery {
    /// Absolute path of a worktree of a registered repository.
    pub worktree: String,
    /// The file, relative to the worktree: [`FileChange::path`].
    pub path: String,
    /// [`FileChange::old_path`] of a renamed file, so the diff shows a rename
    /// with its edits instead of a whole new file.
    #[serde(default)]
    pub old_path: Option<String>,
    /// [`Base::commit`] to compare with that commit; HEAD without it.
    #[serde(default)]
    pub base: Option<String>,
}

/// `GET /api/changes/diff` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileDiff {
    pub path: String,
    /// The unified diff against HEAD or the base asked for, as `git diff` prints it (`a/` and `b/`
    /// prefixes, no colour). Empty when the file has no uncommitted change.
    pub diff: String,
    /// Git printed "Binary files differ" instead of hunks.
    pub binary: bool,
    /// The diff was longer than the daemon returns and was cut at the end of
    /// a line.
    pub truncated: bool,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn statuses_are_lowercase_words() {
        assert_eq!(
            serde_json::to_string(&ChangeStatus::Untracked).unwrap(),
            r#""untracked""#
        );
    }

    #[test]
    fn diff_query_needs_no_old_path() {
        let query: DiffQuery =
            serde_json::from_str(r#"{ "worktree": "/w", "path": "a.txt" }"#).unwrap();
        assert_eq!(query.old_path, None);
        assert_eq!(query.base, None);
    }
}
