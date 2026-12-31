//! What is uncommitted in a worktree: every file that differs from HEAD
//! (staged, unstaged and untracked together), with line counts, and the
//! unified diff of one file. Or, for a branch, every file that differs from
//! the commit where it left the default branch.
//!
//! Nothing is stored and nothing is watched: each call asks git. Only the
//! root of a worktree of a registered repository is inspected; see
//! `worktrees::Service::worktree_root`.

mod parse;

#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use workspace_protocol::changes::{
    Against, Base, ChangeStatus, Changes, FileChange, FileDiff, Totals,
};

use crate::fs::paths;
use crate::worktrees::{self, git};
use crate::{Context, Error, Result};

/// Most files listed for one worktree. A worktree with more is almost always
/// one with a build directory that is not ignored.
pub const MAX_FILES: usize = 2000;
/// Largest diff returned for one file.
pub const MAX_DIFF_BYTES: usize = 1024 * 1024;
/// Largest untracked file whose lines are counted.
pub const MAX_UNTRACKED_BYTES: u64 = 4 * 1024 * 1024;
/// How much of an untracked file is inspected to decide whether it is
/// binary. The same amount git looks at.
const BINARY_SNIFF_BYTES: usize = 8000;

/// Options that make `git diff` print the same thing whatever the user's git
/// configuration says: no colour, no external diff or textconv program (which
/// would run a command of the repository's choosing), fixed prefixes.
const DIFF_OPTIONS: [&str; 5] = [
    "--no-color",
    "--no-ext-diff",
    "--no-textconv",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];

pub struct Service {
    #[allow(dead_code)]
    ctx: Context,
    worktrees: Arc<worktrees::Service>,
}

impl Service {
    pub fn new(ctx: Context, worktrees: Arc<worktrees::Service>) -> Self {
        Self { ctx, worktrees }
    }

    /// Every file in `worktree` that differs from HEAD, or from where its
    /// branch began, sorted by path.
    pub async fn list(&self, worktree: &str, against: Against) -> Result<Changes> {
        let root = self.worktrees.worktree_root(worktree).await?;
        let branch = match against {
            Against::Head => None,
            Against::Branch => branch_base(&root).await?,
        };
        let base = match &branch {
            Some(branch) => branch.commit.clone(),
            None => base(&root).await?,
        };

        let (statuses, counts, untracked, unmerged) = tokio::try_join!(
            git::run(&root, ["diff", "--name-status", "-z", "-M", &base, "--"]),
            git::run(
                &root,
                [
                    "diff",
                    "--numstat",
                    "-z",
                    "-M",
                    "--no-ext-diff",
                    "--no-textconv",
                    &base,
                    "--",
                ],
            ),
            git::run(&root, ["ls-files", "--others", "--exclude-standard", "-z"]),
            // Against HEAD a conflicted file is just "modified"; only the
            // index knows it is unmerged.
            git::run(&root, ["diff", "--name-only", "--diff-filter=U", "-z"]),
        )?;

        let counts = parse::numstat(&counts);
        // Keyed by path, so the list comes out sorted.
        let mut files: BTreeMap<String, FileChange> = BTreeMap::new();
        for entry in parse::name_status(&statuses) {
            let count = counts.get(&entry.path).copied().unwrap_or_default();
            let change = FileChange {
                path: entry.path,
                old_path: entry.old_path,
                status: entry.status,
                added: count.added,
                removed: count.removed,
                binary: count.binary,
            };
            files.insert(change.path.clone(), change);
        }
        for path in unmerged.split('\0').filter(|path| !path.is_empty()) {
            if let Some(file) = files.get_mut(path) {
                file.status = ChangeStatus::Conflicted;
                file.old_path = None;
            }
        }

        let untracked: Vec<String> = untracked
            .split('\0')
            .filter(|path| !path.is_empty())
            .map(str::to_string)
            .collect();
        let total = files.len() + untracked.len();
        let room = MAX_FILES.saturating_sub(files.len());
        let counted = {
            let root = root.clone();
            blocking(move || {
                Ok(untracked
                    .into_iter()
                    .take(room)
                    .map(|path| untracked_change(&root, path))
                    .collect::<Vec<_>>())
            })
            .await?
        };
        for change in counted {
            files.entry(change.path.clone()).or_insert(change);
        }

        let files: Vec<FileChange> = files.into_values().take(MAX_FILES).collect();
        let totals = files.iter().fold(Totals::default(), |sum, file| Totals {
            files: sum.files + 1,
            added: sum.added.saturating_add(file.added),
            removed: sum.removed.saturating_add(file.removed),
        });
        Ok(Changes {
            worktree: root.to_string_lossy().into_owned(),
            truncated: total > files.len(),
            files,
            totals,
            base: branch,
        })
    }

    /// The unified diff of one file against HEAD, or against the commit
    /// `since` ([`Base::commit`]). Empty when the file has no change (or is
    /// ignored).
    pub async fn diff(
        &self,
        worktree: &str,
        path: &str,
        old_path: Option<&str>,
        since: Option<&str>,
    ) -> Result<FileDiff> {
        let root = self.worktrees.worktree_root(worktree).await?;
        let rel = relative(path)?;
        let old = old_path
            .filter(|old| !old.is_empty())
            .map(relative)
            .transpose()?;
        let base = match since.filter(|since| !since.is_empty()) {
            Some(since) => commit(since)?.to_string(),
            None => base(&root).await?,
        };

        // Pathspecs are taken literally (`*` and `:(...)` are not patterns),
        // and everything after `--` is a path, never an option.
        let mut args = vec!["--literal-pathspecs", "-c", "core.quotepath=false", "diff"];
        args.extend(DIFF_OPTIONS);
        args.extend(["-M", &base, "--", &rel]);
        args.extend(old.as_deref());
        let (output, truncated) = git::output_capped(&root, args, MAX_DIFF_BYTES).await?;
        if !output.success {
            return Err(Error::Invalid(failure(&output.stderr, "git diff failed")));
        }
        if !output.stdout.is_empty() || truncated {
            return Ok(file_diff(rel, output.stdout, truncated));
        }

        // Nothing against the base: unchanged, ignored, or untracked. Only an
        // untracked file has something to show.
        let listed = git::run(
            &root,
            [
                "--literal-pathspecs",
                "ls-files",
                "--others",
                "--exclude-standard",
                "-z",
                "--",
                &rel,
            ],
        )
        .await?;
        if !listed.split('\0').any(|listed| listed == rel) {
            return Ok(file_diff(rel, String::new(), false));
        }
        let (text, truncated) = untracked_diff(&root, &rel).await?;
        Ok(file_diff(rel, text, truncated))
    }
}

fn file_diff(path: String, diff: String, truncated: bool) -> FileDiff {
    FileDiff {
        binary: parse::is_binary_diff(&diff),
        path,
        diff,
        truncated,
    }
}

/// A client path as a clean `/`-separated relative path. `..` and absolute
/// paths are refused, as they are for file access.
fn relative(path: &str) -> Result<String> {
    let clean = paths::clean_relative(path)?;
    if clean.as_os_str().is_empty() {
        return Err(Error::Invalid("a file path is required".into()));
    }
    Ok(paths::to_slash(&clean))
}

fn failure(stderr: &str, fallback: &str) -> String {
    let message = git::readable(stderr);
    if message.is_empty() {
        fallback.to_string()
    } else {
        message
    }
}

/// What the working tree is compared with: HEAD, or the empty tree in a
/// repository that has no commit yet (where everything staged is "added").
async fn base(root: &Path) -> Result<String> {
    let head = git::output(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).await?;
    if head.success {
        return Ok(head.stdout.trim().to_string());
    }
    // Computed rather than hard-coded, so SHA-256 repositories work too.
    Ok(git::run(root, ["hash-object", "-t", "tree", "/dev/null"])
        .await?
        .trim()
        .to_string())
}

/// Where the branch checked out in `root` left the repository's default
/// branch, or None when there is no commit or no such branch.
///
/// The default branch is what `origin/HEAD` names, else `main`, else `master`.
/// Both the local one and origin's are looked at and the later meeting point
/// wins: either can be behind the other. The default branch itself is compared
/// with origin's: what was not pushed.
async fn branch_base(root: &Path) -> Result<Option<Base>> {
    let named = git::output(
        root,
        ["symbolic-ref", "--quiet", "refs/remotes/origin/HEAD"],
    )
    .await?;
    let named = named
        .stdout
        .trim()
        .strip_prefix("refs/remotes/origin/")
        .map(str::to_string);
    let current = git::output(root, ["symbolic-ref", "--quiet", "HEAD"]).await?;
    let current = current.stdout.trim().to_string();

    let names = named
        .into_iter()
        .chain(["main".to_string(), "master".to_string()]);
    for name in names {
        let local = format!("refs/heads/{name}");
        let remote = format!("refs/remotes/origin/{name}");
        let mut found: Option<Base> = None;
        for (reference, label) in [(&local, name.clone()), (&remote, format!("origin/{name}"))] {
            if *reference == current {
                continue;
            }
            // Fails when there is no such branch, or nothing in common with it.
            let meeting = git::output(root, ["merge-base", "HEAD", reference]).await?;
            if !meeting.success {
                continue;
            }
            let commit = meeting.stdout.trim().to_string();
            let later = match &found {
                None => true,
                Some(before) => {
                    before.commit != commit
                        && git::output(
                            root,
                            ["merge-base", "--is-ancestor", &before.commit, &commit],
                        )
                        .await?
                        .success
                }
            };
            if later {
                found = Some(Base {
                    name: label,
                    commit,
                });
            }
        }
        if let Some(mut base) = found {
            // For another branch it does not matter whose copy was nearer.
            if current != local {
                base.name = name;
            }
            return Ok(Some(base));
        }
        // Never pushed: there is nothing the default branch could be compared with.
        if current == local {
            return Ok(None);
        }
    }
    Ok(None)
}

/// A full object id from a client. Nothing else is taken: a name or an
/// expression could mean something to git that was not meant.
fn commit(id: &str) -> Result<&str> {
    if matches!(id.len(), 40 | 64) && id.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        Ok(id)
    } else {
        Err(Error::Invalid("base must be a full commit id".into()))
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

/// An untracked path as a change, counting its lines the way git would if it
/// were added. Anything that cannot be read counts no lines.
fn untracked_change(root: &Path, path: String) -> FileChange {
    let (added, binary) = match fs::symlink_metadata(root.join(&path)) {
        // A link is stored as one line: its target. It is never followed.
        Ok(meta) if meta.file_type().is_symlink() => (1, false),
        Ok(meta) if meta.is_file() && meta.len() > MAX_UNTRACKED_BYTES => (0, true),
        Ok(meta) if meta.is_file() => count_lines(&root.join(&path)).unwrap_or((0, false)),
        // A nested repository (listed as `dir/`), or gone since git listed it.
        _ => (0, false),
    };
    FileChange {
        path,
        old_path: None,
        status: ChangeStatus::Untracked,
        added,
        removed: 0,
        binary,
    }
}

/// Lines in a file, and whether it is binary (a NUL byte near the start).
fn count_lines(path: &Path) -> std::io::Result<(u32, bool)> {
    let mut bytes = Vec::new();
    fs::File::open(path)?
        .take(MAX_UNTRACKED_BYTES)
        .read_to_end(&mut bytes)?;
    if bytes.iter().take(BINARY_SNIFF_BYTES).any(|byte| *byte == 0) {
        return Ok((0, true));
    }
    let newlines = bytes.iter().filter(|byte| **byte == b'\n').count();
    // A last line without a newline is still a line.
    let unfinished = bytes.last().is_some_and(|byte| *byte != b'\n');
    Ok((
        u32::try_from(newlines + usize::from(unfinished)).unwrap_or(u32::MAX),
        false,
    ))
}

/// The diff that adding an untracked file would make.
async fn untracked_diff(root: &Path, rel: &str) -> Result<(String, bool)> {
    // The file's folder must really be inside the worktree: git lists paths,
    // it does not promise a parent was not swapped for a link since.
    let target: PathBuf = {
        let (root, rel) = (root.to_path_buf(), PathBuf::from(rel));
        blocking(move || {
            let root = root.canonicalize()?;
            paths::resolve_entry(&root, &rel)
        })
        .await?
    };
    let Ok(meta) = fs::symlink_metadata(&target) else {
        return Ok((String::new(), false));
    };
    if meta.file_type().is_symlink() {
        // Written by hand so the link is described, never followed.
        let link = fs::read_link(&target)?;
        return Ok((
            format!(
                "diff --git a/{rel} b/{rel}\nnew file mode 120000\n--- /dev/null\n+++ b/{rel}\n@@ -0,0 +1 @@\n+{}\n\\ No newline at end of file\n",
                link.to_string_lossy()
            ),
            false,
        ));
    }
    if !meta.is_file() {
        return Ok((String::new(), false));
    }

    let mut args = vec!["-c", "core.quotepath=false", "diff", "--no-index"];
    args.extend(DIFF_OPTIONS);
    args.extend(["--", "/dev/null", rel]);
    let (output, truncated) = git::output_capped(root, args, MAX_DIFF_BYTES).await?;
    // With --no-index, 1 means "they differ", which is the expected answer.
    if !truncated && !matches!(output.code, Some(0 | 1)) {
        return Err(Error::Invalid(failure(&output.stderr, "git diff failed")));
    }
    Ok((output.stdout, truncated))
}
