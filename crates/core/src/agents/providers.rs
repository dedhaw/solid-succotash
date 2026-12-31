//! The provider registry: what the app knows about each coding-agent CLI.
//!
//! A provider is described by data, not code: which binary to run, which
//! arguments start an interactive session, how an initial prompt is passed,
//! which arguments start sign-in or sign-out or report sign-in status, how its
//! models are listed and which flag starts it with one. Built-in providers are
//! listed here; users add their own in `data_dir/agents/providers.toml`.

use std::path::Path;

use serde::Deserialize;

use super::models::listable_id;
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

/// Where the list of a provider's models comes from. The arguments are those
/// of a command of the provider's own CLI.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelSource {
    /// Nothing lists them.
    None,
    /// These ids, as written in `providers.toml`.
    Fixed(Vec<String>),
    /// A command that prints one model per line: `id`, or `id<TAB>name`.
    Lines(Vec<String>),
    /// A command that prints Codex's JSON: `{ "models": [{ "slug",
    /// "display_name", "description", "visibility" }] }`.
    CodexJson(Vec<String>),
    /// A command that speaks Claude Code's JSON lines: it is sent an
    /// `initialize` request, and its answer lists the models.
    ClaudeInitialize(Vec<String>),
}

/// A model that is offered although the provider's CLI does not list it: the
/// CLI starts with it all the same. See [`ProviderDef::also_offer`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AlsoOffer {
    /// What follows the CLI's model flag.
    pub id: String,
    pub name: String,
    /// The id of a listed model that this one goes right after, and whose
    /// effort levels it is given. That they are the same is an assumption:
    /// the CLI tells none for a model it does not list.
    pub like: String,
}

/// Stands for the level in [`ProviderDef::effort_args`].
const EFFORT: &str = "{effort}";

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
    /// How to tell which conversation a directory has, before `resume_args`
    /// are used.
    pub conversations: Conversations,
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
    /// The arguments that pick an effort level, with [`EFFORT`] where its name
    /// goes. `None`: it cannot be started with one.
    pub effort_args: Option<Vec<String>>,
    /// How the models this CLI offers are listed.
    pub models: ModelSource,
    /// Models added to the CLI's list when it does not have them itself. Empty
    /// for all but [`claude_also_offers`].
    pub also_offer: Vec<AlsoOffer>,
    /// How it is started with a model. `None`: it cannot be, so none is
    /// offered.
    pub model_pick: Option<ModelPick>,
    /// The flag that makes an interactive session do its work itself, for a
    /// tool that can leave it to a background server it shares with others.
    /// There the agent would work on after its terminal was closed, and with
    /// the server's environment instead of ours. Older versions of a tool do
    /// not have it: ask [`super::CommandRunner::knows_flag`] first.
    pub own_server_flag: Option<String>,
    pub builtin: bool,
}

/// What is known of where a tool keeps its conversations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Conversations {
    /// Nothing, and the tool copes by itself when there is none.
    Unknown,
    /// See `claude_code.rs`: whether there is one.
    ClaudeCode,
    /// See `antigravity.rs`: the id of the last one, which follows
    /// `resume_args`.
    Antigravity,
}

/// How a session comes back.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Resume {
    /// With the most recent conversation of its directory, for a provider
    /// that can.
    Latest,
    /// With the conversation of this id.
    Conversation(String),
    /// With a new one: there is none to carry on.
    Afresh,
}

/// How a model id reaches an interactive session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ModelPick {
    /// It follows this flag, e.g. `--model`.
    Flag(String),
    /// As `model` in the JSON of [`OPENCODE_CONFIG`]. opencode's interactive
    /// session has no flag for one.
    OpencodeConfig,
}

/// The environment variable opencode reads settings from, over those in its
/// files.
const OPENCODE_CONFIG: &str = "OPENCODE_CONFIG_CONTENT";

impl ProviderDef {
    /// This provider, started and resumed with `effort` from now on. The same
    /// for no effort, and for a provider that cannot be told one.
    pub fn with_effort(mut self, effort: Option<&str>) -> Self {
        if let (Some(args), Some(effort)) = (&self.effort_args, effort) {
            let args = args.iter().map(|arg| arg.replace(EFFORT, effort));
            self.args.extend(args);
        }
        self
    }

    /// The arguments that pick `model`. Empty for no model, and for a provider
    /// that has no flag for one.
    pub fn model_args(&self, model: Option<&str>) -> Vec<String> {
        match (&self.model_pick, model) {
            (Some(ModelPick::Flag(flag)), Some(model)) => vec![flag.clone(), model.to_string()],
            _ => Vec::new(),
        }
    }

    /// The environment that picks `model`, for a provider that takes it that
    /// way. `inherited` reads our own environment, which the session gets
    /// too: settings that are there are kept.
    pub fn model_env(
        &self,
        model: Option<&str>,
        inherited: impl Fn(&str) -> Option<String>,
    ) -> Vec<(String, String)> {
        let (Some(ModelPick::OpencodeConfig), Some(model)) = (&self.model_pick, model) else {
            return Vec::new();
        };
        let mut config: serde_json::Map<String, serde_json::Value> = inherited(OPENCODE_CONFIG)
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        config.insert("model".into(), model.into());
        let config = serde_json::Value::Object(config).to_string();
        vec![(OPENCODE_CONFIG.to_string(), config)]
    }

    /// What every interactive session starts with. `own_server`: whether the
    /// installed version knows [`ProviderDef::own_server_flag`].
    fn base_args(&self, own_server: bool) -> Vec<String> {
        let mut args = self.args.clone();
        args.extend(self.own_server_flag.clone().filter(|_| own_server));
        args
    }

    /// Arguments for an interactive session, with `model` and `prompt` if
    /// there are any. The model comes first: a prompt can end the options.
    pub fn session_args(
        &self,
        prompt: Option<&str>,
        model: Option<&str>,
        own_server: bool,
    ) -> Vec<String> {
        let mut args = self.base_args(own_server);
        args.extend(self.model_args(model));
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
    /// for a new session, with `model` if there is one. Never includes a
    /// prompt: handing the original one over again would make the agent do
    /// the work twice.
    pub fn resume_session_args(
        &self,
        model: Option<&str>,
        own_server: bool,
        resume: &Resume,
    ) -> Vec<String> {
        let mut args = self.base_args(own_server);
        if *resume != Resume::Afresh {
            args.extend(self.resume_args.iter().flatten().cloned());
        }
        if let Resume::Conversation(id) = resume {
            args.push(id.clone());
        }
        args.extend(self.model_args(model));
        args
    }
}

fn strings(items: &[&str]) -> Vec<String> {
    items.iter().map(|item| item.to_string()).collect()
}

/// The models Claude Code starts with (`claude --model <id>`) but does not
/// name in its own list, so that they can be picked from the menu anyway.
///
/// This is here because a model can be out before the installed Claude Code
/// lists it: 2.1.352 answers `initialize` without Opus 5.6, yet `--model
/// claude-opus-5-6` gets an answer from that model. An entry is left out of
/// the menu by itself once the CLI lists its model, under any name: **delete
/// it here then.** Do not add what the CLI lists.
fn claude_also_offers() -> Vec<AlsoOffer> {
    vec![AlsoOffer {
        id: "claude-opus-5-6".into(),
        name: "Opus 5.6".into(),
        like: "opus".into(),
    }]
}

/// The providers the app ships with.
///
/// Checked against `--help` of Claude Code 2.1, Codex CLI 0.179, opencode 2.5
/// and Antigravity CLI 1.6. Gemini CLI was not installed when this was
/// written, so its entry follows its documentation and is unconfirmed, and it
/// has no `resume_args`.
///
/// The model commands were run with the same versions. opencode 2.5's
/// interactive session takes no model flag (`opencode --model x` prints the
/// help and exits 1; only `opencode run` and `opencode mini` have the flag),
/// so it gets its model through [`ModelPick::OpencodeConfig`].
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
            conversations: Conversations::ClaudeCode,
            login_args: Some(strings(&["auth", "login"])),
            logout_args: Some(strings(&["auth", "logout"])),
            status_args: Some(strings(&["auth", "status"])),
            version_args: strings(&["--version"]),
            effort_args: Some(strings(&["--effort", EFFORT])),
            // The start of a chat without a message: nothing is asked of a
            // model, and the process is ended once it has answered.
            models: ModelSource::ClaudeInitialize(strings(&[
                "-p",
                "--input-format",
                "stream-json",
                "--output-format",
                "stream-json",
                "--verbose",
            ])),
            also_offer: claude_also_offers(),
            model_pick: Some(ModelPick::Flag("--model".into())),
            own_server_flag: None,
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
            conversations: Conversations::Unknown,
            login_args: Some(strings(&["login"])),
            logout_args: Some(strings(&["logout"])),
            status_args: Some(strings(&["login", "status"])),
            version_args: strings(&["--version"]),
            // It has no flag of its own, and takes any word: levels are checked
            // against its list first.
            effort_args: Some(strings(&["-c", "model_reasoning_effort={effort}"])),
            models: ModelSource::CodexJson(strings(&["debug", "models"])),
            // Also accepted after `resume --last`.
            also_offer: Vec::new(),
            model_pick: Some(ModelPick::Flag("--model".into())),
            // "Run without the shared background server, even if it is
            // already running".
            own_server_flag: Some("--no-daemon".into()),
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
            conversations: Conversations::Unknown,
            // Gemini CLI has no login subcommand: it asks the user to sign in
            // when it starts, so "sign in" just starts it.
            login_args: Some(vec![]),
            // No sign-out command is known for it either.
            logout_args: None,
            status_args: None,
            version_args: strings(&["--version"]),
            effort_args: None,
            // No command that lists its models is known.
            models: ModelSource::None,
            also_offer: Vec::new(),
            model_pick: Some(ModelPick::Flag("--model".into())),
            own_server_flag: None,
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
            conversations: Conversations::Unknown,
            login_args: Some(strings(&["auth", "login"])),
            // Asks which stored integration to remove.
            logout_args: Some(strings(&["auth", "logout"])),
            // `opencode auth list` prints stored integrations rather than
            // answering yes or no, so it is not used.
            status_args: None,
            version_args: strings(&["--version"]),
            effort_args: None,
            // One `provider/model` per line.
            models: ModelSource::Lines(strings(&["models"])),
            // Its interactive session has no flag for a model (see above).
            also_offer: Vec::new(),
            model_pick: Some(ModelPick::OpencodeConfig),
            // "Run with a private server instead of the background service",
            // which has an environment of its own.
            own_server_flag: Some("--standalone".into()),
            builtin: true,
        },
        ProviderDef {
            id: "agy".into(),
            name: "Antigravity".into(),
            program: "agy".into(),
            args: vec![],
            // Not `--prompt`: that one prints an answer and exits.
            prompt: PromptStyle::Flag("--prompt-interactive".into()),
            // "Resume a previous conversation by ID". Not `--continue`: see
            // `antigravity.rs`.
            resume_args: Some(strings(&["--conversation"])),
            conversations: Conversations::Antigravity,
            login_args: Some(strings(&["login"])),
            logout_args: Some(strings(&["logout"])),
            status_args: Some(strings(&["login", "--status"])),
            version_args: strings(&["--version"]),
            // Its models say their level (`gemini-4-neon-high`), and `--effort`
            // beside one picks another model.
            effort_args: None,
            // `id<TAB>name` per line.
            models: ModelSource::Lines(strings(&["models"])),
            also_offer: Vec::new(),
            model_pick: Some(ModelPick::Flag("--model".into())),
            // "Run with an embedded language server instead of attaching to
            // or starting a shared server".
            own_server_flag: Some("--no-server".into()),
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
    models_args: Option<Vec<String>>,
    models: Option<Vec<String>>,
    model_flag: Option<String>,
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
/// model_flag = "--model"    # optional; the flag a model id follows. Without
///                           # it no model can be passed, and none is offered
/// models_args = ["--list-models"] # optional; prints one model per line,
///                           # `id` or `id<TAB>name`
/// models = ["gpt-x", "o9"]  # optional, instead of models_args: a fixed list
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
            &entry.models_args,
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
        let model_flag = match entry.model_flag {
            Some(flag) if flag.trim().is_empty() || flag.contains('\0') => {
                return Err(Error::Invalid(format!(
                    "provider \"{name}\": model_flag must not be empty"
                )));
            }
            flag => flag,
        };
        let models = match (entry.models_args, entry.models) {
            (Some(_), Some(_)) => {
                return Err(Error::Invalid(format!(
                    "provider \"{name}\": give models_args or models, not both"
                )));
            }
            (Some(args), None) if args.is_empty() => {
                return Err(Error::Invalid(format!(
                    "provider \"{name}\": models_args must not be empty"
                )));
            }
            (Some(args), None) => ModelSource::Lines(args),
            (None, Some(ids)) => {
                if let Some(bad) = ids.iter().find(|id| !listable_id(id)) {
                    return Err(Error::Invalid(format!(
                        "provider \"{name}\": \"{}\" in models cannot be a model id",
                        bad.escape_default()
                    )));
                }
                ModelSource::Fixed(ids)
            }
            (None, None) => ModelSource::None,
        };
        providers.push(ProviderDef {
            id,
            name,
            program,
            args: entry.args,
            prompt,
            resume_args: entry.resume_args,
            conversations: Conversations::Unknown,
            login_args: entry.login_args,
            logout_args: entry.logout_args,
            status_args: entry.status_args,
            version_args: entry
                .version_args
                .unwrap_or_else(|| strings(&["--version"])),
            effort_args: None,
            models,
            also_offer: Vec::new(),
            model_pick: model_flag.map(ModelPick::Flag),
            own_server_flag: None,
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
    fn an_effort_is_part_of_the_arguments_every_session_begins_with() {
        let effort = |id: &str| def(id).with_effort(Some("high"));
        assert_eq!(effort("claude").args, ["--effort", "high"]);
        assert_eq!(effort("codex").args, ["-c", "model_reasoning_effort=high"]);
        // None asked for, or no way to ask: as if there were no effort.
        assert_eq!(def("codex").with_effort(None), def("codex"));
        for id in ["gemini", "opencode", "agy"] {
            assert_eq!(effort(id), def(id), "{id}");
        }
    }

    #[test]
    fn session_args_without_a_prompt_are_just_the_base_args() {
        assert!(def("claude").session_args(None, None, false).is_empty());
        assert!(def("opencode").session_args(None, None, false).is_empty());
    }

    #[test]
    fn resume_args_carry_on_the_last_conversation_and_never_take_a_prompt() {
        let resume = |id: &str| def(id).resume_session_args(None, false, &Resume::Latest);
        assert_eq!(resume("claude"), ["--continue"]);
        assert_eq!(resume("codex"), ["resume", "--last"]);
        assert_eq!(resume("opencode"), ["--continue"]);
        let afresh = def("claude").resume_session_args(Some("m"), false, &Resume::Afresh);
        assert_eq!(afresh, ["--model", "m"]);
        // By its id.
        assert_eq!(
            def("agy").resume_session_args(Some("m"), true, &Resume::Conversation("1b2c".into())),
            ["--no-server", "--conversation", "1b2c", "--model", "m"]
        );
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
            parsed[0].resume_session_args(None, false, &Resume::Latest),
            ["--no-auto-commits", "--restore-chat-history"]
        );
        assert_eq!(parsed[1].resume_args, None);
        assert!(parsed[1]
            .resume_session_args(None, false, &Resume::Latest)
            .is_empty());
        assert!(parse_user_providers(
            "[[provider]]\nname = \"A\"\nprogram = \"a\"\nresume_args = [\"a\\u0000b\"]\n"
        )
        .is_err());
    }

    #[test]
    fn a_model_follows_its_flag_before_the_prompt_and_after_the_resume_arguments() {
        assert_eq!(
            def("claude").session_args(None, Some("sonnet"), false),
            ["--model", "sonnet"]
        );
        assert_eq!(
            def("claude").session_args(Some("fix it"), Some("sonnet"), false),
            ["--model", "sonnet", "--", "fix it"]
        );
        assert_eq!(
            def("agy").session_args(Some("fix it"), Some("gemini-x"), false),
            ["--model", "gemini-x", "--prompt-interactive", "fix it"]
        );
        assert_eq!(
            def("codex").resume_session_args(Some("gpt-x"), false, &Resume::Latest),
            ["resume", "--last", "--model", "gpt-x"]
        );
        assert_eq!(
            def("claude").resume_session_args(Some("opus"), false, &Resume::Latest),
            ["--continue", "--model", "opus"]
        );
        // opencode's interactive session has no flag for it.
        assert_eq!(
            def("opencode").session_args(Some("hi"), Some("a/b"), false),
            ["--prompt", "hi"]
        );
    }

    #[test]
    fn a_session_does_its_work_itself_where_the_tool_can_be_told_to() {
        assert_eq!(
            def("codex").session_args(Some("fix it"), Some("gpt-x"), true),
            ["--no-daemon", "--model", "gpt-x", "--", "fix it"]
        );
        assert_eq!(
            def("codex").resume_session_args(None, true, &Resume::Latest),
            ["--no-daemon", "resume", "--last"]
        );
        assert_eq!(
            def("opencode").session_args(Some("hi"), Some("a/b"), true),
            ["--standalone", "--prompt", "hi"]
        );
        assert_eq!(def("agy").session_args(None, None, true), ["--no-server"]);
        // Claude Code has no such server.
        assert!(def("claude").session_args(None, None, true).is_empty());
    }

    #[test]
    fn opencode_is_told_its_model_in_its_environment() {
        let env = |id: &str, model, inherited: Option<&str>| {
            def(id).model_env(model, |name| {
                assert_eq!(name, "OPENCODE_CONFIG_CONTENT");
                inherited.map(str::to_string)
            })
        };
        let set = |config: &str| vec![(OPENCODE_CONFIG.to_string(), config.to_string())];
        let model = Some("opencode/big-pickle");
        let alone = set(r#"{"model":"opencode/big-pickle"}"#);
        assert_eq!(env("opencode", model, None), alone);
        assert_eq!(env("opencode", model, Some("not json")), alone);
        // What the person set there stays.
        assert_eq!(
            env(
                "opencode",
                model,
                Some(r#"{"autoupdate":false,"model":"x/y"}"#)
            ),
            set(r#"{"autoupdate":false,"model":"opencode/big-pickle"}"#)
        );
        assert!(env("opencode", None, None).is_empty());
        assert!(env("claude", Some("opus"), None).is_empty());
    }

    #[test]
    fn builtins_say_how_their_models_are_listed() {
        let models = |id: &str| def(id).models;
        assert!(matches!(
            models("claude"),
            ModelSource::ClaudeInitialize(args) if args[0] == "-p" && args.contains(&"stream-json".to_string())
        ));
        assert_eq!(
            models("codex"),
            ModelSource::CodexJson(strings(&["debug", "models"]))
        );
        assert_eq!(models("opencode"), ModelSource::Lines(strings(&["models"])));
        assert_eq!(models("agy"), ModelSource::Lines(strings(&["models"])));
        assert_eq!(models("gemini"), ModelSource::None);
        for id in ["claude", "codex", "gemini", "agy"] {
            let flag = ModelPick::Flag("--model".into());
            assert_eq!(def(id).model_pick, Some(flag), "{id}");
        }
    }

    #[test]
    fn user_providers_can_list_models_and_name_the_flag_for_one() {
        let parsed = parse_user_providers(
            r#"
            [[provider]]
            name = "Aider"
            program = "aider"
            model_flag = "--model"
            models_args = ["--list-models", "all"]

            [[provider]]
            name = "Fixed"
            program = "fixed"
            model_flag = "-m"
            models = ["gpt-x", "local/qwen:7b"]
            "#,
        )
        .unwrap();
        assert_eq!(
            parsed[0].models,
            ModelSource::Lines(strings(&["--list-models", "all"]))
        );
        assert_eq!(
            parsed[0].session_args(Some("hi"), Some("gpt-x"), false),
            ["--model", "gpt-x", "hi"]
        );
        assert_eq!(
            parsed[1].models,
            ModelSource::Fixed(strings(&["gpt-x", "local/qwen:7b"]))
        );
        assert_eq!(
            parsed[1].session_args(None, Some("gpt-x"), false),
            ["-m", "gpt-x"]
        );
    }

    #[test]
    fn positional_prompts_are_shielded_from_option_parsing() {
        assert_eq!(
            def("claude").session_args(Some("--dangerously-skip-permissions"), None, false),
            ["--", "--dangerously-skip-permissions"]
        );
        assert_eq!(
            def("codex").session_args(Some("fix it"), None, false),
            ["--", "fix it"]
        );
    }

    #[test]
    fn flag_prompts_follow_their_flag_as_one_argument() {
        assert_eq!(
            def("opencode").session_args(Some("fix the; rm -rf thing"), None, false),
            ["--prompt", "fix the; rm -rf thing"]
        );
    }

    #[test]
    fn antigravity_takes_its_prompt_interactively_and_has_a_status_check() {
        let agy = def("agy");
        assert_eq!(agy.name, "Antigravity");
        assert_eq!(agy.program, "agy");
        assert!(agy.session_args(None, None, false).is_empty());
        // `--prompt` would answer once and exit instead of starting a session.
        assert_eq!(
            agy.session_args(Some("--fix the build"), None, false),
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
            aider.session_args(Some("hi"), None, false),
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
        assert_eq!(agent.session_args(Some("go"), None, false), ["go"]);
        assert_eq!(agent.models, ModelSource::None);
        assert_eq!(agent.model_pick, None);
        // Without a flag there is no way to pass a model.
        assert_eq!(agent.session_args(Some("go"), Some("m1"), false), ["go"]);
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
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nmodel_flag = \" \"",
                "model_flag",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nmodels_args = [\"m\"]\nmodels = [\"x\"]",
                "not both",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nmodels_args = []",
                "models_args",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nmodels = [\"--yolo\"]",
                "model id",
            ),
            (
                "[[provider]]\nname = \"A\"\nprogram = \"a\"\nmodels_args = [\"a\\u0000b\"]",
                "NUL",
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

    #[test]
    fn a_providers_file_that_cannot_be_used_leaves_the_built_in_ones() {
        let tmp = tempfile::tempdir().unwrap();
        let file = tmp.path().join(USER_PROVIDERS_FILE);
        let ids = || {
            let all = load(tmp.path()).into_iter();
            all.map(|provider| provider.id).collect::<Vec<_>>()
        };
        let builtins: Vec<String> = builtin().into_iter().map(|p| p.id).collect();
        // Not a file at all: it cannot be read.
        std::fs::create_dir(&file).unwrap();
        assert_eq!(ids(), builtins);
        std::fs::remove_dir(&file).unwrap();
        // Not text, and text that is not valid.
        std::fs::write(&file, [0xff, 0xfe, 0x00]).unwrap();
        assert_eq!(ids(), builtins);
        std::fs::write(&file, "[[provider]]\nname = \"A\"\nprogram = \" \"\n").unwrap();
        assert_eq!(ids(), builtins);
    }

    #[test]
    fn a_program_or_an_argument_with_a_nul_is_refused_by_name() {
        for (field, what) in [
            ("program = \"a\\u0000b\"", "program"),
            ("program = \"a\"\nargs = [\"a\\u0000b\"]", "args"),
        ] {
            let text = format!("[[provider]]\nname = \"Mine\"\n{field}\n");
            let error = parse_user_providers(&text).unwrap_err().to_string();
            assert!(
                error.contains(&format!("provider \"Mine\": {what} must not contain NUL")),
                "{error}"
            );
        }
    }
}
