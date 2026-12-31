//! Wire types for the `fs` feature (the editor's file access).
//!
//! Every request names a `root` (the absolute path of a worktree on the
//! daemon's machine) and a `path` relative to it, using `/` separators. The
//! daemon refuses any path that resolves outside the root.
//!
//! The TypeScript mirror is `apps/desktop/src/features/editor/api.ts`.

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Dir,
}

/// One row of a directory listing.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Entry {
    pub name: String,
    /// Relative to the root, `/`-separated. Pass it back as `path`.
    pub path: String,
    /// For a symlink this is the kind of what it points at.
    pub kind: EntryKind,
    /// Bytes for files, 0 for directories.
    pub size: u64,
    pub symlink: bool,
}

/// `GET /api/fs/tree` response: one directory level, directories first.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Listing {
    /// The directory that was listed, relative to the root ("" for the root).
    pub path: String,
    pub entries: Vec<Entry>,
    /// True when the directory has more entries than the daemon returns.
    pub truncated: bool,
}

/// `GET /api/fs/tree` query.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ListQuery {
    pub root: String,
    /// Directory to list; empty or absent means the root itself.
    #[serde(default)]
    pub path: String,
    /// Also return files that `.gitignore` hides. `.git` is never returned.
    #[serde(default)]
    pub show_ignored: bool,
}

/// `GET /api/fs/files` query.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FilesQuery {
    pub root: String,
}

/// `GET /api/fs/files` response: every file under the root that git does not
/// ignore, for "Go to file". Folders are not listed, and `.git` never is.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileList {
    /// Relative to the root, `/`-separated, in path order.
    pub files: Vec<String>,
    /// True when the root holds more files than the daemon returns.
    pub truncated: bool,
}

/// `GET /api/fs/file` and `DELETE /api/fs/file` query.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PathQuery {
    pub root: String,
    pub path: String,
}

/// `GET /api/fs/file` response. Only UTF-8 text within the size cap is
/// returned; binary and oversized files are refused with an `invalid` error.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileContent {
    pub path: String,
    pub content: String,
    pub size: u64,
    /// Modification time in milliseconds since the Unix epoch. Send it back as
    /// `expected_modified_ms` when saving.
    pub modified_ms: u64,
}

/// `PUT /api/fs/file` body.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WriteRequest {
    pub root: String,
    pub path: String,
    pub content: String,
    /// When set, the write only happens if the file on disk still has this
    /// modification time; otherwise the daemon answers `409 conflict`. Leave
    /// it out to overwrite unconditionally (or to create a new file).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expected_modified_ms: Option<u64>,
}

/// What a file looks like after a write.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct FileStat {
    pub path: String,
    pub size: u64,
    pub modified_ms: u64,
}

/// `POST /api/fs/add` query. The body is the file's bytes, whatever they are.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AddQuery {
    pub root: String,
    /// Where the file goes, its name included. The folder must exist.
    pub path: String,
    /// Without it, a name that is taken is refused with an `exists` error.
    #[serde(default)]
    pub replace: bool,
}

/// `POST /api/fs/drop` response: where a dropped or pasted file was kept.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Dropped {
    /// Absolute path of the file on the daemon's machine.
    pub path: String,
    /// The name it was stored under: the name sent, made safe.
    pub name: String,
    pub size: u64,
}

/// `POST /api/fs/create` body. Missing parent directories are created.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CreateRequest {
    pub root: String,
    pub path: String,
    pub kind: EntryKind,
}

/// `POST /api/fs/rename` body. Both paths are relative to the root.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RenameRequest {
    pub root: String,
    pub from: String,
    pub to: String,
}
