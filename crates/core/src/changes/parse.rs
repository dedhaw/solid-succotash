//! Parsers for the `-z` output of `git diff --name-status` and `--numstat`.

use std::collections::HashMap;

use workspace_protocol::changes::ChangeStatus;

/// One record of `git diff --name-status -z`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct StatusEntry {
    pub path: String,
    pub old_path: Option<String>,
    pub status: ChangeStatus,
}

/// Line counts of one file from `git diff --numstat -z`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Count {
    pub added: u32,
    pub removed: u32,
    pub binary: bool,
}

/// Parses `git diff --name-status -z`: `<status>\0<path>\0`, or for a rename
/// or copy `<status><score>\0<old>\0<new>\0`.
pub(super) fn name_status(text: &str) -> Vec<StatusEntry> {
    let mut fields = text.split('\0');
    let mut entries = Vec::new();
    while let Some(code) = fields.next() {
        let Some(letter) = code.chars().next() else {
            continue;
        };
        let Some(first) = fields.next() else { break };
        let (path, old_path) = if matches!(letter, 'R' | 'C') {
            let Some(new) = fields.next() else { break };
            (new, Some(first))
        } else {
            (first, None)
        };
        if path.is_empty() {
            continue;
        }
        let status = match letter {
            'A' => ChangeStatus::Added,
            'D' => ChangeStatus::Deleted,
            'R' => ChangeStatus::Renamed,
            'U' => ChangeStatus::Conflicted,
            // A copy is a new file as far as the reader is concerned.
            'C' => ChangeStatus::Added,
            // M, T (type change) and anything git adds later.
            _ => ChangeStatus::Modified,
        };
        entries.push(StatusEntry {
            path: path.to_string(),
            old_path: old_path
                .filter(|_| status == ChangeStatus::Renamed)
                .map(str::to_string),
            status,
        });
    }
    entries
}

/// Parses `git diff --numstat -z`, keyed by (new) path:
/// `<added>\t<removed>\t<path>\0`, or for a rename
/// `<added>\t<removed>\t\0<old>\0<new>\0`. Binary files have `-` for both.
pub(super) fn numstat(text: &str) -> HashMap<String, Count> {
    let mut fields = text.split('\0');
    let mut counts = HashMap::new();
    while let Some(record) = fields.next() {
        let mut parts = record.splitn(3, '\t');
        let (Some(added), Some(removed), Some(path)) = (parts.next(), parts.next(), parts.next())
        else {
            continue;
        };
        let path = if path.is_empty() {
            let (Some(_old), Some(new)) = (fields.next(), fields.next()) else {
                break;
            };
            new
        } else {
            path
        };
        let count = match (added.parse(), removed.parse()) {
            (Ok(added), Ok(removed)) => Count {
                added,
                removed,
                binary: false,
            },
            _ => Count {
                added: 0,
                removed: 0,
                binary: true,
            },
        };
        counts.insert(path.to_string(), count);
    }
    counts
}

/// Whether a diff is git's "Binary files a/x and b/x differ" notice rather
/// than hunks.
pub(super) fn is_binary_diff(diff: &str) -> bool {
    !diff.lines().any(|line| line.starts_with("@@"))
        && diff
            .lines()
            .any(|line| line.starts_with("Binary files ") && line.ends_with(" differ"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn name_status_reads_plain_and_renamed_records() {
        let entries = name_status(
            "M\0a b.txt\0R087\0old/x.rs\0new/x.rs\0D\0gone\0A\0new\0T\0link\0U\0both\0",
        );
        let summary: Vec<(&str, Option<&str>, ChangeStatus)> = entries
            .iter()
            .map(|entry| (entry.path.as_str(), entry.old_path.as_deref(), entry.status))
            .collect();
        assert_eq!(
            summary,
            vec![
                ("a b.txt", None, ChangeStatus::Modified),
                ("new/x.rs", Some("old/x.rs"), ChangeStatus::Renamed),
                ("gone", None, ChangeStatus::Deleted),
                ("new", None, ChangeStatus::Added),
                ("link", None, ChangeStatus::Modified),
                ("both", None, ChangeStatus::Conflicted),
            ]
        );
    }

    #[test]
    fn name_status_survives_empty_and_cut_input() {
        assert!(name_status("").is_empty());
        assert!(name_status("M\0").is_empty());
        assert!(name_status("R100\0only-old\0").is_empty());
        // What came before the cut is kept.
        let entries = name_status("M\0kept\0R100\0only-old");
        assert_eq!(entries.len(), 1);
        assert_eq!(entries[0].path, "kept");
        let counts = numstat("1\t0\tkept\x002\t0\t\0only-old");
        assert_eq!(counts.keys().collect::<Vec<_>>(), ["kept"]);
    }

    #[test]
    fn a_copy_is_a_new_file_without_an_old_path() {
        let entries = name_status("C100\0original\0copy\0M\0next\0");
        assert_eq!(
            entries,
            vec![
                StatusEntry {
                    path: "copy".into(),
                    old_path: None,
                    status: ChangeStatus::Added,
                },
                StatusEntry {
                    path: "next".into(),
                    old_path: None,
                    status: ChangeStatus::Modified,
                },
            ]
        );
    }

    #[test]
    fn numstat_reads_counts_renames_and_binary_files() {
        let counts = numstat("3\t1\ta\tb.txt\0-\t-\timg.png\x000\t2\t\0old.rs\0new.rs\0");
        assert_eq!(
            counts["a\tb.txt"],
            Count {
                added: 3,
                removed: 1,
                binary: false
            },
            "a tab in a file name stays part of the name"
        );
        assert!(counts["img.png"].binary);
        assert_eq!(counts["new.rs"].removed, 2);
        assert!(!counts.contains_key("old.rs"));
        assert!(numstat("").is_empty());
    }

    #[test]
    fn binary_diffs_are_recognised_by_gits_notice() {
        assert!(is_binary_diff(
            "diff --git a/i.png b/i.png\nindex 1..2 100644\nBinary files a/i.png and b/i.png differ\n"
        ));
        assert!(!is_binary_diff(
            "diff --git a/t b/t\n@@ -1 +1 @@\n-Binary files a and b differ\n+x\n"
        ));
        assert!(!is_binary_diff(""));
    }
}
