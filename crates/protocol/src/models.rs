//! Wire types for the `models` feature: user-configured local models, one
//! group of backends per task.
//!
//! Adding a task (text-to-speech, completion, embeddings) means adding a
//! [`Task`] variant and a matching field on [`ModelsConfig`]; backends and
//! their two kinds are shared by every task.

use serde::{Deserialize, Serialize};

/// Something a local model can do for the app.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Task {
    SpeechToText,
}

impl Task {
    pub const ALL: &'static [Task] = &[Task::SpeechToText];

    /// The name used on the wire and in the config file.
    pub fn id(self) -> &'static str {
        match self {
            Task::SpeechToText => "speech_to_text",
        }
    }

    /// The name shown to people.
    pub fn label(self) -> &'static str {
        match self {
            Task::SpeechToText => "speech-to-text",
        }
    }
}

/// The whole configuration: for each task, its backends and which one is used.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelsConfig {
    #[serde(default)]
    pub speech_to_text: TaskConfig,
}

impl ModelsConfig {
    pub fn task(&self, task: Task) -> &TaskConfig {
        match task {
            Task::SpeechToText => &self.speech_to_text,
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TaskConfig {
    /// Name of the backend this task uses. Absent means the task is off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub selected: Option<String>,
    #[serde(default)]
    pub backends: Vec<Backend>,
}

impl TaskConfig {
    pub fn backend(&self, name: &str) -> Option<&Backend> {
        self.backends.iter().find(|backend| backend.name == name)
    }
}

/// One way of running a task, named by the user.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Backend {
    /// Unique within its task.
    pub name: String,
    /// How long one run may take. Absent means the default (120 seconds).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub timeout_secs: Option<u64>,
    #[serde(flatten)]
    pub kind: BackendKind,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BackendKind {
    /// A program on the daemon's machine. Its standard output is the result.
    ///
    /// `args` may contain `{input}` (path of a temporary file holding the
    /// input) and `{language}` (the requested language, or `auto`). The
    /// program is started directly with these arguments, never through a shell.
    Command {
        program: String,
        #[serde(default)]
        args: Vec<String>,
    },
    /// An OpenAI-compatible server, for example `http://127.0.0.1:8000/v1`.
    Http {
        base_url: String,
        model: String,
        /// NAME of an environment variable of the daemon that holds the API
        /// key. The key itself is never stored or returned.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        api_key_env: Option<String>,
    },
}

/// Response of `POST /api/models/transcribe`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Transcript {
    pub text: String,
    /// Name of the backend that produced it.
    pub backend: String,
    pub duration_ms: u64,
}

/// Body of `POST /api/models/test`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestRequest {
    pub task: Task,
    /// Backend to test. Absent means the selected one.
    #[serde(default)]
    pub backend: Option<String>,
}

/// Response of `POST /api/models/test`: the outcome of running a short
/// built-in sample through a backend.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct TestResult {
    pub ok: bool,
    pub backend: String,
    pub duration_ms: u64,
    /// What the backend returned, when it succeeded. Usually empty, because
    /// the sample is silence.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output: Option<String>,
    /// Why it failed, when it did.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backends_are_tagged_by_kind_on_the_wire() {
        let config: ModelsConfig = serde_json::from_value(serde_json::json!({
            "speech_to_text": {
                "selected": "whisper",
                "backends": [
                    { "name": "whisper", "kind": "command", "program": "whisper-cli",
                      "args": ["-f", "{input}"], "timeout_secs": 30 },
                    { "name": "server", "kind": "http",
                      "base_url": "http://127.0.0.1:8000/v1", "model": "small" }
                ]
            }
        }))
        .unwrap();
        let stt = config.task(Task::SpeechToText);
        assert_eq!(stt.selected.as_deref(), Some("whisper"));
        assert_eq!(stt.backend("whisper").unwrap().timeout_secs, Some(30));
        assert!(matches!(
            stt.backend("server").unwrap().kind,
            BackendKind::Http { ref api_key_env, .. } if api_key_env.is_none()
        ));

        let json = serde_json::to_value(&config).unwrap();
        assert_eq!(json["speech_to_text"]["backends"][1]["kind"], "http");
        let back: ModelsConfig = serde_json::from_value(json).unwrap();
        assert_eq!(back, config);
    }

    #[test]
    fn an_empty_object_is_an_empty_config() {
        let config: ModelsConfig = serde_json::from_str("{}").unwrap();
        assert_eq!(config, ModelsConfig::default());
        assert_eq!(
            serde_json::to_value(Task::SpeechToText).unwrap(),
            "speech_to_text"
        );
        assert_eq!(Task::SpeechToText.id(), "speech_to_text");
    }
}
