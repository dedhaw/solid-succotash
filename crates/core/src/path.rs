//! The directories the daemon searches for programs it starts on the user's
//! behalf: agent CLIs and local model commands.

use std::ffi::OsString;
use std::path::PathBuf;

/// `PATH` plus the places command-line tools are commonly installed.
///
/// A Mac app started from Finder gets a minimal `PATH` without Homebrew or the
/// user's own bin directories, so searching `PATH` alone would report every
/// agent as missing and find no local model program.
pub(crate) fn search_path(path: Option<OsString>, home: Option<PathBuf>) -> OsString {
    let mut dirs: Vec<PathBuf> = path
        .as_ref()
        .map(|path| std::env::split_paths(path).collect())
        .unwrap_or_default();
    let mut extra = vec![
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ];
    if let Some(home) = home {
        for sub in [
            ".local/bin",
            ".cargo/bin",
            ".bun/bin",
            ".npm-global/bin",
            ".opencode/bin",
        ] {
            extra.push(home.join(sub));
        }
    }
    for dir in extra {
        if !dirs.contains(&dir) {
            dirs.push(dir);
        }
    }
    std::env::join_paths(dirs).unwrap_or_else(|_| path.unwrap_or_default())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::*;

    #[test]
    fn search_path_keeps_path_first_and_adds_common_install_dirs_once() {
        let path = std::env::join_paths(["/usr/bin", "/opt/homebrew/bin"]).unwrap();
        let joined = search_path(Some(path), Some(PathBuf::from("/home/me")));
        let dirs: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(dirs[0], PathBuf::from("/usr/bin"));
        assert_eq!(
            dirs.iter()
                .filter(|dir| dir.as_path() == Path::new("/opt/homebrew/bin"))
                .count(),
            1
        );
        assert!(dirs.contains(&PathBuf::from("/home/me/.local/bin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
    }

    #[test]
    fn search_path_works_without_path_or_home() {
        let joined = search_path(None, None);
        let dirs: Vec<PathBuf> = std::env::split_paths(&joined).collect();
        assert_eq!(
            dirs,
            vec![
                PathBuf::from("/opt/homebrew/bin"),
                PathBuf::from("/usr/local/bin")
            ]
        );
    }

    #[test]
    fn a_home_that_cannot_be_part_of_a_path_leaves_path_as_it_was() {
        // `:` separates the entries of PATH, so this home cannot be one.
        let joined = search_path(Some("/usr/bin:/bin".into()), Some("/home/a:b".into()));
        assert_eq!(joined, OsString::from("/usr/bin:/bin"));
    }
}
