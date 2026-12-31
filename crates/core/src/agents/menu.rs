//! Which of a provider's models the model menu shows.
//!
//! A CLI can list far more models than anyone picks from: Antigravity lists
//! each of its models once per effort level. So the menu starts with the
//! first [`DEFAULT_SHOWN`] models of a list, in the CLI's own order, and a
//! person adds others, or takes one out, under Settings. What they chose is
//! kept in `agents/model-menu.json`, by provider and model id; nothing else
//! is in that file.

use std::collections::BTreeMap;
use std::path::PathBuf;
use std::sync::Mutex;

use workspace_protocol::agents::AgentModel;

use super::models::listable_id;
use crate::{Error, Result};

/// How many models of a provider the menu shows when nobody chose.
pub const DEFAULT_SHOWN: usize = 3;
/// Most choices kept for one provider, and most providers with any.
const MAX_CHOICES: usize = 500;
const MAX_PROVIDERS: usize = 100;
const FILE: &str = "model-menu.json";

/// The words an id can end in to say an effort level (`gemini-4-neon-high`).
const LEVELS: [&str; 7] = ["minimal", "none", "low", "medium", "high", "xhigh", "max"];

/// The id without the effort level it ends in, if it ends in one: the ids of
/// one model at several levels have this in common.
fn family(id: &str) -> &str {
    match id.rsplit_once('-') {
        Some((family, level)) if !family.is_empty() && LEVELS.contains(&level) => family,
        _ => id,
    }
}

/// Which of `models` the menu shows when nobody chose: the first of each of
/// the first [`DEFAULT_SHOWN`] models, where ids that differ only in the
/// effort level they end in are one model. Those of `added`, which the CLI
/// did not list itself, are shown besides and are not counted: nobody would
/// find them otherwise, and they must not push a listed model out.
fn shown_by_default(models: &[AgentModel], added: &[String]) -> Vec<bool> {
    let mut families: Vec<&str> = Vec::new();
    models
        .iter()
        .map(|model| {
            if added.contains(&model.id) {
                return true;
            }
            let family = family(&model.id);
            if families.contains(&family) {
                return false;
            }
            families.push(family);
            families.len() <= DEFAULT_SHOWN
        })
        .collect()
}

/// Writes `value` to a temporary file and renames it, so a crash never
/// leaves half a file.
fn write_json(path: &std::path::Path, value: &Chosen) -> Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temporary = path.with_extension("json.tmp");
    std::fs::write(
        &temporary,
        serde_json::to_vec_pretty(value).map_err(Error::other)?,
    )?;
    std::fs::rename(&temporary, path)?;
    Ok(())
}

/// What a person chose, by provider id and then model id: true to show a
/// model, false to leave it out.
type Chosen = BTreeMap<String, BTreeMap<String, bool>>;

/// The choices, and the file they are kept in.
pub(super) struct Menu {
    file: PathBuf,
    chosen: Mutex<Chosen>,
}

impl Menu {
    /// Reads the choices kept in `agents_dir`. A file that is not there, or
    /// cannot be read, is no choices.
    pub fn load(agents_dir: &std::path::Path) -> Self {
        let file = agents_dir.join(FILE);
        let chosen = std::fs::read(&file)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Chosen>(&bytes).ok())
            .unwrap_or_default();
        Self {
            file,
            chosen: Mutex::new(chosen),
        }
    }

    /// Sets `shown` on each of a provider's models. `added` are the ids of
    /// those its CLI did not list itself.
    pub fn mark(&self, provider: &str, models: &mut [AgentModel], added: &[String]) {
        let defaults = shown_by_default(models, added);
        let chosen = self.chosen.lock().unwrap();
        let chosen = chosen.get(provider);
        for (model, default) in models.iter_mut().zip(defaults) {
            model.shown = chosen
                .and_then(|chosen| chosen.get(&model.id).copied())
                .unwrap_or(default);
        }
    }

    /// Keeps a person's choice for one model of a provider.
    pub fn choose(&self, provider: &str, model: &str, shown: bool) -> Result<()> {
        if !listable_id(model) {
            return Err(Error::Invalid("model is not the id of a model".into()));
        }
        let mut chosen = self.chosen.lock().unwrap();
        if !chosen.contains_key(provider) && chosen.len() >= MAX_PROVIDERS {
            return Err(Error::Invalid("too many providers have choices".into()));
        }
        let of_provider = chosen.entry(provider.to_string()).or_default();
        if !of_provider.contains_key(model) && of_provider.len() >= MAX_CHOICES {
            return Err(Error::Invalid(format!(
                "too many models were chosen for this provider (the limit is {MAX_CHOICES})"
            )));
        }
        let before = of_provider.insert(model.to_string(), shown);
        if before == Some(shown) {
            return Ok(());
        }
        let saved = write_json(&self.file, &chosen);
        if saved.is_err() {
            // What is answered is what is kept.
            let of_provider = chosen.entry(provider.to_string()).or_default();
            match before {
                Some(before) => of_provider.insert(model.to_string(), before),
                None => of_provider.remove(model),
            };
        }
        saved
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn models(ids: &[&str]) -> Vec<AgentModel> {
        ids.iter()
            .map(|id| AgentModel {
                id: id.to_string(),
                name: id.to_string(),
                description: None,
                effort_levels: Vec::new(),
                text_only: false,
                shown: true,
            })
            .collect()
    }

    fn shown(models: &[AgentModel]) -> Vec<&str> {
        models
            .iter()
            .filter(|model| model.shown)
            .map(|model| model.id.as_str())
            .collect()
    }

    #[test]
    fn the_first_three_models_are_shown_when_nobody_chose() {
        let tmp = tempfile::tempdir().unwrap();
        let menu = Menu::load(tmp.path());
        let mut few = models(&["a", "b"]);
        menu.mark("claude", &mut few, &[]);
        assert_eq!(shown(&few), ["a", "b"]);
        let mut many = models(&["opus", "sonnet", "haiku", "old", "older"]);
        menu.mark("claude", &mut many, &[]);
        assert_eq!(shown(&many), ["opus", "sonnet", "haiku"]);
        menu.mark("claude", &mut [], &[]);
    }

    #[test]
    fn a_model_the_cli_did_not_list_is_shown_beside_the_first_three() {
        let tmp = tempfile::tempdir().unwrap();
        let menu = Menu::load(tmp.path());
        let added = ["claude-opus-5-6".to_string()];
        let ids = ["opus", "claude-opus-5-6", "fable", "sonnet", "haiku"];
        let mut listed = models(&ids);
        menu.mark("claude", &mut listed, &added);
        // It does not take the place of the third.
        assert_eq!(
            shown(&listed),
            ["opus", "claude-opus-5-6", "fable", "sonnet"]
        );
        // A choice for another model changes nothing of that.
        menu.choose("claude", "opus", true).unwrap();
        menu.mark("claude", &mut listed, &added);
        assert_eq!(
            shown(&listed),
            ["opus", "claude-opus-5-6", "fable", "sonnet"]
        );
        // A person can take it out like any other.
        menu.choose("claude", "claude-opus-5-6", false).unwrap();
        menu.mark("claude", &mut listed, &added);
        assert_eq!(shown(&listed), ["opus", "fable", "sonnet"]);
    }

    #[test]
    fn one_model_at_several_effort_levels_counts_once() {
        let tmp = tempfile::tempdir().unwrap();
        let menu = Menu::load(tmp.path());
        let mut listed = models(&[
            "gemini-4-neon-high",
            "gemini-4-neon-xhigh",
            "gemini-4-neon-low",
            "gemini-4-carbon-medium",
            "gemini-4-carbon-high",
            "gemini-pro-orchestrator-neon",
            "gemini-pro-orchestrator",
            "claude-opus-5-5-low",
        ]);
        menu.mark("agy", &mut listed, &[]);
        // The first listed level of each of the first three models. A last
        // word that is no level ("neon") is part of the model's own name.
        assert_eq!(
            shown(&listed),
            [
                "gemini-4-neon-high",
                "gemini-4-carbon-medium",
                "gemini-pro-orchestrator-neon"
            ]
        );
        assert_eq!(family("gemini-helium-xhigh"), "gemini-helium");
        assert_eq!(family("high"), "high");
        assert_eq!(family("-high"), "-high");
        assert_eq!(family("opencode/big-pickle"), "opencode/big-pickle");
    }

    #[test]
    fn a_choice_wins_over_the_default_and_is_kept_per_provider() {
        let tmp = tempfile::tempdir().unwrap();
        let dir = tmp.path().join("agents");
        let menu = Menu::load(&dir);
        menu.choose("claude", "older", true).unwrap();
        menu.choose("claude", "sonnet", false).unwrap();
        // Again the same: nothing changes.
        menu.choose("claude", "older", true).unwrap();

        let ids = ["opus", "sonnet", "haiku", "old", "older"];
        let mut listed = models(&ids);
        menu.mark("claude", &mut listed, &[]);
        // Taking one out does not bring the fourth in.
        assert_eq!(shown(&listed), ["opus", "haiku", "older"]);
        let mut other = models(&ids);
        menu.mark("codex", &mut other, &[]);
        assert_eq!(shown(&other), ["opus", "sonnet", "haiku"]);

        // It is there after a restart, and can be taken back.
        let menu = Menu::load(&dir);
        let mut listed = models(&ids);
        menu.mark("claude", &mut listed, &[]);
        assert_eq!(shown(&listed), ["opus", "haiku", "older"]);
        menu.choose("claude", "sonnet", true).unwrap();
        menu.choose("claude", "older", false).unwrap();
        menu.mark("claude", &mut listed, &[]);
        assert_eq!(shown(&listed), ["opus", "sonnet", "haiku"]);
    }

    #[test]
    fn what_cannot_be_a_models_id_is_refused_and_a_bad_file_is_no_choices() {
        let tmp = tempfile::tempdir().unwrap();
        std::fs::write(tmp.path().join(FILE), "{ not json").unwrap();
        let menu = Menu::load(tmp.path());
        for bad in ["", "two words", "--flag", &"x".repeat(201)] {
            let error = menu.choose("claude", bad, true).unwrap_err();
            assert!(matches!(error, Error::Invalid(_)), "{bad:?}");
        }
        let mut listed = models(&["a", "b", "c", "d"]);
        menu.mark("claude", &mut listed, &[]);
        assert_eq!(shown(&listed), ["a", "b", "c"]);

        for n in 0..MAX_CHOICES {
            menu.chosen
                .lock()
                .unwrap()
                .entry("claude".into())
                .or_default()
                .insert(format!("m{n}"), true);
        }
        assert!(menu.choose("claude", "one-more", true).is_err());
        // One that is already there can still change.
        menu.choose("claude", "m1", false).unwrap();
    }
}
