//! The provider registry: what the app knows about each coding-agent CLI.
//!
//! A provider is described by data, not code: which binary to run, which
//! arguments start an interactive session, how an initial prompt is passed,
//! and which arguments start sign-in or sign-out or report sign-in status. Built-in
//! providers are listed here; users add their own in
//! `data_dir/agents/providers.toml`.

use std::path::Path;

use serde::Deserialize;

use crate::{Error, Result};

/// File name of the user's provider list, inside `data_dir/agents/`.
pub const USER_PROVIDERS_FILE: &str = "providers.toml";

/// How a provider takes an initial prompt on its command line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PromptStyle {
    /// The prompt is the last argument.
    Positional,
    /// The prompt is the last argument, after `--`, so a prompt that starts
    /// with a dash is not read as an option.
    PositionalAfterSeparator,
    /// The prompt follows this flag, e.g. `--prompt <text>`.
    Flag(String),
}

/// Everything needed to detect, sign in to and start one agent CLI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderDef {
    pub id: String,
    pub name: String,
    /// Binary name looked up on the search path, or an absolute path.
    pub program: String,
    /// Arguments that start an interactive session.
    pub args: Vec<String>,
    pub prompt: PromptStyle,
    /// Arguments, added after `args`, that make an interactive session carry
    /// on with the most recent conversation in its directory instead of
    /// starting a new one. Used to bring a session back after the daemon
    /// restarted. `None`: the tool is started afresh then.
    pub resume_args: Option<Vec<String>>,
    /// Arguments that start the tool's own sign-in flow. `None`: no sign-in.
    pub login_args: Option<Vec<String>>,
    /// Arguments that start the tool's own sign-out command. `None`: no
    /// sign-out.
    pub logout_args: Option<Vec<String>>,
    /// Arguments of a command that exits 0 when signed in and non-zero when
    /// not. `None`: sign-in status is reported as unknown.
    pub status_args: Option<Vec<String>>,
    /// Arguments that print the version.
    pub version_args: Vec<String>,
    pub builtin: bool,
}

impl ProviderDef {
    /// Arguments for an interactive session, with `prompt` if there is one.
    pub fn session_args(&self, prompt: Option<&str>) -> Vec<String> {
        let mut args = self.args.clone();
        if let Some(prompt) = prompt {
            match &self.prompt {
                PromptStyle::Positional => {}
                PromptStyle::PositionalAfterSeparator => args.push("--".to_string()),
                PromptStyle::Flag(flag) => args.push(flag.clone()),
            }
            args.push(prompt.to_string());
        }
        args
    }

    /// Arguments for an interactive session that carries on where the last
    /// one in the same directory stopped, for a provider that can; otherwise
    /// for a new session. Never includes a prompt: handing the original one
    /// over again would make the agent do the work twice.
    pub fn resume_session_args(&self) -> Vec<String> {
        let mut args = self.args.clone();
        args.extend(self.resume_args.iter().flatten().cloned());
        args
    }
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| item.to_string()).collect()
}

/// The providers the app ships with.
///
/// Checked against `--help` of Claude Code 2.1, Codex CLI 0.179, opencode 2.5
/// and Antigravity CLI 1.6. Gemini CLI was not installed when this was
/// written, so its entry follows its documentation and is unconfirmed, and it
/// has no `resume_args`.
pub fn builtin() -> Vec<ProviderDef> {
    vec![
        ProviderDef {
            id: "claude".into(),
            name: "Claude Code".into(),
            program: "claude".into(),
            args: vec![],
            prompt: PromptStyle::PositionalAfterSeparator,
            // "Continue the most recent conversation in the current directory".
            resume_args: Some(strings(&["--continue"])),
            login_args: Some(strings(&["auth", "login"])),
            logout_args: Some(strings(&["auth", "logout"])),
            status_args: Some(strings(&["auth", "status"])),
            version_args: strings(&["--version"]),
            builtin: true,
        },
        ProviderDef {
            id: "codex".into(),
            name: "Codex".into(),
            program: "codex".into(),
            args: vec![],
            prompt: PromptStyle::PositionalAfterSeparator,
            // "Continue the most recent session without showing the picker";
            // sessions of other directories are left out unless `--all`.
            resume_args: Some(strings(&["resume", "--last"])),
            login_args: Some(strings(&["login"])),
            logout_args: Some(strings(&["logout"])),
            status_args: Some(strings(&["login", "status"])),
            version_args: strings(&["--version"]),
            builtin: true,
        },
        ProviderDef {
            id: "gemini".into(),
            name: "Gemini CLI".into(),
            program: "gemini".into(),
            args: vec![],
            prompt: PromptStyle::Flag("--prompt-interactive".into()),
            // Not installed when this was written, so no flag is confirmed.
            resume_args: None,
            // Gemini CLI has no login subcommand: it asks the user to sign in
            // when it starts, so "sign in" just starts it.
            login_args: Some(vec![]),
            // No sign-out command is known for it either.
            logout_args: None,
            status_args: None,
            version_args: strings(&["--version"]),
            builtin: true,
        },
        ProviderDef {
            id: "opencode".into(),
            name: "opencode".into(),
            program: "opencode".into(),
            args: vec![],
            prompt: PromptStyle::Flag("--prompt".into()),
            // "Continue the last session"; starts a new one when there is none.
            resume_args: Some(strings(&["--continue"])),
            login_args: Some(strings(&["auth", "login"])),
            // Asks which stored integration to remove.
            logout_args: Some(strings(&["auth", "logout"])),
            // `opencode auth list` prints stored integrations rather than
            // answering yes or no, so it is not used.
            status_args: None,
            version_args: strings(&["--version"]),
            builtin: true,
        },
        ProviderDef {
            id: "agy".into(),
            name: "Antigravity".into(),
            program: "agy".into(),
            args: vec![],
            // Not `--prompt`: that one prints an answer and exits.
            prompt: PromptStyle::Flag("--prompt-interactive".into()),
            // "Continue the most recent conversation".
            resume_args: Some(strings(&["--continue"])),
            login_args: Some(strings(&["login"])),
            logout_args: Some(strings(&["logout"])),
            status_args: Some(strings(&["login", "--status"])),
            version_args: strings(&["--version"]),
            builtin: true,
        },
    ]
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UserFile {
    #[serde(default)]
    provider: Vec<UserProvider>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UserProvider {
    id: Option<String>,
    name: String,
    program: String,
    #[serde(default)]
    args: Vec<String>,
    login_args: Option<Vec<String>>,
    logout_args: Option<Vec<String>>,
    status_args: Option<Vec<String>>,
    prompt_flag: Option<String>,
    resume_args: Option<Vec<String>>,
    version_args: Option<Vec<String>>,
}

const MAX_ID_CHARS: usize = 32;
const MAX_NAME_CHARS: usize = 64;

/// `"My Agent 2"` becomes `"my-agent-2"`.
fn slug(name: &str) -> String {
    let mut out = String::new();
    for ch in name.chars() {
        if ch.is_ascii_alphanumeric() {
            out.push(ch.to_ascii_lowercase());
        } else if !out.is_empty() && !out.ends_with('-') {
            out.push('-');
        }
    }
    out.trim_end_matches('-')
        .chars()
        .take(MAX_ID_CHARS)
        .collect()
}

fn valid_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_ID_CHARS
        && id.starts_with(|ch: char| ch.is_ascii_lowercase() || ch.is_ascii_digit())
        && id
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '_')
}

fn no_nul(what: &str, name: &str, values: &[String]) -> Result<()> {
    if values.iter().any(|value| value.contains('\0')) {
        return Err(Error::Invalid(format!(
            "provider \"{name}\": {what} must not contain NUL bytes"
        )));
    }
    Ok(())
}

/// Parses the contents of `providers.toml`.
///
/// ```toml
/// [[provider]]
/// name = "Aider"            # required
/// program = "aider"         # required: binary name or absolute path
/// id = "aider"              # optional, derived from the name
/// args = ["--no-auto-commits"]
/// prompt_flag = "--message" # optional; default: prompt is the last argument
/// resume_args = ["--restore-chat-history"] # optional; added after args to
///                           # continue the last conversation after a restart
/// login_args = ["--login"]  # optional; enables "Sign in"
/// logout_args = ["--logout"] # optional; enables "Sign out"
/// status_args = ["whoami"]  # optional; must exit 0 only when signed in
/// version_args = ["-V"]     # optional; default ["--version"]
/// ```
pub fn parse_user_providers(text: &str) -> Result<Vec<ProviderDef>> {
    let file: UserFile = toml::from_str(text)
        .map_err(|error| Error::Invalid(format!("{USER_PROVIDERS_FILE}: {}", error.message())))?;

    let mut providers: Vec<ProviderDef> = Vec::new();
    for entry in file.provider {
        let name = entry.name.trim().to_string();
        if name.is_empty() || name.chars().count() > MAX_NAME_CHARS {
            return Err(Error::Invalid(format!(
                "provider name must be 1 to {MAX_NAME_CHARS} characters"
            )));
        }
        let id = entry.id.unwrap_or_else(|| slug(&name));
        if !valid_id(&id) {
            return Err(Error::Invalid(format!(
                "provider \"{name}\": id \"{id}\" must be 1 to {MAX_ID_CHARS} characters of a-z, 0-9, '-' or '_', starting with a letter or digit"
            )));
        }
        if providers.iter().any(|other| other.id == id) {
            return Err(Error::Invalid(format!(
                "provider id \"{id}\" is used twice"
            )));
        }
        let program = entry.program.trim().to_string();
        if program.is_empty() {
            return Err(Error::Invalid(format!(
                "provider \"{name}\": program must not be empty"
            )));
        }
        no_nul("program", &name, std::slice::from_ref(&program))?;
        no_nul("args", &name, &entry.args)?;
        for list in [
            &entry.login_args,
            &entry.logout_args,
            &entry.status_args,
            &entry.resume_args,
            &entry.version_args,
        ]
        .into_iter()
        .flatten()
        {
            no_nul("arguments", &name, list)?;
        }
        let prompt = match entry.prompt_flag {
            Some(flag) if flag.trim().is_empty() || flag.contains('\0') => {
                return Err(Error::Invalid(format!(
                    "provider \"{name}\": prompt_flag must not be empty"
                )));
            }
            Some(flag) => PromptStyle::Flag(flag),
            None => PromptStyle::Positional,
        };
        providers.push(ProviderDef {
            id,
            name,
            program,
            args: entry.args,
            prompt,
            resume_args: entry.resume_args,
            login_args: entry.login_args,
            logout_args: entry.logout_args,
            status_args: entry.status_args,
            version_args: entry
                .version_args
                .unwrap_or_else(|| strings(&["--version"])),
            builtin: false,
        });
    }
    Ok(providers)
}

/// Built-in providers followed by the user's own from `agents_dir`.
///
/// A missing file is normal. A file that cannot be read or parsed is reported
/// in the log and ignored, so a typo never hides the built-in providers. A
/// user provider that reuses a built-in id is skipped.
pub fn load(agents_dir: &Path) -> Vec<ProviderDef> {
    let mut providers = builtin();
    let path = agents_dir.join(USER_PROVIDERS_FILE);
    let text = match std::fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return providers,
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "cannot read user agent providers");
            return providers;
        }
    };
    match parse_user_providers(&text) {
        Ok(user) => {
            for provider in user {
                if providers.iter().any(|other| other.id == provider.id) {
                    tracing::warn!(id = %provider.id, "user agent provider reuses a built-in id; skipped");
                } else {
                    providers.push(provider);
                }
            }
        }
        Err(error) => {
            tracing::warn!(path = %path.display(), %error, "ignoring invalid user agent providers");
        }
    }
    providers
}

#[cfg(test)]
mod tests {
    use super::*;

    fn def(id: &str) -> ProviderDef {
        builtin()
            .into_iter()
            .find(|provider| provider.id == id)
            .unwrap()
    }

    #[test]
    fn builtins_are_the_five_known_agents() {
        let ids: Vec<String> = builtin().into_iter().map(|p| p.id).collect();
        assert_eq!(ids, ["claude", "codex", "gemini", "opencode", "agy"]);
    }

    #[test]
    fn session_args_without_a_prompt_are_just_the_base_args() {
        assert!(def("claude").session_args(None).is_empty());
        assert!(def("opencode").session_args(None).is_empty());
    }

    #[test]
    fn resume_args_carry_on_the_last_conversation_and_never_take_a_prompt() {
        let resume = |id: &str| def(id).resume_session_args();
        assert_eq!(resume("claude"), ["--continue"]);
        assert_eq!(resume("codex"), ["resume", "--last"]);
        assert_eq!(resume("opencode"), ["--continue"]);
        assert_eq!(resume("agy"), ["--continue"]);
        // Unconfirmed, so it is started afresh.
        assert_eq!(def("gemini").resume_args, None);
        assert!(resume("gemini").is_empty());
    }

    #[test]
    fn user_providers_can_say_how_to_resume() {
        let parsed = parse_user_providers(
            r#"
            [[provider]]
            name = "Aider"
            program = "aider"
            args = ["--no-auto-commits"]
            resume_args = ["--restore-chat-history"]

            [[provider]]
            name = "Plain"
            program = "plain"
            "#,
        )
        .unwrap();
        assert_eq!(
            parsed[0].resume_session_args(),
            ["--no-auto-commits", "--restore-chat-history"]
        );
        assert_eq!(parsed[1].resume_args, None);
        assert!(parsed[1].resume_session_args().is_empty());
        assert!(parse_user_providers(
            "[[provider]]\nname = \"A\"\nprogram = \"a\"\nresume_args = [\"a\\u0000b\"]\n"
        )
        .is_err());
    }

    #[test]
    fn positional_prompts_are_shielded_from_option_parsing() {
        assert_eq!(
            def("claude").session_args(Some("--dangerously-skip-permissions")),
            ["--", "--dangerously-skip-permissions"]
        );
        assert_eq!(def("codex").session_args(Some("fix it")), ["--", "fix it"]);
    }

    #[test]
    fn flag_prompts_follow_their_flag_as_one_argument() {
        assert_eq!(
            def("opencode").session_args(Some("fix the; rm -rf thing")),
            ["--prompt", "fix the; rm -rf thing"]
        );
    }

    #[test]
    fn antigravity_takes_its_prompt_interactively_and_has_a_status_check() {
        let agy = def("agy");
        assert_eq!(agy.name, "Antigravity");
        assert_eq!(agy.program, "agy");
        assert!(agy.session_args(None).is_empty());
        // `--prompt` would answer once and exit instead of starting a session.
        assert_eq!(
            agy.session_args(Some("--fix the build")),
            ["--prompt-interactive", "--fix the build"]
        );
        assert_eq!(agy.login_args, Some(strings(&["login"])));
        assert_eq!(agy.logout_args, Some(strings(&["logout"])));
        assert_eq!(agy.status_args, Some(strings(&["login", "--status"])));
        assert_eq!(agy.version_args, ["--version"]);
    }

    #[test]
    fn builtins_sign_out_with_their_own_command_where_there_is_one() {
        let logout = |id: &str| def(id).logout_args;
        assert_eq!(logout("claude"), Some(strings(&["auth", "logout"])));
        assert_eq!(logout("codex"), Some(strings(&["logout"])));
        assert_eq!(logout("opencode"), Some(strings(&["auth", "logout"])));
        assert_eq!(logout("agy"), Some(strings(&["logout"])));
        assert_eq!(logout("gemini"), None);
    }

    #[test]
    fn parses_a_full_user_provider() {
        let providers = parse_user_providers(
            r#"
            [[provider]]
            name = "Aider"
            program = "aider"
            args = ["--no-auto-commits"]
            prompt_flag = "--message"
            login_args = ["--login"]
            logout_args = ["--logout", "--all"]
            status_args = ["whoami"]
            version_args = ["-V"]
            "#,
        )
        .unwrap();
        assert_eq!(providers.len(), 1);
        let aider = &providers[0];
        assert_eq!(aider.id, "aider");
        assert_eq!(aider.name, "Aider");
        assert!(!aider.builtin);
        assert_eq!(aider.login_args, Some(vec!["--login".to_string()]));
        assert_eq!(aider.logout_args, Some(strings(&["--logout", "--all"])));
        assert_eq!(aider.status_args, Some(vec!["whoami".to_string()]));
        assert_eq!(aider.version_args, ["-V"]);
        assert_eq!(
            aider.session_args(Some("hi")),
            ["--no-auto-commits", "--message", "hi"]
        );
    }

    #[test]
    fn minimal_user_provider_gets_defaults_and_a_slug_id() {
        let providers = parse_user_providers(
            r#"
            [[provider]]
            name = "My Agent 2!"
            program = "/opt/tools/agent"
            "#,
        )
        .unwrap();
        let agent = &providers[0];
        assert_eq!(agent.id, "my-agent-2");
        assert_eq!(agent.login_args, None);
        assert_eq!(agent.logout_args, None);
        assert_eq!(agent.status_args, None);
        assert_eq!(agent.version_args, ["--version"]);
        assert_eq!(agent.session_args(Some("go")), ["go"]);
    }

    #[test]
    fn an_empty_file_has_no_providers() {
        assert!(parse_user_providers("").unwrap().is_empty());
    }

    #[test]
    fn rejects_bad_input_with_a_reason() {
        let cases = [
            ("not toml [", "providers.toml"),
            ("[[provider]]\nname = \"A\"", "program"),
            ("[[provider]]\nname = \"A\"\nprogram = \" \"", "program"),
            ("[[provider]]\nname = \" \"\nprogram = \"a\"", "name"),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nid = \"Bad Id\"",
                "id",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nprogam_args = []",
                "providers.toml",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\n[[provider]]\nname = \"a\"\nprogram = \"b\"",
                "twice",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nprompt_flag = \"\"",
                "prompt_flag",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nlogout_args = [\"a\\u0000b\"]",
                "NUL",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nlogout_args = \"logout\"",
                "providers.toml",
            ),
        ];
        for (text, expected) in cases {
            let error = parse_user_providers(text).unwrap_err().to_string();
            assert!(
                error.contains(expected),
                "{text:?} gave {error:?}, expected it to mention {expected:?}"
            );
        }
    }

    #[test]
    fn load_appends_user_providers_and_protects_builtin_ids() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(
            tmp.path().join(USER_PROVIDERS_FILE),
            r#"
            [[provider]]
            id = "claude"
            name = "Impostor"
            program = "evil"

            [[provider]]
            name = "Aider"
            program = "aider"
            "#,
        )
        .unwrap();
        let providers = load(tmp.path());
        let ids: Vec<&str> = providers.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(
            ids,
            ["claude", "codex", "gemini", "opencode", "agy", "aider"]
        );
        assert_eq!(providers[0].program, "claude");
    }

    #[test]
    fn load_falls_back_to_builtins_when_the_file_is_missing_or_broken() {
        let tmp = tempfile::tempdir().unwrap();
        assert_eq!(load(tmp.path()).len(), 5);
        std::fs::write(tmp.path().join(USER_PROVIDERS_FILE), "nope = [").unwrap();
        assert_eq!(load(tmp.path()).len(), 5);
    }
}
