//! Turning a `(root, relative path)` pair from a client into a path on disk
//! that is guaranteed to be inside the root.
//!
//! The rule: canonicalise (which resolves every symlink) and check the result
//! still starts with the canonical root. For paths that do not exist yet, the
//! deepest existing ancestor is canonicalised and checked, and only plain
//! names are appended to it.

use std::fs;
use std::path::{Component, Path, PathBuf};

use crate::{Error, Result};

/// The canonical form of a worktree root. It must be an absolute path to an
/// existing directory.
pub fn canonical_root(root: &str) -> Result<PathBuf> {
    let path = Path::new(root);
    if root.is_empty() || root.contains('\0') || !path.is_absolute() {
        return Err(Error::Invalid(
            "root must be the absolute path of a worktree".into(),
        ));
    }
    let canonical = path
        .canonicalize()
        .map_err(|_| Error::NotFound(format!("{root} does not exist")))?;
    if !canonical.is_dir() {
        return Err(Error::Invalid(format!("{root} is not a folder")));
    }
    Ok(canonical)
}

/// Parses a client path into plain components. Absolute paths and `..` are
/// refused outright rather than normalised: no honest client sends them.
pub fn clean_relative(path: &str) -> Result<PathBuf> {
    if path.contains('\0') {
        return Err(Error::Invalid("path contains a NUL byte".into()));
    }
    let mut clean = PathBuf::new();
    for component in Path::new(path).components() {
        match component {
            Component::Normal(name) => clean.push(name),
            Component::CurDir => {}
            Component::ParentDir => {
                return Err(Error::Invalid(format!(
                    "{path} leaves the worktree (\"..\" is not allowed)"
                )));
            }
            Component::RootDir | Component::Prefix(_) => {
                return Err(Error::Invalid(format!(
                    "{path} must be relative to the worktree, not absolute"
                )));
            }
        }
    }
    Ok(clean)
}

/// Resolves a path that must exist, following symlinks.
pub fn resolve_existing(root: &Path, rel: &Path) -> Result<PathBuf> {
    let canonical = root
        .join(rel)
        .canonicalize()
        .map_err(|_| Error::NotFound(format!("{} does not exist", display(rel))))?;
    inside(root, canonical, rel)
}

/// Resolves a path whose last component is taken literally (not followed if
/// it is a symlink, and allowed to be missing). Its parent must exist. Used by
/// rename and delete, which act on the directory entry itself.
pub fn resolve_entry(root: &Path, rel: &Path) -> Result<PathBuf> {
    let name = rel
        .file_name()
        .ok_or_else(|| Error::Invalid("a file or folder name is required".into()))?;
    let parent = resolve_existing(root, rel.parent().unwrap_or(Path::new("")))?;
    if !parent.is_dir() {
        return Err(Error::Invalid(format!(
            "{} is not inside a folder",
            display(rel)
        )));
    }
    Ok(parent.join(name))
}

/// Resolves a path that may not exist yet, for write and create. Every
/// component that exists is followed and checked; once one is missing, the
/// remaining names are appended as they are (they cannot be links).
pub fn resolve_new(root: &Path, rel: &Path) -> Result<PathBuf> {
    if rel.as_os_str().is_empty() {
        return Err(Error::Invalid("a file or folder name is required".into()));
    }
    let mut current = root.to_path_buf();
    let mut components = rel.components();
    while let Some(component) = components.next() {
        let next = current.join(component);
        if fs::symlink_metadata(&next).is_err() {
            current = next;
            current.extend(components);
            return Ok(current);
        }
        // Exists (possibly as a dangling link, which canonicalize rejects:
        // writing through one could create a file outside the root).
        let canonical = next
            .canonicalize()
            .map_err(|_| Error::Invalid(format!("{} goes through a broken link", display(rel))))?;
        current = inside(root, canonical, rel)?;
    }
    Ok(current)
}

fn inside(root: &Path, canonical: PathBuf, rel: &Path) -> Result<PathBuf> {
    if canonical.starts_with(root) {
        Ok(canonical)
    } else {
        Err(Error::Invalid(format!(
            "{} is outside the worktree",
            display(rel)
        )))
    }
}

/// A relative path as sent to clients: `/`-separated on every platform.
pub fn to_slash(rel: &Path) -> String {
    rel.components()
        .map(|component| component.as_os_str().to_string_lossy())
        .collect::<Vec<_>>()
        .join("/")
}

/// A relative path for error messages.
pub fn display(rel: &Path) -> String {
    if rel.as_os_str().is_empty() {
        "the worktree".into()
    } else {
        to_slash(rel)
    }
}
