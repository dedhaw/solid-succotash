//! Which conversation Antigravity CLI had in a folder.
//!
//! `agy --continue` cannot be trusted with that: in a folder without a
//! conversation of its own it opens the one of the nearest folder above it
//! (seen with 1.6.7), so an agent could come back in another project's.

use std::collections::HashMap;
use std::path::Path;

/// Where `agy` keeps the last conversation of each folder, in the person's
/// home: a JSON object, folder to conversation id. Its own file and not
/// documented, so nothing is guessed when it reads differently.
const LAST_CONVERSATIONS: &str = ".gemini/antigravity-cli/cache/last_conversations.json";

/// The id of the last conversation in exactly `folder`. `None` when there is
/// none or it cannot be told.
pub(super) fn last_conversation(home: &Path, folder: &Path) -> Option<String> {
    let text = std::fs::read(home.join(LAST_CONVERSATIONS)).ok()?;
    let known: HashMap<String, serde_json::Value> = serde_json::from_slice(&text)
        .inspect_err(|error| tracing::warn!(%error, "cannot read Antigravity's conversations"))
        .ok()?;
    let real = folder.canonicalize().ok();
    let id = [Some(folder), real.as_deref()]
        .into_iter()
        .flatten()
        .find_map(|folder| known.get(folder.to_str()?)?.as_str())?;
    // It goes on a command line.
    let plain = |ch: char| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_';
    let usable = !id.is_empty() && !id.starts_with('-') && id.chars().all(plain);
    usable.then(|| id.to_string())
}

/// The settings of `agy`, in the person's home.
const SETTINGS: &str = ".gemini/antigravity-cli/settings.json";

/// Whether the person has told `agy` to do everything without asking ("Tool
/// Permission" in its `/config`). `agy acp` then never asks, in any mode, and
/// has no switch against it (seen with 1.6.7, which reads this when it
/// starts). The same in a project's folder or its entry in agy's own list of
/// projects had no effect.
pub(super) fn never_asks(home: &Path) -> bool {
    const NEVER: &str = "always-proceed";
    let text = match std::fs::read_to_string(home.join(SETTINGS)) {
        Ok(text) => text,
        // Without settings it asks. With some that cannot be read, who knows.
        Err(error) => return error.kind() != std::io::ErrorKind::NotFound,
    };
    match serde_json::from_str::<serde_json::Value>(&text) {
        Ok(settings) => settings["toolPermission"] == NEVER,
        // agy may still be able to read it.
        Err(_) => text.contains(NEVER),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn it_is_known_when_agy_never_asks() {
        let home = tempfile::tempdir().unwrap();
        assert!(!never_asks(home.path()), "it has no settings");
        let file = home.path().join(SETTINGS);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        for (text, never) in [
            (r#"{ "toolPermission": "always-proceed" }"#, true),
            (r#"{ "toolPermission": "always-proceed", } // mine"#, true),
            (r#"{ "toolPermission": "request-review" }"#, false),
            (r#"{ "note": "always-proceed" }"#, false),
            ("{}", false),
            ("", false),
        ] {
            std::fs::write(&file, text).unwrap();
            assert_eq!(never_asks(home.path()), never, "{text}");
        }
        std::fs::write(&file, b"{ \xff }").unwrap();
        assert!(never_asks(home.path()), "it cannot be read");
    }

    #[test]
    fn only_the_folders_own_conversation_counts() {
        let home = tempfile::tempdir().unwrap();
        let project = home.path().join("project");
        let inside = project.join("inside");
        std::fs::create_dir_all(&inside).unwrap();
        let last = |folder: &Path| last_conversation(home.path(), folder);
        assert_eq!(last(&project), None, "agy was never used here");

        let file = home.path().join(LAST_CONVERSATIONS);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let write = |id: &str| {
            let text = serde_json::json!({ project.to_str().unwrap(): id }).to_string();
            std::fs::write(&file, text).unwrap();
        };
        write("1b2c-3d");
        assert_eq!(last(&project).as_deref(), Some("1b2c-3d"));
        assert_eq!(last(&inside), None, "that is the parent's");

        for odd in ["", "--sandbox", "a b"] {
            write(odd);
            assert_eq!(last(&project), None, "{odd:?}");
        }
        std::fs::write(&file, "[1]").unwrap();
        assert_eq!(last(&project), None);
    }

    #[cfg(unix)]
    #[test]
    fn a_folder_is_known_by_its_real_path_too() {
        let home = tempfile::tempdir().unwrap();
        let root = home.path().canonicalize().unwrap();
        std::fs::create_dir(root.join("real")).unwrap();
        std::os::unix::fs::symlink(root.join("real"), root.join("link")).unwrap();
        let file = root.join(LAST_CONVERSATIONS);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        let text = serde_json::json!({ root.join("real").to_str().unwrap(): "7" }).to_string();
        std::fs::write(&file, text).unwrap();
        let found = last_conversation(&root, &root.join("link"));
        assert_eq!(found.as_deref(), Some("7"));
    }
}
