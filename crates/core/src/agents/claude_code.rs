//! Whether Claude Code has a conversation in a folder.
//!
//! `claude --continue` exits with an error where there is none (seen with
//! 2.1.352), so an agent that was started and never used could not come back.

use std::path::Path;

/// Names longer than this may be shortened by a rule we do not know.
const NAME_MAX: usize = 180;

/// True only when it is clear that `folder` has no conversation. `config` is
/// Claude Code's own directory (`~/.claude`). It keeps a conversation as
/// `projects/<folder, every character but letters and digits as "-">/*.jsonl`.
/// That is its own affair and not documented, so in doubt the answer is false.
pub(super) fn never_used_in(config: &Path, folder: &Path) -> bool {
    let projects = config.join("projects");
    if !projects.is_dir() {
        return false;
    }
    let real = folder.canonicalize();
    has_none(&projects, folder) && real.map_or(true, |real| has_none(&projects, &real))
}

fn has_none(projects: &Path, folder: &Path) -> bool {
    let Some(folder) = folder.to_str().filter(|folder| folder.is_ascii()) else {
        return false;
    };
    if folder.len() > NAME_MAX {
        return false;
    }
    let name = folder.replace(|ch: char| !ch.is_ascii_alphanumeric(), "-");
    match std::fs::read_dir(projects.join(name)) {
        Ok(entries) => !entries.flatten().any(|entry| {
            let path = entry.path();
            path.extension()
                .is_some_and(|extension| extension == "jsonl")
        }),
        Err(error) => error.kind() == std::io::ErrorKind::NotFound,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_is_unused_until_it_has_a_conversation() {
        let config = tempfile::tempdir().unwrap();
        let folder = Path::new("/no/such/my.app_1");
        let unused = || never_used_in(config.path(), folder);
        assert!(!unused(), "not where Claude Code keeps them: not clear");

        let kept = config.path().join("projects/-no-such-my-app-1");
        std::fs::create_dir(config.path().join("projects")).unwrap();
        assert!(unused());
        std::fs::create_dir_all(kept.join("memory")).unwrap();
        assert!(unused());
        std::fs::write(kept.join("1b2c.jsonl"), "{}").unwrap();
        assert!(!unused());
    }

    #[test]
    fn a_name_that_may_be_written_another_way_is_not_clear() {
        let config = tempfile::tempdir().unwrap();
        std::fs::create_dir(config.path().join("projects")).unwrap();
        let long = format!("/{}", "a".repeat(NAME_MAX));
        assert!(!never_used_in(config.path(), Path::new(&long)));
        assert!(!never_used_in(config.path(), Path::new("/caf\u{e9}")));
    }
}
