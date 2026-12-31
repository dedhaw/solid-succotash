//! File access for the editor: directory listing, read, write, and the small
//! file operations (create, rename, delete).
//!
//! Every operation takes a `root` (the absolute path of a worktree) and a
//! path relative to it. Nothing here will touch a file that resolves outside
//! the root: `..`, absolute paths and symlinks that lead out are all refused.
//! See `paths.rs` for how that is enforced.

mod drops;
pub(crate) mod paths;

pub use drops::MAX_DROP_BYTES;

#[cfg(test)]
mod tests;

use std::fs::{self, Metadata};
use std::io::{self, Write as _};
use std::path::Path;
use std::time::UNIX_EPOCH;

use ignore::WalkBuilder;
use workspace_protocol::fs::{
    AddQuery, CreateRequest, Dropped, Entry, EntryKind, FileContent, FileList, FileStat, ListQuery,
    Listing, RenameRequest, WriteRequest,
};

use crate::{Context, Error, Result};

/// Largest file the editor reads or writes.
pub const MAX_FILE_BYTES: u64 = 5 * 1024 * 1024;
/// Largest image read to be drawn.
pub const MAX_IMAGE_BYTES: u64 = 20 * 1024 * 1024;
/// Most entries returned for one directory.
pub const MAX_ENTRIES: usize = 5000;
/// Most paths returned by the whole-worktree file list.
pub const MAX_FILES: usize = 50_000;
/// How much of a file is inspected to decide whether it is binary.
const BINARY_SNIFF_BYTES: usize = 8192;

/// Result of a write that named an expected modification time.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub enum WriteOutcome {
    Saved(FileStat),
    /// The file on disk is not the one the caller last saw, so nothing was
    /// written. `modified_ms` is its current time, or `None` if it is gone.
    Conflict {
        modified_ms: Option<u64>,
    },
}

/// Result of adding a file to a worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
#[must_use]
pub enum AddOutcome {
    Added(FileStat),
    /// Something has that name already and replacing it was not asked for, so
    /// nothing was written.
    Exists,
}

/// An image file as it is on disk.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ImageFile {
    pub bytes: Vec<u8>,
    /// From the file's extension, e.g. `image/png`.
    pub media_type: &'static str,
}

pub struct Service {
    ctx: Context,
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        Self { ctx }
    }

    /// Keeps a file that was dropped or pasted into the app, and returns the
    /// path it has on this machine. See `drops.rs`.
    pub async fn save_drop(&self, name: String, bytes: Vec<u8>) -> Result<Dropped> {
        let data_dir = self.ctx.data_dir.clone();
        blocking(move || drops::save(&data_dir, &name, &bytes)).await
    }

    /// Lists one directory level: directories first, then files, by name.
    pub async fn list(&self, query: ListQuery) -> Result<Listing> {
        blocking(move || list(&query)).await
    }

    /// Lists every file under the root that git does not ignore.
    pub async fn files(&self, root: String) -> Result<FileList> {
        blocking(move || files(&root, MAX_FILES)).await
    }

    /// Reads a UTF-8 text file. Binary and oversized files are refused.
    pub async fn read(&self, root: String, path: String) -> Result<FileContent> {
        blocking(move || read(&root, &path)).await
    }

    /// Reads an image file, to be drawn. Anything that is not named like an
    /// image is refused.
    pub async fn image(&self, root: String, path: String) -> Result<ImageFile> {
        blocking(move || image(&root, &path)).await
    }

    /// Writes a file atomically, creating it if needed.
    pub async fn write(&self, request: WriteRequest) -> Result<WriteOutcome> {
        blocking(move || write(&request)).await
    }

    /// Adds a file of any kind to a folder of the worktree. It takes the place
    /// of a file with the same name only if the query says so.
    pub async fn add(&self, query: AddQuery, bytes: Vec<u8>) -> Result<AddOutcome> {
        blocking(move || add(&query, &bytes)).await
    }

    /// Creates an empty file or a directory, with any missing parents.
    pub async fn create(&self, request: CreateRequest) -> Result<Entry> {
        blocking(move || create(&request)).await
    }

    /// Renames or moves a file or directory inside the root.
    pub async fn rename(&self, request: RenameRequest) -> Result<Entry> {
        blocking(move || rename(&request)).await
    }

    /// Deletes a file, a symlink (not its target) or a directory tree.
    pub async fn delete(&self, root: String, path: String) -> Result<()> {
        blocking(move || delete(&root, &path)).await
    }
}

/// File system calls block, so they run off the async workers.
async fn blocking<T, F>(work: F) -> Result<T>
where
    T: Send + 'static,
    F: FnOnce() -> Result<T> + Send + 'static,
{
    tokio::task::spawn_blocking(work)
        .await
        .map_err(Error::other)?
}

fn list(query: &ListQuery) -> Result<Listing> {
    let root = paths::canonical_root(&query.root)?;
    let rel = paths::clean_relative(&query.path)?;
    let dir = paths::resolve_existing(&root, &rel)?;
    if !dir.is_dir() {
        return Err(Error::Invalid(format!(
            "{} is not a folder",
            paths::display(&rel)
        )));
    }

    // The walk below skips what it cannot read, this folder too: it would look
    // empty.
    fs::read_dir(&dir).map_err(|error| {
        Error::Invalid(format!(
            "{} could not be read: {error}",
            paths::display(&rel)
        ))
    })?;

    let mut walk = WalkBuilder::new(&dir);
    walk.max_depth(Some(1))
        .follow_links(false)
        // Dotfiles are source too (.github, .env.example); only .git is hidden.
        .hidden(false)
        .ignore(false)
        // The user's global gitignore is not part of the worktree.
        .git_global(false)
        .git_ignore(!query.show_ignored)
        .git_exclude(!query.show_ignored)
        .parents(!query.show_ignored)
        .filter_entry(|entry| entry.file_name() != ".git");

    let mut entries = Vec::new();
    for item in walk.build() {
        // An unreadable entry should not hide the rest of the folder.
        let Ok(item) = item else { continue };
        if item.depth() == 0 {
            continue;
        }
        let name = item.file_name().to_string_lossy().into_owned();
        // Follow links for kind and size; a dangling link shows as a file.
        let meta = fs::metadata(item.path()).ok();
        let is_dir = meta.as_ref().is_some_and(Metadata::is_dir);
        entries.push(Entry {
            path: paths::to_slash(&rel.join(&name)),
            kind: if is_dir {
                EntryKind::Dir
            } else {
                EntryKind::File
            },
            size: match &meta {
                Some(meta) if meta.is_file() => meta.len(),
                _ => 0,
            },
            symlink: item.path_is_symlink(),
            name,
        });
    }

    entries.sort_by(|a, b| {
        (a.kind != EntryKind::Dir, a.name.to_lowercase(), &a.name).cmp(&(
            b.kind != EntryKind::Dir,
            b.name.to_lowercase(),
            &b.name,
        ))
    });
    let truncated = entries.len() > MAX_ENTRIES;
    entries.truncate(MAX_ENTRIES);

    Ok(Listing {
        path: paths::to_slash(&rel),
        entries,
        truncated,
    })
}

/// Every file under the root, as relative paths in path order. It applies the
/// same rules as `list` with ignored files hidden: `.gitignore` and
/// `.git/info/exclude` count, the user's global gitignore does not, dotfiles
/// are kept and `.git` is skipped. Links are not followed, so a link to a
/// folder is not walked (it could lead out of the root, or in a circle); a
/// link to a file is listed.
fn files(root: &str, limit: usize) -> Result<FileList> {
    let root = paths::canonical_root(root)?;

    let mut walk = WalkBuilder::new(&root);
    walk.follow_links(false)
        .hidden(false)
        .ignore(false)
        .git_global(false)
        .git_ignore(true)
        .git_exclude(true)
        .parents(true)
        // A stable order, so that a truncated list is the same one each time.
        .sort_by_file_name(|a, b| a.cmp(b))
        .filter_entry(|entry| entry.file_name() != ".git");

    let mut files = Vec::new();
    let mut truncated = false;
    for item in walk.build() {
        // An unreadable folder should not hide the rest of the worktree.
        let Ok(item) = item else { continue };
        let Some(kind) = item.file_type() else {
            continue;
        };
        let is_file = if kind.is_symlink() {
            fs::metadata(item.path()).is_ok_and(|meta| meta.is_file())
        } else {
            kind.is_file()
        };
        if !is_file {
            continue;
        }
        let Ok(rel) = item.path().strip_prefix(&root) else {
            continue;
        };
        if files.len() == limit {
            truncated = true;
            break;
        }
        files.push(paths::to_slash(rel));
    }

    Ok(FileList { files, truncated })
}

fn read(root: &str, path: &str) -> Result<FileContent> {
    let root = paths::canonical_root(root)?;
    let rel = paths::clean_relative(path)?;
    let file = paths::resolve_existing(&root, &rel)?;
    let shown = paths::display(&rel);

    let meta = fs::metadata(&file)?;
    require_regular_file(&meta, &shown)?;
    if meta.len() > MAX_FILE_BYTES {
        return Err(too_large(&shown, meta.len()));
    }
    let bytes = fs::read(&file)?;
    // It may have grown between the check and the read.
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err(too_large(&shown, bytes.len() as u64));
    }
    if looks_binary(&bytes) {
        return Err(Error::Invalid(format!(
            "{shown} is a binary file and cannot be opened as text"
        )));
    }
    let size = bytes.len() as u64;
    let content = String::from_utf8(bytes).map_err(|_| {
        Error::Invalid(format!(
            "{shown} is not UTF-8 text and cannot be opened in the editor"
        ))
    })?;

    Ok(FileContent {
        path: paths::to_slash(&rel),
        content,
        size,
        modified_ms: modified_ms(&meta),
    })
}

/// The media type of an image, by the file's extension.
fn image_type(rel: &Path) -> Option<&'static str> {
    let extension = rel.extension()?.to_str()?.to_ascii_lowercase();
    Some(match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "avif" => "image/avif",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "svg" => "image/svg+xml",
        _ => return None,
    })
}

fn image(root: &str, path: &str) -> Result<ImageFile> {
    let root = paths::canonical_root(root)?;
    let rel = paths::clean_relative(path)?;
    let shown = paths::display(&rel);
    let Some(media_type) = image_type(&rel) else {
        return Err(Error::Invalid(format!("{shown} is not an image")));
    };
    let file = paths::resolve_existing(&root, &rel)?;
    let meta = fs::metadata(&file)?;
    require_regular_file(&meta, &shown)?;
    let too_large = |size: u64| {
        Error::Invalid(format!(
            "{shown} is too large to show ({}); images up to {} are shown",
            megabytes(size),
            megabytes(MAX_IMAGE_BYTES)
        ))
    };
    if meta.len() > MAX_IMAGE_BYTES {
        return Err(too_large(meta.len()));
    }
    let bytes = fs::read(&file)?;
    // It may have grown between the check and the read.
    if bytes.len() as u64 > MAX_IMAGE_BYTES {
        return Err(too_large(bytes.len() as u64));
    }
    Ok(ImageFile { bytes, media_type })
}

fn write(request: &WriteRequest) -> Result<WriteOutcome> {
    let root = paths::canonical_root(&request.root)?;
    let rel = paths::clean_relative(&request.path)?;
    let shown = paths::display(&rel);
    if request.content.len() as u64 > MAX_FILE_BYTES {
        return Err(too_large(&shown, request.content.len() as u64));
    }
    // Follows a symlink that stays inside the root, so saving through a link
    // updates what it points at instead of replacing the link.
    let target = paths::resolve_new(&root, &rel)?;

    let existing = match fs::metadata(&target) {
        Ok(meta) => Some(meta),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    if let Some(meta) = &existing {
        require_regular_file(meta, &shown)?;
    }
    if let Some(expected) = request.expected_modified_ms {
        let current = existing.as_ref().map(modified_ms);
        if current != Some(expected) {
            return Ok(WriteOutcome::Conflict {
                modified_ms: current,
            });
        }
    }

    let parent = target
        .parent()
        .filter(|parent| parent.is_dir())
        .ok_or_else(|| Error::NotFound(format!("the folder for {shown} does not exist")))?;
    write_atomically(
        parent,
        &target,
        request.content.as_bytes(),
        existing.as_ref(),
    )?;

    let meta = fs::metadata(&target)?;
    Ok(WriteOutcome::Saved(FileStat {
        path: paths::to_slash(&rel),
        size: meta.len(),
        modified_ms: modified_ms(&meta),
    }))
}

fn add(query: &AddQuery, bytes: &[u8]) -> Result<AddOutcome> {
    let root = paths::canonical_root(&query.root)?;
    let rel = paths::clean_relative(&query.path)?;
    refuse_git_dir(&rel)?;
    let shown = paths::display(&rel);
    if bytes.len() > MAX_DROP_BYTES {
        return Err(Error::Invalid(format!(
            "{shown} is too large: the limit is {} MB",
            MAX_DROP_BYTES / (1024 * 1024)
        )));
    }

    let mut target = paths::resolve_entry(&root, &rel)?;
    if fs::symlink_metadata(&target).is_ok() {
        // Said before anyone is asked about replacing it: a folder never is.
        if fs::metadata(&target).is_ok_and(|meta| meta.is_dir()) {
            return Err(Error::Invalid(format!("{shown} is a folder")));
        }
        if !query.replace {
            return Ok(AddOutcome::Exists);
        }
        // As with a write, a link inside the root stays a link.
        target = paths::resolve_new(&root, &rel)?;
        let meta = fs::metadata(&target)?;
        require_regular_file(&meta, &shown)?;
        let parent = target
            .parent()
            .ok_or_else(|| Error::Invalid(format!("{shown} has no folder")))?;
        write_atomically(parent, &target, bytes, Some(&meta))?;
    } else {
        // `create_new` refuses a file that appeared since the check above.
        let mut file = match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)
        {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                return Ok(AddOutcome::Exists);
            }
            Err(error) => return Err(error.into()),
        };
        if let Err(error) = file.write_all(bytes) {
            drop(file);
            let _ = fs::remove_file(&target);
            return Err(error.into());
        }
    }

    let meta = fs::metadata(&target)?;
    Ok(AddOutcome::Added(FileStat {
        path: paths::to_slash(&rel),
        size: meta.len(),
        modified_ms: modified_ms(&meta),
    }))
}

/// Writes to a temporary file beside the target and renames it into place, so
/// a reader (or a crash) never sees a half-written file. The temporary file
/// takes the permissions of the file it replaces.
fn write_atomically(
    parent: &Path,
    target: &Path,
    content: &[u8],
    existing: Option<&Metadata>,
) -> Result<()> {
    let name = target
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temp = parent.join(format!(".{name}.{}.tmp", uuid::Uuid::new_v4().simple()));

    let result = (|| -> io::Result<()> {
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        file.write_all(content)?;
        if let Some(meta) = existing {
            file.set_permissions(meta.permissions())?;
        }
        file.sync_all()?;
        drop(file);
        fs::rename(&temp, target)
    })();

    if result.is_err() {
        let _ = fs::remove_file(&temp);
    }
    Ok(result?)
}

fn create(request: &CreateRequest) -> Result<Entry> {
    let root = paths::canonical_root(&request.root)?;
    let rel = paths::clean_relative(&request.path)?;
    let shown = paths::display(&rel);
    let name = entry_name(&rel)?;
    let target = paths::resolve_new(&root, &rel)?;
    if fs::symlink_metadata(&target).is_ok() {
        return Err(Error::Invalid(format!("{shown} already exists")));
    }

    match request.kind {
        EntryKind::Dir => fs::create_dir_all(&target)?,
        EntryKind::File => {
            if let Some(parent) = target.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&target)?;
        }
    }
    Ok(Entry {
        name,
        path: paths::to_slash(&rel),
        kind: request.kind,
        size: 0,
        symlink: false,
    })
}

fn rename(request: &RenameRequest) -> Result<Entry> {
    let root = paths::canonical_root(&request.root)?;
    let from_rel = paths::clean_relative(&request.from)?;
    let to_rel = paths::clean_relative(&request.to)?;
    refuse_git_dir(&from_rel)?;
    refuse_git_dir(&to_rel)?;
    let name = entry_name(&to_rel)?;

    let from = paths::resolve_entry(&root, &from_rel)?;
    let from_meta = fs::symlink_metadata(&from)
        .map_err(|_| Error::NotFound(format!("{} does not exist", paths::display(&from_rel))))?;
    let to = paths::resolve_entry(&root, &to_rel)?;
    let taken = fs::symlink_metadata(&to)
        .is_ok_and(|to_meta| !only_case_differs(&from, &from_meta, &to, &to_meta));
    if taken {
        return Err(Error::Invalid(format!(
            "{} already exists",
            paths::display(&to_rel)
        )));
    }
    fs::rename(&from, &to)?;

    let meta = fs::metadata(&to).ok();
    let is_dir = meta.as_ref().is_some_and(Metadata::is_dir);
    Ok(Entry {
        name,
        path: paths::to_slash(&to_rel),
        kind: if is_dir {
            EntryKind::Dir
        } else {
            EntryKind::File
        },
        size: match &meta {
            Some(meta) if meta.is_file() => meta.len(),
            _ => 0,
        },
        symlink: from_meta.file_type().is_symlink(),
    })
}

/// Whether `to` is `from` itself, found under another case because the file
/// system ignores case: the one name that exists and may still be renamed to.
fn only_case_differs(from: &Path, from_meta: &Metadata, to: &Path, to_meta: &Metadata) -> bool {
    let (Some(parent), Some(old), Some(new)) = (to.parent(), from.file_name(), to.file_name())
    else {
        return false;
    };
    if from.parent() != Some(parent)
        || old.to_string_lossy().to_lowercase() != new.to_string_lossy().to_lowercase()
        || !same_file(from_meta, to_meta)
    {
        return false;
    }
    // A hard link is the same file too. It has an entry of its own, spelled
    // exactly like that. When the folder cannot be read, assume there is one.
    fs::read_dir(parent).is_ok_and(|entries| {
        entries
            .into_iter()
            .all(|entry| entry.is_ok_and(|entry| entry.file_name() != new))
    })
}

#[cfg(unix)]
fn same_file(a: &Metadata, b: &Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    (a.dev(), a.ino()) == (b.dev(), b.ino())
}

/// Not known here, so nothing is taken for the same file.
#[cfg(not(unix))]
fn same_file(_: &Metadata, _: &Metadata) -> bool {
    false
}

fn delete(root: &str, path: &str) -> Result<()> {
    let root = paths::canonical_root(root)?;
    let rel = paths::clean_relative(path)?;
    refuse_git_dir(&rel)?;
    // The last component is not followed: deleting a link removes the link.
    let target = paths::resolve_entry(&root, &rel)?;
    let meta = fs::symlink_metadata(&target)
        .map_err(|_| Error::NotFound(format!("{} does not exist", paths::display(&rel))))?;
    if meta.is_dir() {
        fs::remove_dir_all(&target)?;
    } else {
        fs::remove_file(&target)?;
    }
    Ok(())
}

fn entry_name(rel: &Path) -> Result<String> {
    rel.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .ok_or_else(|| Error::Invalid("a file or folder name is required".into()))
}

/// Renaming or deleting the repository metadata is never what the editor means.
/// Any case counts: `.GIT` is the same folder on macOS, and no name git accepts.
fn refuse_git_dir(rel: &Path) -> Result<()> {
    let first = rel.components().next().map(|c| c.as_os_str());
    if first.is_some_and(|name| name.eq_ignore_ascii_case(".git")) {
        return Err(Error::Invalid(
            ".git cannot be changed from the editor".into(),
        ));
    }
    Ok(())
}

fn require_regular_file(meta: &Metadata, shown: &str) -> Result<()> {
    if meta.is_dir() {
        return Err(Error::Invalid(format!("{shown} is a folder, not a file")));
    }
    // Reading a FIFO or device would block or never end.
    if !meta.is_file() {
        return Err(Error::Invalid(format!("{shown} is not a regular file")));
    }
    Ok(())
}

fn too_large(shown: &str, size: u64) -> Error {
    Error::Invalid(format!(
        "{shown} is too large to open ({}); the editor handles files up to {}",
        megabytes(size),
        megabytes(MAX_FILE_BYTES)
    ))
}

fn megabytes(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / (1024.0 * 1024.0))
}

/// Text files do not contain NUL bytes; nearly every binary format does early.
fn looks_binary(bytes: &[u8]) -> bool {
    bytes[..bytes.len().min(BINARY_SNIFF_BYTES)].contains(&0)
}

fn modified_ms(meta: &Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map(|since| since.as_millis() as u64)
        .unwrap_or(0)
}
