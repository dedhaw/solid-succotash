//! Parser for `git worktree list --porcelain [-z]`.
//!
//! The output is one record per worktree. A record is a run of attribute
//! lines (`worktree <path>`, `HEAD <sha>`, `branch <ref>`, or a bare flag such
//! as `detached`), and records are separated by an empty line. With `-z` the
//! line terminator is NUL instead of newline, which is the only form that
//! survives a newline in a path. The first record is always the main worktree.

/// One record, before it is tied to a registered repository.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Entry {
    pub path: String,
    pub head: Option<String>,
    pub branch: Option<String>,
    pub detached: bool,
    pub bare: bool,
    pub locked: bool,
    pub prunable: bool,
    /// `git worktree add` is still setting this worktree up.
    pub initializing: bool,
}

/// Parses the whole output. Accepts both the NUL-terminated (`-z`) and the
/// newline-terminated form. Unknown attributes are ignored so that a newer
/// git does not break listing.
pub(crate) fn parse(text: &str) -> Vec<Entry> {
    let separator = if text.contains('\0') { '\0' } else { '\n' };
    let mut entries = Vec::new();
    let mut current: Option<Entry> = None;

    for line in text.split(separator) {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if line.is_empty() {
            entries.extend(current.take());
            continue;
        }
        let (key, value) = match line.split_once(' ') {
            Some((key, value)) => (key, Some(value)),
            None => (line, None),
        };
        if key == "worktree" {
            // A new record always starts here, even if the blank line that
            // should have ended the previous one is missing.
            entries.extend(current.take());
            current = Some(Entry {
                path: value.unwrap_or_default().to_string(),
                ..Entry::default()
            });
            continue;
        }
        let Some(entry) = current.as_mut() else {
            continue;
        };
        match key {
            "HEAD" => entry.head = value.map(str::to_string),
            "branch" => {
                entry.branch =
                    value.map(|name| name.strip_prefix("refs/heads/").unwrap_or(name).to_string())
            }
            "detached" => entry.detached = true,
            "bare" => entry.bare = true,
            // `locked` and `prunable` may be followed by a reason.
            "locked" => {
                entry.locked = true;
                // Git holds this lock while it creates a worktree.
                entry.initializing = value == Some("initializing");
            }
            "prunable" => entry.prunable = true,
            _ => {}
        }
    }
    entries.extend(current);
    entries.retain(|entry| !entry.path.is_empty());
    entries
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_main_and_linked_worktrees() {
        let text = "worktree /repo\nHEAD 1111111111111111111111111111111111111111\nbranch refs/heads/main\n\n\
                    worktree /repo-feature\nHEAD 2222222222222222222222222222222222222222\nbranch refs/heads/feat/login\n\n";
        let entries = parse(text);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "/repo");
        assert_eq!(entries[0].branch.as_deref(), Some("main"));
        assert_eq!(
            entries[0].head.as_deref(),
            Some("1111111111111111111111111111111111111111")
        );
        assert_eq!(
            entries[1].branch.as_deref(),
            Some("feat/login"),
            "slashes in the branch name are kept"
        );
        assert!(!entries[1].detached && !entries[1].bare && !entries[1].locked);
    }

    #[test]
    fn parses_detached_bare_locked_and_prunable() {
        let text = "worktree /bare.git\nbare\n\n\
                    worktree /detached\nHEAD 3333333333333333333333333333333333333333\ndetached\n\n\
                    worktree /locked\nHEAD 4444444444444444444444444444444444444444\nbranch refs/heads/a\nlocked on a usb stick\n\n\
                    worktree /gone\nHEAD 5555555555555555555555555555555555555555\nbranch refs/heads/b\nlocked\nprunable gitdir file points to non-existent location\n\n";
        let entries = parse(text);
        assert_eq!(entries.len(), 4);

        assert!(entries[0].bare);
        assert_eq!(entries[0].head, None);
        assert_eq!(entries[0].branch, None);

        assert!(entries[1].detached);
        assert_eq!(entries[1].branch, None);
        assert!(entries[1].head.is_some());

        assert!(entries[2].locked, "locked with a reason");
        assert!(!entries[2].initializing, "locked by a person, not by git");
        let half = parse("worktree /half\nHEAD 4444444444444444444444444444444444444444\ndetached\nlocked initializing\n\n");
        assert!(half[0].locked && half[0].initializing);
        assert!(!entries[2].prunable);

        assert!(entries[3].locked, "locked without a reason");
        assert!(entries[3].prunable);
    }

    #[test]
    fn parses_the_nul_terminated_form_including_awkward_paths() {
        let text = "worktree /with space/and\nnewline\0HEAD 1111111111111111111111111111111111111111\0branch refs/heads/main\0\0\
                    worktree /other\0HEAD 2222222222222222222222222222222222222222\0detached\0\0";
        let entries = parse(text);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "/with space/and\nnewline");
        assert_eq!(entries[0].branch.as_deref(), Some("main"));
        assert!(entries[1].detached);
    }

    #[test]
    fn tolerates_missing_separators_unknown_attributes_and_empty_input() {
        assert!(parse("").is_empty());
        assert!(parse("\n\n").is_empty());

        // No trailing blank line, no blank line between records, CRLF, and an
        // attribute this parser has never heard of.
        let text = "worktree /a\r\nHEAD 1111111111111111111111111111111111111111\r\nfuture-flag yes\r\nworktree /b\r\ndetached";
        let entries = parse(text);
        assert_eq!(entries.len(), 2);
        assert_eq!(entries[0].path, "/a");
        assert!(entries[0].head.is_some());
        assert_eq!(entries[1].path, "/b");
        assert!(entries[1].detached);
    }

    #[test]
    fn attributes_before_any_worktree_line_are_ignored() {
        let entries = parse("HEAD 1111111111111111111111111111111111111111\n\nworktree /a\n\n");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].head, None);
    }
}
