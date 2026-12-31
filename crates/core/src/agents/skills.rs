//! The skills the app brings for the agents' CLIs. For now one: `monitor-pr`,
//! which the chat's `/monitor-pr` command runs.
//!
//! Claude Code reads skills from `skills/<name>/SKILL.md` in its
//! configuration folder (<https://code.claude.com/docs/en/skills>), and a
//! message `/monitor-pr 12` then runs the skill. [`install`] puts the file
//! there when the app starts (ADR-025). A provider without the skill is sent
//! what the skill says as the message instead ([`instructions`]), so the
//! command works in every chat, and nothing rests on the file.

use std::path::{Path, PathBuf};

/// The name of the skill, and of the command that runs it.
pub const MONITOR_PR: &str = "monitor-pr";

const MONITOR_PR_SKILL: &str = include_str!("skills/monitor-pr/SKILL.md");

/// In every file the app installs. A file at the same place without it is
/// the person's own and is left alone.
const MARKER: &str = "<!-- Installed by the Workspace app";

/// What [`install`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Installed {
    /// Written, new or over an older version of the app's.
    Written,
    /// Already there as it should be.
    Current,
    /// A file is there that the app did not write, or that the person took
    /// over by removing the marker.
    Theirs,
    /// The CLI has no configuration folder here: it is not used on this
    /// machine, and nothing is made for it.
    NoCli,
}

/// Claude Code's configuration folder: `CLAUDE_CONFIG_DIR`, else `~/.claude`.
pub fn claude_dir() -> Option<PathBuf> {
    std::env::var_os("CLAUDE_CONFIG_DIR")
        .filter(|dir| !dir.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".claude")))
}

/// Puts the app's skills into Claude Code's configuration folder `dir`.
/// Called when the app starts, never by a test with the real folder.
pub fn install(dir: &Path) -> std::io::Result<Installed> {
    if !dir.is_dir() {
        return Ok(Installed::NoCli);
    }
    let folder = dir.join("skills").join(MONITOR_PR);
    let file = folder.join("SKILL.md");
    match std::fs::read_to_string(&file) {
        Ok(there) if there == MONITOR_PR_SKILL => return Ok(Installed::Current),
        Ok(there) if !there.contains(MARKER) => return Ok(Installed::Theirs),
        Ok(_) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        // Not readable as text: not the app's.
        Err(error) if error.kind() == std::io::ErrorKind::InvalidData => {
            return Ok(Installed::Theirs)
        }
        Err(error) => return Err(error),
    }
    std::fs::create_dir_all(&folder)?;
    // Whole or not at all: the CLI may read it at any moment.
    let new = folder.join(".SKILL.md.new");
    std::fs::write(&new, MONITOR_PR_SKILL)?;
    std::fs::rename(&new, &file)?;
    Ok(Installed::Written)
}

/// [`install`] into the real folder, in the background. Failing is logged
/// and nothing more: the command works without the file.
pub fn install_at_start() {
    let Some(dir) = claude_dir() else { return };
    let work = move || match install(&dir) {
        Ok(done) => tracing::debug!(?done, "skills for Claude Code"),
        Err(error) => tracing::warn!(%error, "could not install the skills for Claude Code"),
    };
    match tokio::runtime::Handle::try_current() {
        Ok(runtime) => drop(runtime.spawn_blocking(work)),
        Err(_) => work(),
    }
}

/// The arguments of a message that is the `/monitor-pr` command, else `None`.
pub fn monitor_asked(text: &str) -> Option<&str> {
    let rest = text.trim().strip_prefix('/')?.strip_prefix(MONITOR_PR)?;
    (rest.is_empty() || rest.starts_with(char::is_whitespace)).then(|| rest.trim())
}

/// What the skill says, as a message for an agent that does not have it.
pub fn monitor_instructions(arguments: &str) -> String {
    // Without the front matter and the marker, which are for the CLI.
    let body = MONITOR_PR_SKILL
        .splitn(3, "---\n")
        .nth(2)
        .unwrap_or(MONITOR_PR_SKILL);
    let body: Vec<&str> = body
        .lines()
        .filter(|line| !line.starts_with(MARKER))
        .collect();
    let arguments = match arguments.trim() {
        "" => "(none given)",
        given => given,
    };
    body.join("\n").trim().replace("$ARGUMENTS", arguments)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_skill_is_installed_once_and_kept_up_to_date() {
        let tmp = tempfile::tempdir().unwrap();
        // No folder of the CLI: none is made.
        let missing = tmp.path().join("none");
        assert_eq!(install(&missing).unwrap(), Installed::NoCli);
        assert!(!missing.exists());

        let dir = tmp.path().join(".claude");
        std::fs::create_dir(&dir).unwrap();
        let file = dir.join("skills/monitor-pr/SKILL.md");
        assert_eq!(install(&dir).unwrap(), Installed::Written);
        let written = std::fs::read_to_string(&file).unwrap();
        assert!(written.starts_with("---\nname: monitor-pr\n"));
        assert!(written.contains(MARKER));
        assert_eq!(install(&dir).unwrap(), Installed::Current);

        // An older version of the app's is replaced.
        std::fs::write(&file, format!("old\n{MARKER} -->\n")).unwrap();
        assert_eq!(install(&dir).unwrap(), Installed::Written);
        assert_eq!(std::fs::read_to_string(&file).unwrap(), written);
        assert!(!dir.join("skills/monitor-pr/.SKILL.md.new").exists());
    }

    #[test]
    fn a_persons_own_skill_of_that_name_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join("skills/monitor-pr/SKILL.md");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "---\nname: monitor-pr\n---\nMine.\n").unwrap();
        assert_eq!(install(tmp.path()).unwrap(), Installed::Theirs);
        assert!(std::fs::read_to_string(&file).unwrap().ends_with("Mine.\n"));
    }

    #[test]
    fn the_command_is_told_from_other_messages() {
        assert_eq!(monitor_asked("/monitor-pr"), Some(""));
        assert_eq!(monitor_asked("  /monitor-pr  532 \n"), Some("532"));
        assert_eq!(monitor_asked("/monitor-pr #7 and merge"), Some("#7 and merge"));
        for other in ["", "monitor-pr", "/monitor-prs", "/monitor", "do /monitor-pr 1"] {
            assert_eq!(monitor_asked(other), None, "{other}");
        }
    }

    #[test]
    fn an_agent_without_the_skill_is_sent_what_it_says() {
        let sent = monitor_instructions(" 532 ");
        assert!(sent.starts_with("# Monitor a pull request"));
        assert!(sent.contains("Pull request to monitor: 532\n"));
        assert!(sent.contains("gh pr checks <number> --watch"));
        assert!(!sent.contains("$ARGUMENTS") && !sent.contains(MARKER));
        assert!(!sent.contains("argument-hint"));
        assert!(monitor_instructions("").contains("monitor: (none given)"));
    }
}
