//! Copying ignored files (`.env`, `node_modules`) from a repository's main
//! worktree into a new one.
//!
//! What is copied is what git ignores in the main worktree *and* a pattern
//! names, so a tracked file is never copied. Rules that hold throughout:
//!
//! - git must ignore it in the new worktree too, whose branch may have another
//!   `.gitignore`: a secret must not arrive where `git add -A` takes it;
//! - nothing that exists in the new worktree is replaced;
//! - no link is followed, on either side. A relative link that stays inside
//!   the repository is made again as a link; any other is left out;
//! - other worktrees inside the main one (`.claude/worktrees/x`) are left out;
//! - names may be logged or reported, contents never.
//!
//! On macOS a folder is cloned in one step where the file system can (APFS),
//! which takes no space and hardly any time. Elsewhere files are copied one
//! by one; the system may still share their blocks.

use std::collections::HashSet;
use std::io;
use std::path::{Component, Path, PathBuf};

use ignore::gitignore::{Gitignore, GitignoreBuilder};
use workspace_protocol::worktrees::CopySkipped;

use super::git;
use crate::Result;

/// How many left-out paths a report names. The rest are only counted.
const MAX_SKIPPED: usize = 20;

/// Patterns in gitignore syntax: which ignored paths are wanted.
pub(super) struct Patterns {
    wanted: Gitignore,
    /// The folders a pattern with a slash leads through (`dist` and
    /// `dist/config` for `dist/config/*.json`). Only these are searched when
    /// git ignores a folder as a whole: looking for every `.env` inside
    /// `node_modules` would be slow and is not what anybody means.
    through: Gitignore,
    /// Lines that are not patterns.
    pub bad: Vec<String>,
}

impl Patterns {
    /// Later texts add to earlier ones, so `!name` in one can take back what
    /// another asked for.
    pub fn new(texts: &[&str]) -> Self {
        let mut wanted = GitignoreBuilder::new("");
        let mut through = GitignoreBuilder::new("");
        let mut bad = Vec::new();
        for line in texts.iter().flat_map(|text| text.lines()) {
            let line = line.trim_start_matches('\u{feff}');
            if wanted.add_line(None, line).is_err() {
                bad.push(line.trim().to_string());
                continue;
            }
            for folder in leads_through(line) {
                // A part of a pattern that parsed; at worst it is not searched.
                let _ = through.add_line(None, &folder);
            }
        }
        let built = |builder: GitignoreBuilder| builder.build().unwrap_or(Gitignore::empty());
        Self {
            wanted: built(wanted),
            through: built(through),
            bad,
        }
    }

    pub fn is_empty(&self) -> bool {
        self.wanted.num_ignores() == 0
    }

    fn wants(&self, path: &Path, dir: bool) -> bool {
        self.wanted
            .matched_path_or_any_parents(path, dir)
            .is_ignore()
    }
}

/// The folders above what a pattern names, as patterns of their own. None for
/// a pattern that is not tied to a place.
fn leads_through(line: &str) -> Vec<String> {
    let line = line.trim();
    if line.starts_with(['#', '!']) {
        return Vec::new();
    }
    let parts: Vec<&str> = line.trim_matches('/').split('/').collect();
    if parts[0] == "**" {
        return Vec::new();
    }
    let mut folders = Vec::new();
    for end in 1..parts.len() {
        folders.push(format!("/{}", parts[..end].join("/")));
        if parts[end - 1] == "**" {
            break;
        }
    }
    folders
}

/// Something to copy, relative to the main worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Item {
    pub path: PathBuf,
    pub dir: bool,
}

/// What in the main worktree `root` git ignores and `patterns` want. Files
/// come first, so a small `.env` never waits for a large folder.
pub(super) async fn select(root: &Path, patterns: Patterns) -> Result<Vec<Item>> {
    if patterns.is_empty() {
        return Ok(Vec::new());
    }
    // `--directory`: a folder ignored as a whole is one entry, not walked.
    let listed = git::run(
        root,
        [
            "ls-files",
            "--others",
            "--ignored",
            "--exclude-standard",
            "--directory",
            "-z",
        ],
    )
    .await?;
    let root = root.to_path_buf();
    let picked = tokio::task::spawn_blocking(move || {
        let mut items = Vec::new();
        for entry in listed.split('\0').filter(|entry| !entry.is_empty()) {
            let item = Item {
                path: PathBuf::from(entry.trim_end_matches('/')),
                dir: entry.ends_with('/'),
            };
            pick(&root, item, &patterns, &mut items);
        }
        items.sort_by(|a, b| (a.dir, &a.path).cmp(&(b.dir, &b.path)));
        items
    })
    .await;
    picked.map_err(crate::Error::other)
}

fn pick(root: &Path, item: Item, patterns: &Patterns, items: &mut Vec<Item>) {
    if patterns.wants(&item.path, item.dir) {
        items.push(item);
        return;
    }
    if !item.dir || !patterns.through.matched(&item.path, true).is_ignore() {
        return;
    }
    let here = root.join(&item.path);
    if is_worktree(&here) {
        return;
    }
    let Ok(children) = std::fs::read_dir(&here) else {
        return;
    };
    for child in children.flatten() {
        let name = child.file_name();
        if name == ".git" {
            continue;
        }
        let child = Item {
            path: item.path.join(&name),
            // Not following links: a linked folder is a link, not a folder.
            dir: child.file_type().is_ok_and(|kind| kind.is_dir()),
        };
        pick(root, child, patterns, items);
    }
}

/// A linked worktree or a submodule: its `.git` is a file that points at a
/// git folder elsewhere, which two directories must not share.
fn is_worktree(dir: &Path) -> bool {
    dir.join(".git")
        .symlink_metadata()
        .is_ok_and(|found| !found.is_dir())
}

/// Splits `items` into those git also ignores in the new worktree `to`, and
/// those to leave out, with the reason.
pub(super) async fn ignored_there(
    root: &Path,
    to: &Path,
    items: Vec<Item>,
) -> Result<(Vec<Item>, Vec<CopySkipped>)> {
    let mut left_out = Vec::new();
    let mut leave = |item: &Item, reason: &str| {
        left_out.push(CopySkipped {
            path: item.path.to_string_lossy().into_owned(),
            reason: reason.into(),
        });
    };
    // Git refuses to answer at all when one path leads through a link.
    let mut asked = Vec::new();
    for item in items {
        if behind_link(to, &item) {
            leave(&item, "reached through a link in the new worktree");
        } else {
            asked.push(item);
        }
    }
    let names: Vec<String> = asked.iter().map(name_for_git).collect();
    let there = git::ignored(to, &names).await?;
    let (kept, others): (Vec<Item>, Vec<Item>) = asked
        .into_iter()
        .partition(|item| there.contains(&name_for_git(item)));

    // Git lists a folder as ignored also when only everything in it is
    // (`*.log`). It then lists what is inside as well, which is judged by
    // itself, so nothing is said of such a folder.
    let folders: Vec<String> = others
        .iter()
        .filter(|item| item.dir)
        .map(name_for_git)
        .collect();
    let whole = git::ignored(root, &folders).await?;
    for item in &others {
        // What is there already, tracked perhaps, would stay as it is anyway.
        let told = match item.dir {
            true => whole.contains(&name_for_git(item)),
            false => to.join(&item.path).symlink_metadata().is_err(),
        };
        if told {
            leave(item, "not ignored on this branch");
        }
    }
    Ok((kept, left_out))
}

fn name_for_git(item: &Item) -> String {
    let slash = if item.dir { "/" } else { "" };
    format!("{}{slash}", item.path.to_string_lossy())
}

/// Whether a link stands where the new worktree should have a folder.
fn behind_link(to: &Path, item: &Item) -> bool {
    let above = item.path.ancestors().skip(usize::from(!item.dir));
    above
        .filter(|folder| !folder.as_os_str().is_empty())
        .any(|folder| to.join(folder).is_symlink())
}

/// What came of copying.
#[derive(Debug, Default)]
pub(super) struct Report {
    /// Items of which something was copied.
    pub copied: usize,
    pub skipped: Vec<CopySkipped>,
    /// How many were left out, also those `skipped` has no room for.
    pub skipped_total: usize,
}

/// Copies `items` from the main worktree `from` into the worktree `to`.
/// Blocks: large folders take a while where they cannot be cloned.
pub(super) fn copy(from: &Path, to: &Path, items: &[Item]) -> Report {
    let mut copy = Copy {
        from,
        to,
        real: from.canonicalize().unwrap_or_else(|_| from.to_path_buf()),
        cloning: cfg!(target_os = "macos"),
        made: 0,
        full: false,
        report: Report::default(),
    };
    for item in items {
        let before = copy.made;
        if copy.folders_above(&item.path) {
            copy.entry(&item.path, None);
        }
        copy.report.copied += usize::from(copy.made > before);
        if copy.full {
            break;
        }
    }
    copy.report
}

impl Report {
    pub fn skip(&mut self, skipped: CopySkipped) {
        self.skipped_total += 1;
        if self.skipped.len() < MAX_SKIPPED {
            self.skipped.push(skipped);
        }
    }
}

struct Copy<'a> {
    from: &'a Path,
    to: &'a Path,
    /// `from` with links resolved.
    real: PathBuf,
    /// Whether to try cloning whole folders.
    cloning: bool,
    /// Files, links and folders made so far.
    made: usize,
    /// The disk is full: stop.
    full: bool,
    report: Report,
}

impl Copy<'_> {
    fn skip(&mut self, path: &Path, reason: impl Into<String>) {
        self.report.skip(CopySkipped {
            path: path.to_string_lossy().into_owned(),
            reason: reason.into(),
        });
    }

    fn failed(&mut self, path: &Path, error: &io::Error) {
        self.full |= error.kind() == io::ErrorKind::StorageFull;
        self.skip(path, error.to_string());
    }

    /// Makes the folders above `path` where they are missing. False, with
    /// the reason noted, when one of them is not a real folder: the branch
    /// may have a link in its place, and writing through it would leave the
    /// worktree.
    fn folders_above(&mut self, path: &Path) -> bool {
        let mut folder = PathBuf::new();
        for part in path.parent().into_iter().flat_map(Path::components) {
            // Git only ever lists plain names; anything else is not ours.
            let Component::Normal(name) = part else {
                self.skip(path, "not a path inside the repository");
                return false;
            };
            folder.push(name);
            if !is_dir(&self.from.join(&folder)) {
                self.skip(path, "reached through a link");
                return false;
            }
            if let Err(error) = self.folder(&folder) {
                self.failed(path, &error);
                return false;
            }
        }
        true
    }

    /// Makes sure `path` is a real folder in the new worktree.
    fn folder(&mut self, path: &Path) -> io::Result<()> {
        let to = self.to.join(path);
        match to.symlink_metadata() {
            Ok(found) if found.is_dir() => Ok(()),
            Ok(_) => Err(io::Error::other(format!(
                "{} is not a folder in the new worktree",
                path.display()
            ))),
            // Not `create_dir_all`: a worktree removed meanwhile must not
            // come back as a folder of copies.
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                std::fs::create_dir(&to)?;
                self.made += 1;
                Ok(())
            }
            Err(error) => Err(error),
        }
    }

    /// Copies one path. `mixed` names the folders that cannot be cloned
    /// whole; `None` until a folder was looked through.
    fn entry(&mut self, path: &Path, mixed: Option<&HashSet<PathBuf>>) {
        if self.full {
            return;
        }
        let (from, to) = (self.from.join(path), self.to.join(path));
        let found = match from.symlink_metadata() {
            Ok(found) => found,
            // Gone since it was listed.
            Err(error) if error.kind() == io::ErrorKind::NotFound => return,
            Err(error) => return self.failed(path, &error),
        };
        if found.is_dir() {
            return self.whole_folder(path, mixed);
        }
        if to.symlink_metadata().is_ok() {
            return;
        }
        let made = if found.is_symlink() {
            match self.link_inside(path) {
                Some(target) => make_link(&target, &to),
                None => return self.skip(path, "a link that leaves the repository"),
            }
        } else if found.is_file() {
            copy_file(&from, &to)
        } else {
            return self.skip(path, "not a file");
        };
        match made {
            Ok(()) => self.made += 1,
            // Made by somebody else just now: theirs stays.
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {}
            Err(error) => self.failed(path, &error),
        }
    }

    fn whole_folder(&mut self, path: &Path, mixed: Option<&HashSet<PathBuf>>) {
        let (from, to) = (self.from.join(path), self.to.join(path));
        if is_worktree(&from) {
            return self.skip(path, "a worktree or submodule of its own");
        }
        let found;
        let mixed = match mixed {
            Some(mixed) => mixed,
            None => {
                let mut mixed = HashSet::new();
                if self.cloning {
                    self.look_through(path, &mut mixed);
                }
                found = mixed;
                &found
            }
        };
        if self.cloning && !mixed.contains(path) && to.symlink_metadata().is_err() {
            match clone(&from, &to) {
                Ok(()) => {
                    self.made += 1;
                    return;
                }
                // What was cloned before it failed is whole, and is kept.
                Err(error) if error.kind() == io::ErrorKind::StorageFull => {
                    return self.failed(path, &error);
                }
                // Another volume, or a file system without clones.
                Err(_) => self.cloning = false,
            }
        }
        let children = match std::fs::read_dir(&from) {
            Ok(children) => children,
            Err(error) => return self.failed(path, &error),
        };
        let new = to.symlink_metadata().is_err();
        if let Err(error) = self.folder(path) {
            return self.failed(path, &error);
        }
        for child in children.flatten() {
            self.entry(&path.join(child.file_name()), Some(mixed));
        }
        if new {
            // Last, since a folder may be read-only.
            if let Ok(found) = from.symlink_metadata() {
                let _ = std::fs::set_permissions(&to, found.permissions());
            }
        }
    }

    /// Whether everything in the folder `path` may be copied. If not, it and
    /// the folders inside it that hold something else go into `mixed`.
    fn look_through(&self, path: &Path, mixed: &mut HashSet<PathBuf>) -> bool {
        let here = self.from.join(path);
        let mut clean = !is_worktree(&here);
        match std::fs::read_dir(&here) {
            Ok(children) if clean => {
                for child in children.flatten() {
                    let inside = path.join(child.file_name());
                    clean &= match child.file_type() {
                        Ok(kind) if kind.is_dir() => self.look_through(&inside, mixed),
                        Ok(kind) if kind.is_symlink() => self.link_inside(&inside).is_some(),
                        Ok(kind) => kind.is_file(),
                        Err(_) => false,
                    };
                }
            }
            _ => clean = false,
        }
        if !clean {
            mixed.insert(path.to_path_buf());
        }
        clean
    }

    /// The target of the link at `path`, if it is relative and stays inside
    /// the repository, both as written and as it resolves now.
    fn link_inside(&self, path: &Path) -> Option<PathBuf> {
        let from = self.from.join(path);
        let target = std::fs::read_link(&from).ok()?;
        let mut depth = path
            .parent()
            .map_or(0, |parent| parent.components().count());
        for part in target.components() {
            match part {
                Component::Normal(_) => depth += 1,
                Component::CurDir => {}
                Component::ParentDir => depth = depth.checked_sub(1)?,
                Component::RootDir | Component::Prefix(_) => return None,
            }
        }
        match from.canonicalize() {
            Ok(real) if !real.starts_with(&self.real) => None,
            // A link to nothing is as harmless there as it is here.
            _ => Some(target),
        }
    }
}

fn is_dir(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|found| found.is_dir())
}

#[cfg(unix)]
fn make_link(target: &Path, to: &Path) -> io::Result<()> {
    std::os::unix::fs::symlink(target, to)
}

#[cfg(not(unix))]
fn make_link(_target: &Path, _to: &Path) -> io::Result<()> {
    Err(io::Error::other("links are not copied on this system"))
}

/// Copies a file to a path where nothing is. Fails with `AlreadyExists`,
/// changing nothing, when there is something after all.
fn copy_file(from: &Path, to: &Path) -> io::Result<()> {
    match clone(from, to) {
        Err(error) if error.kind() != io::ErrorKind::AlreadyExists => {}
        done => return done,
    }
    let mut read = std::fs::OpenOptions::new();
    let mut write = std::fs::OpenOptions::new();
    read.read(true);
    // `create_new` neither replaces a file nor follows a link.
    write.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        read.custom_flags(libc::O_NOFOLLOW);
        // Nobody else may read a secret before its own mode is set below.
        write.mode(0o600);
    }
    let mut source = read.open(from)?;
    let mut copy = write.open(to)?;
    let done = io::copy(&mut source, &mut copy)
        .and_then(|_| source.metadata())
        .and_then(|found| copy.set_permissions(found.permissions()));
    if done.is_err() {
        // Half a file is worse than none.
        let _ = std::fs::remove_file(to);
    }
    done
}

/// Clones a file, or a folder with everything in it, without following
/// links. Fails if anything is at `to`.
#[cfg(target_os = "macos")]
fn clone(from: &Path, to: &Path) -> io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let from = std::ffi::CString::new(from.as_os_str().as_bytes())?;
    let to = std::ffi::CString::new(to.as_os_str().as_bytes())?;
    /// From `<sys/clonefile.h>`; the libc crate does not have it.
    const CLONE_NOFOLLOW: u32 = 1;
    // SAFETY: both are NUL-terminated strings that outlive the call.
    match unsafe { libc::clonefile(from.as_ptr(), to.as_ptr(), CLONE_NOFOLLOW) } {
        0 => Ok(()),
        _ => Err(io::Error::last_os_error()),
    }
}

#[cfg(not(target_os = "macos"))]
fn clone(_from: &Path, _to: &Path) -> io::Result<()> {
    Err(io::ErrorKind::Unsupported.into())
}

#[cfg(all(test, unix))]
mod tests {
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt};

    use super::*;

    fn write(root: &Path, path: &str, text: &str) {
        let file = root.join(path);
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(file, text).unwrap();
    }

    /// `main` and `new` side by side in a temporary folder.
    fn sides() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().canonicalize().unwrap();
        let (from, to) = (root.join("main"), root.join("new"));
        fs::create_dir(&from).unwrap();
        fs::create_dir(&to).unwrap();
        (tmp, from, to)
    }

    fn items(paths: &[&str]) -> Vec<Item> {
        paths
            .iter()
            .map(|path| Item {
                path: path.trim_end_matches('/').into(),
                dir: path.ends_with('/'),
            })
            .collect()
    }

    fn picked(root: &Path, ignored: &[&str], patterns: &str) -> Vec<String> {
        let patterns = Patterns::new(&[patterns]);
        let mut found = Vec::new();
        for item in items(ignored) {
            pick(root, item, &patterns, &mut found);
        }
        let mut names: Vec<String> = found
            .iter()
            .map(|item| item.path.to_string_lossy().into_owned())
            .collect();
        names.sort();
        names
    }

    #[test]
    fn patterns_pick_ignored_paths_and_search_only_folders_they_lead_through() {
        let (_tmp, from, _) = sides();
        write(&from, "node_modules/pkg/.env", "");
        write(&from, "dist/config/a.json", "");
        write(&from, "dist/config/b.txt", "");
        write(&from, "dist/other/a.json", "");
        let ignored = ["dist/", "node_modules/", ".env", "apps/web/.env.local"];
        let picked = |patterns| picked(&from, &ignored, patterns);

        assert_eq!(picked(".env*"), [".env", "apps/web/.env.local"]);
        assert_eq!(picked("# note\n\n/.env\n"), [".env"]);
        assert_eq!(picked("node_modules/\n"), ["node_modules"]);
        assert_eq!(picked("dist/config/*.json"), ["dist/config/a.json"]);
        assert_eq!(
            picked("dist/**/*.json"),
            ["dist/config/a.json", "dist/other/a.json"]
        );
        assert_eq!(picked(".env*\n!.env.local"), [".env"]);
        assert!(Patterns::new(&["# nothing\n!x"]).is_empty());
    }

    #[test]
    fn what_is_already_there_is_never_replaced() {
        for cloning in [true, false] {
            let (_tmp, from, to) = sides();
            write(&from, ".env", "main's");
            write(&from, "cache/a", "main's");
            write(&from, "cache/b", "main's");
            write(&to, ".env", "own");
            write(&to, "cache/a", "own");
            let report = run(&from, &to, &[".env", "cache/"], cloning);
            assert_eq!(fs::read_to_string(to.join(".env")).unwrap(), "own");
            assert_eq!(fs::read_to_string(to.join("cache/a")).unwrap(), "own");
            assert_eq!(fs::read_to_string(to.join("cache/b")).unwrap(), "main's");
            assert_eq!((report.copied, report.skipped_total), (1, 0));
        }
    }

    /// [`copy`], with or without cloning.
    fn run(from: &Path, to: &Path, paths: &[&str], cloning: bool) -> Report {
        if cloning {
            return copy(from, to, &items(paths));
        }
        let mut copy = Copy {
            from,
            to,
            real: from.to_path_buf(),
            cloning: false,
            made: 0,
            full: false,
            report: Report::default(),
        };
        for item in items(paths) {
            let before = copy.made;
            if copy.folders_above(&item.path) {
                copy.entry(&item.path, None);
            }
            copy.report.copied += usize::from(copy.made > before);
        }
        copy.report
    }

    #[test]
    fn a_link_in_the_new_worktree_is_not_written_through() {
        let (tmp, from, to) = sides();
        let outside = tmp.path().join("outside");
        fs::create_dir(&outside).unwrap();
        write(&from, "config/.env", "secret");
        write(&from, ".env", "secret");
        write(&from, "data/x", "secret");
        // The branch has links where the main worktree has folders and files.
        symlink(&outside, to.join("config")).unwrap();
        symlink(outside.join("env"), to.join(".env")).unwrap();
        symlink(&outside, to.join("data")).unwrap();

        let report = copy(&from, &to, &items(&["config/.env", ".env", "data/"]));
        assert_eq!(report.copied, 0);
        assert_eq!(fs::read_dir(&outside).unwrap().count(), 0);
        let named: Vec<&str> = report.skipped.iter().map(|s| s.path.as_str()).collect();
        assert_eq!(named, ["config/.env", "data"]);
    }

    #[test]
    fn links_that_leave_the_repository_are_left_out_and_others_stay_links() {
        for cloning in [true, false] {
            let (tmp, from, to) = sides();
            let secret = tmp.path().join("secret");
            fs::write(&secret, "outside").unwrap();
            write(&from, "deps/pkg/cli.js", "js");
            fs::create_dir(from.join("deps/.bin")).unwrap();
            symlink("../pkg/cli.js", from.join("deps/.bin/cli")).unwrap();
            symlink(&secret, from.join("deps/absolute")).unwrap();
            symlink("../../secret", from.join("deps/up")).unwrap();
            // Stays inside as written, but leads out through another link.
            symlink(tmp.path(), from.join("away")).unwrap();
            symlink("../away/secret", from.join("deps/around")).unwrap();
            symlink(tmp.path(), from.join("linked")).unwrap();

            let report = run(&from, &to, &["deps/", "linked"], cloning);
            assert_eq!(fs::read_to_string(to.join("deps/.bin/cli")).unwrap(), "js");
            assert!(to.join("deps/.bin/cli").is_symlink());
            for left_out in ["deps/absolute", "deps/up", "deps/around", "linked"] {
                assert!(
                    to.join(left_out).symlink_metadata().is_err(),
                    "{left_out} was copied"
                );
            }
            assert_eq!((report.copied, report.skipped_total), (1, 4));
        }
    }

    #[test]
    fn other_worktrees_inside_the_main_one_are_left_out() {
        let (_tmp, from, _) = sides();
        write(&from, "trees/one/.git", "gitdir: /elsewhere");
        write(&from, "trees/one/file", "");
        write(&from, "trees/notes", "kept");
        // The new worktree itself may be in there.
        let to = from.join("trees/new");
        write(&to, ".git", "gitdir: /elsewhere");
        let report = copy(&from, &to, &items(&["trees/"]));
        assert_eq!(fs::read_to_string(to.join("trees/notes")).unwrap(), "kept");
        assert!(!to.join("trees/one").exists() && !to.join("trees/new").exists());
        assert_eq!(report.skipped_total, 2);
    }

    #[test]
    fn modes_are_kept_and_a_worktree_that_went_is_not_made_again() {
        for cloning in [true, false] {
            let (_tmp, from, to) = sides();
            write(&from, ".env", "x");
            write(&from, "bin/tool", "x");
            let mode = |path: &Path, mode| {
                fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap()
            };
            mode(&from.join(".env"), 0o600);
            mode(&from.join("bin/tool"), 0o755);
            run(&from, &to, &[".env", "bin/"], cloning);
            let has = |path: &str| fs::metadata(to.join(path)).unwrap().permissions().mode();
            assert_eq!(has(".env") & 0o777, 0o600);
            assert_eq!(has("bin/tool") & 0o777, 0o755);

            fs::remove_dir_all(&to).unwrap();
            let report = run(&from, &to, &[".env", "bin/"], cloning);
            assert!(!to.exists());
            assert_eq!((report.copied, report.skipped_total), (0, 2));
        }
    }
}
