//! Finding the status line command in the user's Claude Code settings, the
//! way Claude Code itself would pick it.
//!
//! Sources: <https://code.claude.com/docs/en/statusline>,
//! <https://code.claude.com/docs/en/settings> (precedence) and
//! <https://code.claude.com/docs/en/permissions> (workspace trust).

use std::path::{Path, PathBuf};

use serde_json::Value;
use workspace_protocol::statusline::Source;

/// Where Claude Code keeps what this feature reads. Tests point these at a
/// temporary directory; nothing else should build one by hand.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Sources {
    /// The user's Claude Code configuration directory (`~/.claude`), holding
    /// `settings.json`.
    pub user_dir: Option<PathBuf>,
    /// Claude Code's state file (`~/.claude.json`), which records the folders
    /// the user accepted the trust dialog for.
    pub state_file: Option<PathBuf>,
    /// The organization's `managed-settings.json`.
    pub managed_file: Option<PathBuf>,
}

impl Sources {
    /// The real locations on this machine. `CLAUDE_CONFIG_DIR` moves the
    /// configuration directory, as it does for Claude Code.
    pub fn detect() -> Self {
        let home = dirs::home_dir();
        let moved = std::env::var_os("CLAUDE_CONFIG_DIR")
            .filter(|dir| !dir.is_empty())
            .map(PathBuf::from);
        let state_file = match &moved {
            Some(dir) => Some(dir.join(".claude.json")),
            None => home.as_ref().map(|home| home.join(".claude.json")),
        };
        Self {
            user_dir: moved.or_else(|| home.map(|home| home.join(".claude"))),
            state_file,
            managed_file: managed_file(),
        }
    }
}

fn managed_file() -> Option<PathBuf> {
    if cfg!(target_os = "macos") {
        Some("/Library/Application Support/ClaudeCode/managed-settings.json".into())
    } else if cfg!(unix) {
        Some("/etc/claude-code/managed-settings.json".into())
    } else {
        None
    }
}

/// A status line command and where it was found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Configured {
    pub command: String,
    pub source: Source,
    pub refresh_interval: Option<u64>,
}

/// What the settings say about the status line of one worktree.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum Decision {
    Run(Configured),
    NotConfigured,
    /// Switched off; the text says by what.
    Disabled(String),
}

/// Reads the settings files that apply to `worktree` and decides what, if
/// anything, to run. Precedence, highest first: managed, project local,
/// project, user. The first file that has a `statusLine` wins.
///
/// `main` is the repository's main checkout: Claude Code keeps
/// `settings.local.json` there for every worktree of the repository.
pub(super) fn decide(sources: &Sources, worktree: &Path, main: &Path) -> Decision {
    let files = [
        (Source::Managed, sources.managed_file.clone()),
        (
            Source::Local,
            Some(main.join(".claude/settings.local.json")),
        ),
        (
            Source::Project,
            Some(worktree.join(".claude/settings.json")),
        ),
        (
            Source::User,
            sources
                .user_dir
                .as_ref()
                .map(|dir| dir.join("settings.json")),
        ),
    ];
    let settings: Vec<(Source, Value)> = files
        .into_iter()
        .filter_map(|(source, path)| Some((source, read(&path?)?)))
        .collect();

    let flag = |source: Source, key: &str| {
        settings
            .iter()
            .find(|(from, _)| *from == source)
            .and_then(|(_, value)| value.get(key))
            .and_then(Value::as_bool)
    };
    if flag(Source::Managed, "disableAllHooks") == Some(true) {
        return Decision::Disabled("managed settings set disableAllHooks".into());
    }
    // Either of these leaves only a status line from managed settings.
    let managed_only = if flag(Source::Managed, "allowManagedHooksOnly") == Some(true) {
        Some("managed settings set allowManagedHooksOnly")
    } else if [Source::Local, Source::Project, Source::User]
        .into_iter()
        .find_map(|source| flag(source, "disableAllHooks"))
        == Some(true)
    {
        Some("settings set disableAllHooks")
    } else {
        None
    };

    let found = settings
        .iter()
        .filter(|(source, _)| managed_only.is_none() || *source == Source::Managed)
        .find_map(|(source, value)| Some((*source, value.get("statusLine")?)));
    match (found, managed_only) {
        (Some((source, status_line)), _) => match command(status_line) {
            Some(command) => Decision::Run(Configured {
                command,
                source,
                refresh_interval: status_line
                    .get("refreshInterval")
                    .and_then(Value::as_u64)
                    .filter(|seconds| *seconds >= 1),
            }),
            // A `statusLine` that is not a command hides the ones below it.
            None => Decision::NotConfigured,
        },
        (None, Some(why)) => Decision::Disabled(why.into()),
        (None, None) => Decision::NotConfigured,
    }
}

/// The command of a `statusLine` value: `{ "type": "command", "command": … }`.
fn command(status_line: &Value) -> Option<String> {
    if status_line.get("type").and_then(Value::as_str) != Some("command") {
        return None;
    }
    status_line
        .get("command")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|command| !command.is_empty())
        .map(str::to_string)
}

/// A settings file as JSON. A file that is missing, unreadable or not a JSON
/// object is treated as absent.
fn read(path: &Path) -> Option<Value> {
    let value: Value = serde_json::from_slice(&std::fs::read(path).ok()?).ok()?;
    value.is_object().then_some(value)
}

/// Whether the user accepted Claude Code's trust dialog for the repository
/// whose main checkout is `main`.
///
/// Claude Code keys trust on the main checkout's root (also for linked
/// worktrees) and records it in its state file as
/// `projects["<path>"].hasTrustDialogAccepted`. Trusting a folder above a
/// repository does not cover the repository, so only that one key is read.
pub(super) fn trusted(sources: &Sources, main: &Path) -> bool {
    let Some(state) = sources.state_file.as_deref().and_then(read) else {
        return false;
    };
    let Some(projects) = state.get("projects").and_then(Value::as_object) else {
        return false;
    };
    main.to_str()
        .and_then(|key| projects.get(key))
        .and_then(|project| project.get("hasTrustDialogAccepted"))
        .and_then(Value::as_bool)
        == Some(true)
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    struct Fixture {
        _tmp: tempfile::TempDir,
        sources: Sources,
        worktree: PathBuf,
        main: PathBuf,
    }

    impl Fixture {
        fn new() -> Self {
            let tmp = tempfile::tempdir().unwrap();
            let root = tmp.path().to_path_buf();
            Self {
                sources: Sources {
                    user_dir: Some(root.join("home/.claude")),
                    state_file: Some(root.join("home/.claude.json")),
                    managed_file: Some(root.join("managed/managed-settings.json")),
                },
                worktree: root.join("code/repo-feature"),
                main: root.join("code/repo"),
                _tmp: tmp,
            }
        }

        fn write(&self, path: PathBuf, value: Value) {
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(path, value.to_string()).unwrap();
        }

        fn user(&self, value: Value) {
            self.write(
                self.sources.user_dir.clone().unwrap().join("settings.json"),
                value,
            );
        }

        fn project(&self, value: Value) {
            self.write(self.worktree.join(".claude/settings.json"), value);
        }

        fn local(&self, value: Value) {
            self.write(self.main.join(".claude/settings.local.json"), value);
        }

        fn managed(&self, value: Value) {
            self.write(self.sources.managed_file.clone().unwrap(), value);
        }

        fn decide(&self) -> Decision {
            decide(&self.sources, &self.worktree, &self.main)
        }

        fn runs(&self) -> (String, Source) {
            match self.decide() {
                Decision::Run(configured) => (configured.command, configured.source),
                other => panic!("expected a command, got {other:?}"),
            }
        }
    }

    fn status_line(command: &str) -> Value {
        json!({ "statusLine": { "type": "command", "command": command } })
    }

    #[test]
    fn no_settings_means_not_configured() {
        let fixture = Fixture::new();
        assert_eq!(fixture.decide(), Decision::NotConfigured);
        fixture.user(json!({ "theme": "dark" }));
        assert_eq!(fixture.decide(), Decision::NotConfigured);
    }

    #[test]
    fn the_most_specific_settings_file_wins() {
        let fixture = Fixture::new();
        fixture.user(status_line("user"));
        assert_eq!(fixture.runs(), ("user".into(), Source::User));
        fixture.project(status_line("project"));
        assert_eq!(fixture.runs(), ("project".into(), Source::Project));
        fixture.local(status_line("local"));
        assert_eq!(fixture.runs(), ("local".into(), Source::Local));
        fixture.managed(status_line("managed"));
        assert_eq!(fixture.runs(), ("managed".into(), Source::Managed));
    }

    #[test]
    fn local_settings_are_read_from_the_main_checkout_not_the_worktree() {
        let fixture = Fixture::new();
        fixture.write(
            fixture.worktree.join(".claude/settings.local.json"),
            status_line("stray"),
        );
        assert_eq!(fixture.decide(), Decision::NotConfigured);
    }

    #[test]
    fn the_refresh_interval_is_passed_on_when_valid() {
        let fixture = Fixture::new();
        for (value, expected) in [(json!(15), Some(15)), (json!(0), None), (json!("x"), None)] {
            fixture.user(json!({ "statusLine": {
                "type": "command", "command": "c", "refreshInterval": value
            }}));
            match fixture.decide() {
                Decision::Run(configured) => assert_eq!(configured.refresh_interval, expected),
                other => panic!("{other:?}"),
            }
        }
    }

    #[test]
    fn a_status_line_that_is_not_a_command_is_not_run_and_hides_lower_ones() {
        let fixture = Fixture::new();
        fixture.user(status_line("user"));
        for value in [
            json!({ "statusLine": { "type": "other", "command": "x" } }),
            json!({ "statusLine": { "type": "command", "command": "  " } }),
            json!({ "statusLine": { "type": "command" } }),
            json!({ "statusLine": "echo hi" }),
        ] {
            fixture.project(value.clone());
            assert_eq!(fixture.decide(), Decision::NotConfigured, "{value}");
        }
    }

    #[test]
    fn broken_settings_files_are_skipped() {
        let fixture = Fixture::new();
        fixture.user(status_line("user"));
        let project = fixture.worktree.join(".claude/settings.json");
        std::fs::create_dir_all(project.parent().unwrap()).unwrap();
        std::fs::write(&project, "{ not json").unwrap();
        assert_eq!(fixture.runs().0, "user");
        std::fs::write(&project, "[1, 2]").unwrap();
        assert_eq!(fixture.runs().0, "user");
    }

    #[test]
    fn disable_all_hooks_leaves_only_a_managed_status_line() {
        let fixture = Fixture::new();
        fixture.user(json!({
            "disableAllHooks": true,
            "statusLine": { "type": "command", "command": "user" }
        }));
        assert!(matches!(fixture.decide(), Decision::Disabled(_)));

        fixture.managed(status_line("managed"));
        assert_eq!(fixture.runs(), ("managed".into(), Source::Managed));

        // A higher file can switch hooks back on.
        fixture.managed(json!({}));
        fixture.local(json!({ "disableAllHooks": false }));
        assert_eq!(fixture.runs().0, "user");
    }

    #[test]
    fn managed_settings_can_switch_everything_off() {
        let fixture = Fixture::new();
        fixture.user(status_line("user"));
        fixture.managed(json!({ "allowManagedHooksOnly": true }));
        assert!(matches!(fixture.decide(), Decision::Disabled(_)));

        fixture.managed(json!({
            "disableAllHooks": true,
            "statusLine": { "type": "command", "command": "managed" }
        }));
        assert!(matches!(fixture.decide(), Decision::Disabled(_)));
    }

    #[test]
    fn trust_is_read_from_claude_codes_state_for_the_main_checkout() {
        let fixture = Fixture::new();
        assert!(!trusted(&fixture.sources, &fixture.main), "no state file");

        let state = |projects: Value| {
            fixture.write(
                fixture.sources.state_file.clone().unwrap(),
                json!({ "projects": projects }),
            );
        };
        let main = fixture.main.to_str().unwrap();
        state(json!({ main: { "hasTrustDialogAccepted": true } }));
        assert!(trusted(&fixture.sources, &fixture.main));

        state(json!({ main: { "hasTrustDialogAccepted": false } }));
        assert!(!trusted(&fixture.sources, &fixture.main));

        state(json!({ fixture.worktree.to_str().unwrap(): { "hasTrustDialogAccepted": true } }));
        assert!(
            !trusted(&fixture.sources, &fixture.main),
            "trusting another folder does not count"
        );

        let parent = fixture.main.parent().unwrap().to_str().unwrap();
        state(json!({ parent: { "hasTrustDialogAccepted": true } }));
        assert!(
            !trusted(&fixture.sources, &fixture.main),
            "a trusted parent folder does not cover a repository inside it"
        );

        std::fs::write(fixture.sources.state_file.clone().unwrap(), "nope").unwrap();
        assert!(!trusted(&fixture.sources, &fixture.main));
    }

    #[test]
    fn unknown_locations_are_skipped_and_nothing_is_trusted() {
        let fixture = Fixture::new();
        fixture.project(status_line("project"));
        let nowhere = Sources::default();
        assert!(matches!(
            decide(&nowhere, &fixture.worktree, &fixture.main),
            Decision::Run(Configured {
                source: Source::Project,
                ..
            })
        ));
        assert!(!trusted(&nowhere, &fixture.main));
        // A state file from before any folder was opened.
        fixture.write(fixture.sources.state_file.clone().unwrap(), json!({}));
        assert!(!trusted(&fixture.sources, &fixture.main));
    }

    /// The only test here that touches this variable. It only builds paths:
    /// nothing at them is read.
    #[test]
    fn claude_config_dir_moves_the_settings_and_the_state_file() {
        let before = std::env::var_os("CLAUDE_CONFIG_DIR");
        std::env::set_var("CLAUDE_CONFIG_DIR", "/moved/claude");
        let moved = Sources::detect();
        // Set but empty is the same as not set.
        std::env::set_var("CLAUDE_CONFIG_DIR", "");
        let usual = Sources::detect();
        match before {
            Some(value) => std::env::set_var("CLAUDE_CONFIG_DIR", value),
            None => std::env::remove_var("CLAUDE_CONFIG_DIR"),
        }
        assert_eq!(moved.user_dir, Some("/moved/claude".into()));
        assert_eq!(moved.state_file, Some("/moved/claude/.claude.json".into()));
        let home = dirs::home_dir().unwrap();
        assert_eq!(usual.user_dir, Some(home.join(".claude")));
        assert_eq!(usual.state_file, Some(home.join(".claude.json")));
        assert_eq!(moved.managed_file, usual.managed_file);
    }
}
