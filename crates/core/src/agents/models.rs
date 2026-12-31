//! The models a provider's CLI offers, as the CLI itself lists them.
//!
//! Each provider says how its list is had ([`ModelSource`]): a command that
//! prints it, a request the CLI answers, or a fixed list. The output is read
//! here for a model's id, name and description and for nothing else, and is
//! then dropped. It is never stored or logged, also not when it cannot be
//! read: Claude Code's answer, for one, has an `account` object beside its
//! models, which no code here names or keeps.
//!
//! A list is kept for a few minutes per provider, so opening a menu does not
//! start five programs every time.

use std::collections::HashMap;
use std::path::Path;
use std::sync::Mutex as StdMutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{json, Value};
use workspace_protocol::agents::{AgentModel, AuthStatus};

use super::providers::{AlsoOffer, ModelSource};
use super::runner::Limits;
use super::{single_line, CommandRunner};
use crate::{Error, Result};

/// Longest model id accepted or listed, in characters.
pub const MAX_MODEL_CHARS: usize = 200;
/// How long listing one provider's models may take.
pub(super) const LIST_LIMIT: Duration = Duration::from_secs(10);
/// How long a list is used before the CLI is asked again.
pub(super) const CACHE_FOR: Duration = Duration::from_secs(5 * 60);
/// How long a CLI that gave no list is left alone before it is asked again:
/// short, so that a passing failure does not empty a menu for minutes, yet a
/// command that hangs is not waited for every time.
pub(super) const RETRY_AFTER: Duration = Duration::from_secs(30);
/// Most output read from a listing. Codex prints a few hundred kilobytes.
const MAX_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
/// Most models kept of one list.
const MAX_MODELS: usize = 500;
const MAX_NAME_CHARS: usize = 200;
const MAX_DESCRIPTION_CHARS: usize = 500;
/// Most effort levels kept of one model, and the longest name of one.
const MAX_EFFORT_LEVELS: usize = 12;
const MAX_EFFORT_CHARS: usize = 24;
/// The id of our `initialize` request to Claude Code.
const INITIALIZE_REQUEST_ID: &str = "models-1";

/// What a provider's CLI offers.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(super) struct Listing {
    pub models: Vec<AgentModel>,
    /// Name of the model the CLI uses when none is asked for, if it says.
    pub default_label: Option<String>,
    /// The effort levels of that model, if it has any.
    pub default_effort_levels: Vec<String>,
    /// The ids among `models` that the CLI did not list: those that
    /// [`offer_also`] added.
    pub added: Vec<String>,
}

/// A model asked for in a request: trimmed, with an empty one counting as
/// none. It is not checked against any list (a list can be stale, and the CLI
/// refuses what it does not know), only for what must not reach a command
/// line.
pub(super) fn validate_model(model: Option<String>) -> Result<Option<String>> {
    let Some(model) = model else {
        return Ok(None);
    };
    let model = model.trim();
    if model.is_empty() {
        return Ok(None);
    }
    if model.contains('\0') {
        return Err(Error::Invalid("model must not contain NUL bytes".into()));
    }
    if model.chars().count() > MAX_MODEL_CHARS {
        return Err(Error::Invalid(format!(
            "model is too long (the limit is {MAX_MODEL_CHARS} characters)"
        )));
    }
    if model.starts_with('-') {
        return Err(Error::Invalid(
            "model must not start with a dash: it would be read as an option".into(),
        ));
    }
    Ok(Some(model.to_string()))
}

/// True for a word that can name an effort level.
pub(super) fn is_effort_level(word: &str) -> bool {
    !word.is_empty()
        && word.len() <= MAX_EFFORT_CHARS
        && word.starts_with(|ch: char| ch.is_ascii_lowercase())
        && word
            .chars()
            .all(|ch| ch.is_ascii_lowercase() || ch.is_ascii_digit() || ch == '-' || ch == '_')
}

/// An effort level asked for in a request: trimmed, in small letters, with an
/// empty one counting as none. Whether the model has it is checked by
/// [`check_effort`].
pub(super) fn validate_effort(effort: Option<String>) -> Result<Option<String>> {
    let Some(effort) = effort else {
        return Ok(None);
    };
    let effort = effort.trim().to_ascii_lowercase();
    if effort.is_empty() {
        return Ok(None);
    }
    if !is_effort_level(&effort) {
        return Err(Error::Invalid("effort is not the name of a level".into()));
    }
    Ok(Some(effort))
}

/// Refuses a level that is not one of `levels`: those of the model in
/// question, or all the CLI has when the model's own are not known.
pub(super) fn check_effort(effort: &str, levels: &[String]) -> Result<()> {
    if levels.iter().any(|level| level == effort) {
        return Ok(());
    }
    Err(Error::Invalid(if levels.is_empty() {
        "this model has no effort levels to choose from".into()
    } else {
        format!(
            "this model has no effort level \"{effort}\"; it has {}",
            levels.join(", ")
        )
    }))
}

/// True for an id that can be offered: one a request would accept as it is,
/// with no blanks or control characters in it.
pub(super) fn listable_id(id: &str) -> bool {
    !id.is_empty()
        && id.chars().count() <= MAX_MODEL_CHARS
        && !id.starts_with('-')
        && !id.chars().any(|ch| ch.is_whitespace() || ch.is_control())
}

fn bounded(text: &str, max_chars: usize) -> Option<String> {
    let text: String = single_line(text).chars().take(max_chars).collect();
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

/// Adds a model unless its id cannot be offered or is already there.
fn add(models: &mut Vec<AgentModel>, id: &str, name: Option<&str>, description: Option<&str>) {
    let id = id.trim();
    if models.len() >= MAX_MODELS || !listable_id(id) || models.iter().any(|model| model.id == id) {
        return;
    }
    models.push(AgentModel {
        id: id.to_string(),
        name: name
            .and_then(|name| bounded(name, MAX_NAME_CHARS))
            .unwrap_or_else(|| id.to_string()),
        description: description.and_then(|text| bounded(text, MAX_DESCRIPTION_CHARS)),
        effort_levels: Vec::new(),
        text_only: false,
        shown: true,
    });
}

/// True when `full`, the full id a listed entry stands for, is the model
/// `id`: the same id, or that with a date or a context size after it
/// (`claude-opus-5-6-20270101`, `claude-opus-5-6[1m]`).
fn is_model(full: &str, id: &str) -> bool {
    match full.strip_prefix(id) {
        Some("") => true,
        Some(rest) => {
            rest.starts_with('[')
                || rest.strip_prefix('-').is_some_and(|date| {
                    date.len() == 8 && date.chars().all(|ch| ch.is_ascii_digit())
                })
        }
        None => false,
    }
}

/// Adds the models of `also` that the CLI did not list, each right after the
/// listed model it is `like` (at the end when that one is not listed) and
/// with that model's effort levels. One is not added when the list has its
/// id, or when one of `stands_for` (the full ids the listed entries stand
/// for, where the CLI tells them) is that model: then the CLI lists it under
/// a name of its own. Nothing is added to an empty list: a CLI that gave no
/// list is not given one.
fn offer_also(listing: &mut Listing, stands_for: &[&str], also: &[AlsoOffer]) {
    if listing.models.is_empty() {
        return;
    }
    for offer in also {
        if listing.models.iter().any(|model| model.id == offer.id)
            || stands_for.iter().any(|full| is_model(full, &offer.id))
        {
            continue;
        }
        let like = listing
            .models
            .iter()
            .position(|model| model.id == offer.like);
        let mut models = Vec::new();
        add(&mut models, &offer.id, Some(&offer.name), None);
        let Some(mut model) = models.pop() else {
            continue;
        };
        // An assumption: the CLI tells no levels for what it does not list.
        // With none, any level asked for with this model would be refused.
        model.effort_levels = match like {
            Some(like) => listing.models[like].effort_levels.clone(),
            None => listing.default_effort_levels.clone(),
        };
        listing.added.push(model.id.clone());
        let at = like.map_or(listing.models.len(), |like| like + 1);
        listing.models.insert(at, model);
    }
}

/// The effort levels of one entry of Claude Code's list, in its order.
fn claude_effort_levels(entry: &Value) -> Vec<String> {
    if entry["supportsEffort"] != true {
        return Vec::new();
    }
    let levels = entry["supportedEffortLevels"].as_array();
    effort_levels(levels.into_iter().flatten())
}

/// The effort levels of one entry of Codex's list, in its order.
fn codex_effort_levels(entry: &Value) -> Vec<String> {
    let levels = entry["supported_reasoning_levels"].as_array();
    effort_levels(levels.into_iter().flatten().map(|level| &level["effort"]))
}

/// The words among `listed` that name a level, each once.
fn effort_levels<'a>(listed: impl Iterator<Item = &'a Value>) -> Vec<String> {
    let mut levels: Vec<String> = Vec::new();
    for level in listed.filter_map(Value::as_str) {
        if levels.len() < MAX_EFFORT_LEVELS
            && is_effort_level(level)
            && !levels.iter().any(|known| known == level)
        {
            levels.push(level.to_string());
        }
    }
    levels
}

/// One model per line: `id`, or `id<TAB>name`. When any line has a tab, only
/// lines with one are models, so a line such as "Fetching available
/// models..." before them is not taken for one. A line with blanks in what
/// would be its id is never one.
pub(super) fn parse_lines(text: &str) -> Vec<AgentModel> {
    let lines: Vec<&str> = text
        .lines()
        .map(|line| line.trim_matches(|ch: char| ch == '\r' || ch == ' '))
        .filter(|line| !line.is_empty())
        .collect();
    let tabbed = lines.iter().any(|line| line.contains('\t'));
    let mut models = Vec::new();
    for line in lines {
        match line.split_once('\t') {
            Some((id, name)) => add(&mut models, id, Some(name), None),
            None if !tabbed => add(&mut models, line, None, None),
            None => {}
        }
    }
    models
}

/// Codex's `debug models`: the entries it would show in its own picker.
/// `None` if the output is not that JSON.
pub(super) fn parse_codex(output: &[u8]) -> Option<Vec<AgentModel>> {
    #[derive(Deserialize)]
    struct File {
        models: Vec<Value>,
    }
    let file: File = serde_json::from_slice(output).ok()?;
    let mut models = Vec::new();
    for entry in &file.models {
        if entry["visibility"] != "list" {
            continue;
        }
        let Some(slug) = entry["slug"].as_str() else {
            continue;
        };
        let before = models.len();
        add(
            &mut models,
            slug,
            entry["display_name"].as_str(),
            entry["description"].as_str(),
        );
        if let Some(model) = models.get_mut(before) {
            model.effort_levels = codex_effort_levels(entry);
            let takes = entry["input_modalities"].as_array();
            model.text_only = takes.is_some_and(|takes| !takes.iter().any(|one| one == "image"));
        }
    }
    Some(models)
}

/// The `initialize` request that Claude Code answers with its models.
fn claude_initialize_request() -> String {
    json!({
        "type": "control_request",
        "request_id": INITIALIZE_REQUEST_ID,
        "request": { "subtype": "initialize" },
    })
    .to_string()
}

/// The part of a line from Claude Code that is read here. Everything else on
/// the line is skipped as it is parsed, the `account` object included: it is
/// never held.
#[derive(Deserialize)]
struct ControlLine {
    #[serde(rename = "type")]
    kind: String,
    response: ControlAnswer,
}

#[derive(Deserialize)]
struct ControlAnswer {
    request_id: String,
    #[serde(default)]
    response: Option<InitializeAnswer>,
}

#[derive(Deserialize)]
struct InitializeAnswer {
    #[serde(default)]
    models: Vec<Value>,
}

fn claude_answer(line: &str) -> Option<ControlAnswer> {
    let line: ControlLine = serde_json::from_str(line.trim()).ok()?;
    (line.kind == "control_response" && line.response.request_id == INITIALIZE_REQUEST_ID)
        .then_some(line.response)
}

/// Claude Code's answer to `initialize`. Its `default` entry is not a model
/// to pick: it names the one used when none is asked for, which is told as
/// the name of the other entry that stands for the same model. The models of
/// `also` that it does not list are added ([`offer_also`]). `None` if the
/// line is not that answer or lists nothing.
pub(super) fn parse_claude_initialize(line: &str, also: &[AlsoOffer]) -> Option<Listing> {
    let entries = claude_answer(line)?.response?.models;
    let default_model = entries
        .iter()
        .find(|entry| entry["value"] == "default")
        .and_then(|entry| entry["resolvedModel"].as_str());
    let mut listing = Listing::default();
    for entry in &entries {
        let Some(value) = entry["value"].as_str() else {
            continue;
        };
        if value == "default" {
            listing.default_effort_levels = claude_effort_levels(entry);
            continue;
        }
        let name = entry["displayName"].as_str();
        if listing.default_label.is_none()
            && default_model.is_some()
            && entry["resolvedModel"].as_str() == default_model
        {
            listing.default_label = name.and_then(|name| bounded(name, MAX_NAME_CHARS));
        }
        add(
            &mut listing.models,
            value,
            name,
            entry["description"].as_str(),
        );
        if let Some(model) = listing.models.iter_mut().find(|model| model.id == value) {
            model.effort_levels = claude_effort_levels(entry);
        }
    }
    let stands_for: Vec<&str> = entries
        .iter()
        .filter_map(|entry| entry["resolvedModel"].as_str())
        .collect();
    offer_also(&mut listing, &stands_for, also);
    (!listing.models.is_empty()).then_some(listing)
}

/// Asks a provider's CLI for its models, in the directory `cwd`, and adds
/// those of `also` that it does not list. `None` when it gave no list that
/// could be read; nothing of what it printed is kept or reported then.
pub(super) async fn list(
    runner: &dyn CommandRunner,
    program: &Path,
    source: &ModelSource,
    also: &[AlsoOffer],
    cwd: &Path,
) -> Option<Listing> {
    let limits = Limits {
        time: LIST_LIMIT,
        bytes: MAX_OUTPUT_BYTES,
    };
    let models = match source {
        ModelSource::None => Vec::new(),
        ModelSource::Fixed(ids) => {
            let mut models = Vec::new();
            for id in ids {
                add(&mut models, id, None, None);
            }
            models
        }
        ModelSource::Lines(args) => {
            let output = runner.stdout(program, args, cwd, limits).await?;
            let models = parse_lines(&String::from_utf8_lossy(&output));
            if models.is_empty() {
                return None;
            }
            models
        }
        ModelSource::CodexJson(args) => {
            let output = runner.stdout(program, args, cwd, limits).await?;
            parse_codex(&output)?
        }
        ModelSource::ClaudeInitialize(args) => {
            let request = claude_initialize_request();
            let wanted = |line: &str| claude_answer(line).is_some();
            let line = runner
                .ask(program, args, cwd, &request, &wanted, limits)
                .await?;
            return parse_claude_initialize(&line, also);
        }
    };
    let mut listing = Listing {
        models,
        ..Listing::default()
    };
    offer_also(&mut listing, &[], also);
    Some(listing)
}

/// The lists had so far, by provider id.
#[derive(Default)]
pub(super) struct Cache {
    entries: StdMutex<HashMap<String, Cached>>,
}

struct Cached {
    at: Instant,
    keep_for: Duration,
    /// The sign-in state the list was had in: another account, or none, can
    /// have other models.
    auth: AuthStatus,
    /// How it was had: `providers.toml` can change under a running daemon.
    source: ModelSource,
    listing: Listing,
}

impl Cache {
    /// The list kept for a provider, if it is still good at `now`.
    pub fn get(
        &self,
        provider: &str,
        auth: AuthStatus,
        source: &ModelSource,
        now: Instant,
    ) -> Option<Listing> {
        let entries = self.entries.lock().unwrap();
        let cached = entries.get(provider)?;
        let fresh = now.saturating_duration_since(cached.at) < cached.keep_for;
        (fresh && cached.auth == auth && cached.source == *source).then(|| cached.listing.clone())
    }

    /// Keeps a provider's list from `now` on, for `keep_for`.
    pub fn put(
        &self,
        provider: &str,
        auth: AuthStatus,
        source: &ModelSource,
        listing: Listing,
        keep_for: Duration,
        now: Instant,
    ) {
        self.entries.lock().unwrap().insert(
            provider.to_string(),
            Cached {
                at: now,
                keep_for,
                auth,
                source: source.clone(),
                listing,
            },
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ids(models: &[AgentModel]) -> Vec<&str> {
        models.iter().map(|model| model.id.as_str()).collect()
    }

    /// A shortened copy of what Claude Code 2.1.352 answered, with made-up
    /// account details where the real ones were.
    fn claude_line() -> String {
        json!({
            "type": "control_response",
            "response": {
                "subtype": "success",
                "request_id": "models-1",
                "response": {
                    "account": { "email": "someone@example.com", "organization": "Secret Org" },
                    "stored_login_organization_uuid": "0000-secret",
                    "commands": [{ "name": "help" }],
                    "pid": 4242,
                    "models": [
                        { "value": "default", "displayName": "Default (recommended)",
                          "description": "Opus 5.5 · For complex work and everyday tasks",
                          "resolvedModel": "claude-opus-5-5", "supportsEffort": true,
                          "supportedEffortLevels": ["low", "medium", "max"] },
                        { "value": "opus", "displayName": "Opus 5.5",
                          "description": "For complex work and everyday tasks",
                          "resolvedModel": "claude-opus-5-5", "supportsEffort": true,
                          "supportedEffortLevels": ["low", "medium", "max"] },
                        { "value": "sonnet", "displayName": "Sonnet 5.5",
                          "description": "Most efficient for simpler tasks",
                          "resolvedModel": "claude-sonnet-5-5", "supportsEffort": true,
                          "supportedEffortLevels": ["low", "--yolo", "low", 7, "High", "high"] },
                        { "value": "claude-haiku-4-5-20251001", "displayName": "Haiku 4.5",
                          "resolvedModel": "claude-haiku-4-5-20251001", "overflow": true },
                    ],
                },
            },
        })
        .to_string()
    }

    #[test]
    fn claude_models_come_from_its_initialize_answer_without_the_default_entry() {
        let listing = parse_claude_initialize(&claude_line(), &[]).unwrap();
        assert_eq!(
            listing.models,
            [
                AgentModel {
                    id: "opus".into(),
                    name: "Opus 5.5".into(),
                    description: Some("For complex work and everyday tasks".into()),
                    effort_levels: vec!["low".into(), "medium".into(), "max".into()],
                    text_only: false,
                    shown: true,
                },
                AgentModel {
                    id: "sonnet".into(),
                    name: "Sonnet 5.5".into(),
                    description: Some("Most efficient for simpler tasks".into()),
                    // Only what can be the name of a level, once.
                    effort_levels: vec!["low".into(), "high".into()],
                    text_only: false,
                    shown: true,
                },
                AgentModel {
                    id: "claude-haiku-4-5-20251001".into(),
                    name: "Haiku 4.5".into(),
                    description: None,
                    effort_levels: Vec::new(),
                    text_only: false,
                    shown: true,
                },
            ]
        );
        // The default is told as the model it stands for.
        assert_eq!(listing.default_label.as_deref(), Some("Opus 5.5"));
        assert_eq!(listing.default_effort_levels, ["low", "medium", "max"]);
        // Nothing but the models' own fields is in what is kept.
        let kept = format!("{listing:?}");
        for secret in ["someone@example.com", "Secret Org", "0000-secret", "4242"] {
            assert!(!kept.contains(secret), "{secret} was kept");
        }
    }

    fn opus_5_6() -> Vec<AlsoOffer> {
        vec![AlsoOffer {
            id: "claude-opus-5-6".into(),
            name: "Opus 5.6".into(),
            like: "opus".into(),
        }]
    }

    #[test]
    fn a_model_the_cli_does_not_list_is_added_after_the_one_it_is_like() {
        let listing = parse_claude_initialize(&claude_line(), &opus_5_6()).unwrap();
        assert_eq!(
            ids(&listing.models),
            [
                "opus",
                "claude-opus-5-6",
                "sonnet",
                "claude-haiku-4-5-20251001"
            ]
        );
        assert_eq!(
            listing.models[1],
            AgentModel {
                id: "claude-opus-5-6".into(),
                name: "Opus 5.6".into(),
                description: None,
                // Those of "opus": a level asked for is not refused.
                effort_levels: vec!["low".into(), "medium".into(), "max".into()],
                text_only: false,
                shown: true,
            }
        );
        assert!(check_effort("max", &listing.models[1].effort_levels).is_ok());
        assert_eq!(listing.added, ["claude-opus-5-6"]);
        // The default is still the model the CLI says.
        assert_eq!(listing.default_label.as_deref(), Some("Opus 5.5"));

        // Without the one it is like: last, with the default's levels.
        let unlike = vec![AlsoOffer {
            like: "fable".into(),
            ..opus_5_6().remove(0)
        }];
        let listing = parse_claude_initialize(&claude_line(), &unlike).unwrap();
        assert_eq!(ids(&listing.models)[3], "claude-opus-5-6");
        assert_eq!(listing.models[3].effort_levels, ["low", "medium", "max"]);
        // The built-in provider's own entries are added to this list too.
        let builtin = super::super::providers::builtin().remove(0).also_offer;
        let listing = parse_claude_initialize(&claude_line(), &builtin).unwrap();
        assert_eq!(listing.models.len(), 3 + builtin.len());
    }

    #[test]
    fn a_model_the_cli_lists_is_not_added_again() {
        // Under its own id.
        let by_id = claude_line().replace("claude-haiku-4-5-20251001", "claude-opus-5-6");
        // Under another value that stands for it, also with a date or a
        // context size after the id.
        let by_model = claude_line().replace("claude-opus-5-5", "claude-opus-5-6");
        let dated = claude_line().replace("claude-opus-5-5", "claude-opus-5-6-20270101");
        let long = claude_line().replace("claude-opus-5-5", "claude-opus-5-6[1m]");
        for line in [by_id, by_model, dated, long] {
            let listing = parse_claude_initialize(&line, &opus_5_6()).unwrap();
            assert_eq!(listing.models.len(), 3, "{line}");
            assert!(listing.added.is_empty(), "{line}");
        }
        // Another model whose id only begins the same is not it.
        for other in ["claude-opus-5-60", "claude-opus-5-6-fast", "claude-opus-5"] {
            assert!(!is_model(other, "claude-opus-5-6"), "{other}");
        }
    }

    #[test]
    fn nothing_is_added_when_the_cli_gave_no_list() {
        let refused = json!({
            "type": "control_response",
            "response": { "request_id": "models-1", "subtype": "error", "error": "no" },
        })
        .to_string();
        assert_eq!(parse_claude_initialize(&refused, &opus_5_6()), None);
        let empty = claude_line().replace("\"models\"", "\"no_models\"");
        assert_eq!(parse_claude_initialize(&empty, &opus_5_6()), None);
        let mut listing = Listing::default();
        offer_also(&mut listing, &[], &opus_5_6());
        assert_eq!(listing, Listing::default());
    }

    #[test]
    fn claudes_default_has_no_label_when_no_other_entry_is_the_same_model() {
        let line = json!({
            "type": "control_response",
            "response": { "request_id": "models-1", "subtype": "success", "response": {
                "models": [
                    { "value": "default", "displayName": "Default", "resolvedModel": "claude-x" },
                    { "value": "sonnet", "displayName": "Sonnet", "resolvedModel": "claude-s" },
                    { "value": "no-resolved", "displayName": "Other" },
                ],
            } },
        })
        .to_string();
        let listing = parse_claude_initialize(&line, &[]).unwrap();
        assert_eq!(ids(&listing.models), ["sonnet", "no-resolved"]);
        assert_eq!(listing.default_label, None);

        // Nor when there is no default entry at all.
        let line = json!({
            "type": "control_response",
            "response": { "request_id": "models-1", "response": {
                "models": [{ "value": "sonnet", "displayName": "Sonnet" }],
            } },
        })
        .to_string();
        let listing = parse_claude_initialize(&line, &[]).unwrap();
        assert_eq!(listing.default_label, None);
    }

    #[test]
    fn only_the_answer_to_our_initialize_request_is_claudes_list() {
        let other_request = claude_line().replace("models-1", "mode-1");
        let refused = json!({
            "type": "control_response",
            "response": { "request_id": "models-1", "subtype": "error", "error": "no" },
        })
        .to_string();
        for line in [
            "",
            "not json",
            "[1,2]",
            r#"{"type":"system","subtype":"init","model":"x"}"#,
            r#"{"type":"control_response"}"#,
            r#"{"type":"control_response","response":"text"}"#,
            r#"{"type":"control_request","request_id":"models-1","response":{"request_id":"models-1"}}"#,
            other_request.as_str(),
        ] {
            assert!(claude_answer(line).is_none(), "{line}");
            assert_eq!(parse_claude_initialize(line, &[]), None, "{line}");
        }
        // Ours, but without a list: it is the answer, and it is no list.
        assert!(claude_answer(&refused).is_some());
        assert_eq!(parse_claude_initialize(&refused, &[]), None);
        assert!(claude_answer(&format!("{}\n", claude_line())).is_some());
    }

    #[test]
    fn the_initialize_request_is_one_line_with_our_id() {
        let request = claude_initialize_request();
        assert!(!request.contains('\n'));
        let request: Value = serde_json::from_str(&request).unwrap();
        assert_eq!(request["type"], "control_request");
        assert_eq!(request["request_id"], INITIALIZE_REQUEST_ID);
        assert_eq!(request["request"], json!({ "subtype": "initialize" }));
    }

    #[test]
    fn codex_models_are_the_listed_entries_of_its_json() {
        let output = json!({
            "models": [
                { "slug": "gpt-reserve", "display_name": "GPT-Reserve",
                  "description": "Hidden.", "visibility": "hide" },
                { "slug": "gpt-6-luna", "display_name": "GPT-6-Luna",
                  "description": "Fast and affordable model for easier tasks.",
                  "visibility": "list", "base_instructions": "a very long text",
                  "default_reasoning_level": "medium",
                  "supported_reasoning_levels": [
                      { "effort": "low", "description": "Fast" }, { "effort": "xhigh" },
                      { "effort": "low" }, { "effort": "not a level" }, {}, "max"] },
                { "slug": "gpt-plain", "visibility": "list" },
                { "slug": "gpt-sees", "visibility": "list", "input_modalities": ["text", "image"] },
                { "slug": "gpt-reads", "visibility": "list", "input_modalities": ["text"] },
                { "slug": "no-visibility", "display_name": "Nope" },
                { "display_name": "No slug", "visibility": "list" },
                "not an object",
            ],
        })
        .to_string();
        assert_eq!(
            parse_codex(output.as_bytes()).unwrap(),
            [
                AgentModel {
                    id: "gpt-6-luna".into(),
                    name: "GPT-6-Luna".into(),
                    description: Some("Fast and affordable model for easier tasks.".into()),
                    effort_levels: vec!["low".into(), "xhigh".into()],
                    text_only: false,
                    shown: true,
                },
                AgentModel {
                    id: "gpt-plain".into(),
                    name: "gpt-plain".into(),
                    description: None,
                    effort_levels: Vec::new(),
                    text_only: false,
                    shown: true,
                },
                AgentModel {
                    id: "gpt-sees".into(),
                    name: "gpt-sees".into(),
                    description: None,
                    effort_levels: Vec::new(),
                    text_only: false,
                    shown: true,
                },
                AgentModel {
                    id: "gpt-reads".into(),
                    name: "gpt-reads".into(),
                    description: None,
                    effort_levels: Vec::new(),
                    text_only: true,
                    shown: true,
                },
            ]
        );
        assert_eq!(parse_codex(br#"{"models":[]}"#).unwrap(), []);
        assert_eq!(parse_codex(b"Not signed in"), None);
        assert_eq!(parse_codex(br#"{"other":1}"#), None);
        assert_eq!(parse_codex(br#"{"models":"many"}"#), None);
    }

    #[test]
    fn tab_lines_are_id_and_name_and_a_preamble_is_not_a_model() {
        let models = parse_lines(
            "Fetching available models...\ngemini-4-neon-high\tGemini Neon (High)\r\n\n  gemini-4-neon-low\tGemini Neon (Low)  \nloose line\nbare-id\n",
        );
        assert_eq!(
            models,
            [
                AgentModel {
                    id: "gemini-4-neon-high".into(),
                    name: "Gemini Neon (High)".into(),
                    description: None,
                    effort_levels: Vec::new(),
                    text_only: false,
                    shown: true,
                },
                AgentModel {
                    id: "gemini-4-neon-low".into(),
                    name: "Gemini Neon (Low)".into(),
                    description: None,
                    effort_levels: Vec::new(),
                    text_only: false,
                    shown: true,
                },
            ]
        );
        // An id without a name is named after itself.
        assert_eq!(parse_lines("solo\t\n")[0].name, "solo");
    }

    #[test]
    fn plain_lines_are_ids_named_after_themselves() {
        let models = parse_lines(
            "ollama/hf.co/some/Model-GGUF:Q8_0\nopencode/big-pickle\n\nopencode/big-pickle\nFetching available models...\n--flag\n",
        );
        assert_eq!(
            ids(&models),
            ["ollama/hf.co/some/Model-GGUF:Q8_0", "opencode/big-pickle"]
        );
        assert_eq!(models[0].name, "ollama/hf.co/some/Model-GGUF:Q8_0");
        assert_eq!(models[0].description, None);
        assert!(parse_lines("").is_empty());
        assert!(parse_lines("error: not signed in\n").is_empty());
    }

    #[test]
    fn what_is_listed_is_bounded() {
        let many: String = (0..MAX_MODELS + 50).map(|n| format!("m{n}\n")).collect();
        assert_eq!(parse_lines(&many).len(), MAX_MODELS);
        let long_id = "x".repeat(MAX_MODEL_CHARS + 1);
        assert!(parse_lines(&long_id).is_empty());
        let long_name = format!("id\t{}", "n".repeat(MAX_NAME_CHARS + 100));
        assert_eq!(
            parse_lines(&long_name)[0].name.chars().count(),
            MAX_NAME_CHARS
        );
        let output = json!({ "models": [{ "slug": "a", "visibility": "list",
            "description": format!("line one\nline two{}", "d".repeat(1000)) }] })
        .to_string();
        let description = parse_codex(output.as_bytes()).unwrap()[0]
            .description
            .clone()
            .unwrap();
        assert_eq!(description.chars().count(), MAX_DESCRIPTION_CHARS);
        assert!(description.starts_with("line one line two"));
    }

    #[test]
    fn a_requested_model_is_trimmed_and_kept_off_the_option_parser() {
        let ok = |model: &str| validate_model(Some(model.to_string())).unwrap();
        assert_eq!(validate_model(None).unwrap(), None);
        assert_eq!(ok(""), None);
        assert_eq!(ok("   "), None);
        assert_eq!(ok("  sonnet \n").as_deref(), Some("sonnet"));
        assert_eq!(
            ok("ollama/qwen4:35b-a3b").as_deref(),
            Some("ollama/qwen4:35b-a3b")
        );
        // Not checked against any list.
        assert_eq!(ok("no such model").as_deref(), Some("no such model"));
        assert_eq!(
            ok(&"x".repeat(MAX_MODEL_CHARS)).unwrap().len(),
            MAX_MODEL_CHARS
        );
        for bad in [
            "x".repeat(MAX_MODEL_CHARS + 1),
            "a\0b".to_string(),
            "--dangerously-skip-permissions".to_string(),
            "  -m".to_string(),
        ] {
            let error = validate_model(Some(bad.clone())).unwrap_err();
            assert!(matches!(error, Error::Invalid(_)), "{bad:?}");
        }
    }

    #[test]
    fn a_kept_list_is_good_for_a_while_in_the_same_sign_in_state() {
        let cache = Cache::default();
        let source = ModelSource::Lines(vec!["models".into()]);
        let listing = Listing {
            models: parse_lines("a\nb\n"),
            default_label: None,
            ..Listing::default()
        };
        let start = Instant::now();
        let auth = AuthStatus::SignedIn;
        assert_eq!(cache.get("agy", auth, &source, start), None);
        cache.put("agy", auth, &source, listing.clone(), CACHE_FOR, start);

        let later = start + CACHE_FOR - Duration::from_secs(1);
        assert_eq!(
            cache.get("agy", auth, &source, later),
            Some(listing.clone())
        );
        // Per provider.
        assert_eq!(cache.get("codex", auth, &source, later), None);
        // Not once it is old.
        assert_eq!(cache.get("agy", auth, &source, start + CACHE_FOR), None);
        // Not when the sign-in state changed, or how the list is had.
        assert_eq!(cache.get("agy", AuthStatus::Unknown, &source, later), None);
        let other = ModelSource::Lines(vec!["list".into()]);
        assert_eq!(cache.get("agy", auth, &other, later), None);

        // A newer list replaces it, with its own time to live.
        let empty = Listing::default();
        cache.put("agy", auth, &source, empty.clone(), RETRY_AFTER, later);
        assert_eq!(cache.get("agy", auth, &source, later), Some(empty));
        assert_eq!(cache.get("agy", auth, &source, later + RETRY_AFTER), None);
    }
}
