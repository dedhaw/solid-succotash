//! User-configured local models, per task.
//!
//! The user maps each task (today: speech-to-text) to backends they run
//! themselves, and picks one. A backend is either a `command` (whisper.cpp,
//! MLX Whisper, any script) or an `http` OpenAI-compatible server (LocalAI,
//! Speaches, LM Studio). The configuration is a TOML file,
//! `data_dir/models/config.toml`, read on every call so hand edits apply at
//! once.
//!
//! Other features call [`Service::transcribe`]. Adding a task means a new
//! `Task` variant in the protocol, a field on `ModelsConfig`, and a method
//! here that runs the selected backend for it; configuration, validation,
//! storage and the two backend kinds are shared.

mod command;
mod http;
mod wav;

#[cfg(test)]
mod tests;

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use workspace_protocol::models::{
    Backend, BackendKind, ModelsConfig, Task, TaskConfig, TestRequest, TestResult, Transcript,
};

use crate::{Context, Error, Result};

/// Largest audio accepted for one transcription (25 MiB).
pub const MAX_AUDIO_BYTES: usize = 25 * 1024 * 1024;
/// Used when a backend sets no `timeout_secs`.
pub const DEFAULT_TIMEOUT_SECS: u64 = 120;
/// Largest `timeout_secs` a backend may set.
pub const MAX_TIMEOUT_SECS: u64 = 3600;

const MAX_BACKENDS: usize = 32;
const MAX_ARGS: usize = 64;
const MAX_FIELD_CHARS: usize = 2048;

/// Why running a model failed. [`ModelError::code`] is the stable name the
/// daemon puts in its error response.
#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    #[error("no {0} backend is selected. Add one in Settings, Local models.")]
    NotConfigured(&'static str),
    #[error("there is no backend named \"{0}\"")]
    UnknownBackend(String),
    #[error("{0}")]
    Invalid(String),
    #[error("the audio is too large: {size} bytes, and the limit is {limit}")]
    TooLarge { size: usize, limit: usize },
    #[error(
        "program not found: {0}. Use a full path, or a name on the daemon's PATH \
         (Homebrew and the usual bin directories in your home folder are searched too)."
    )]
    ProgramNotFound(String),
    #[error("timed out after {secs} seconds")]
    Timeout { secs: u64 },
    #[error("the command ended with {code}{}", stderr_suffix(.stderr))]
    CommandFailed { code: String, stderr: String },
    #[error("the server answered HTTP {status}{}", stderr_suffix(.body))]
    Http { status: u16, body: String },
    #[error("could not reach {url}: {reason}")]
    Unreachable { url: String, reason: String },
    #[error("the environment variable {0} is not set for the daemon")]
    ApiKeyMissing(String),
    #[error("{0}")]
    Backend(String),
    #[error(transparent)]
    Core(#[from] Error),
}

fn stderr_suffix(detail: &str) -> String {
    if detail.is_empty() {
        String::new()
    } else {
        format!(": {detail}")
    }
}

impl ModelError {
    pub fn code(&self) -> &'static str {
        match self {
            Self::NotConfigured(_) => "not_configured",
            Self::UnknownBackend(_) => "not_found",
            Self::Invalid(_) => "invalid",
            Self::TooLarge { .. } => "too_large",
            Self::Timeout { .. } => "timeout",
            Self::ProgramNotFound(_)
            | Self::CommandFailed { .. }
            | Self::Http { .. }
            | Self::Unreachable { .. }
            | Self::ApiKeyMissing(_)
            | Self::Backend(_) => "backend_failed",
            Self::Core(_) => "internal",
        }
    }
}

pub struct Service {
    ctx: Context,
    /// Serialises writes of the config file.
    writing: tokio::sync::Mutex<()>,
    /// Where command backends are looked up, and the `PATH` they run with.
    search_path: OsString,
}

impl Service {
    pub fn new(ctx: Context) -> Self {
        let search_path = crate::path::search_path(std::env::var_os("PATH"), dirs::home_dir());
        Self::with_search_path(ctx, search_path)
    }

    /// As [`Service::new`], with the program search path given.
    fn with_search_path(ctx: Context, search_path: OsString) -> Self {
        let service = Self {
            ctx,
            writing: tokio::sync::Mutex::new(()),
            search_path,
        };
        // Audio left behind by a daemon that was killed mid-run.
        let _ = std::fs::remove_dir_all(service.tmp_dir());
        service
    }

    fn dir(&self) -> PathBuf {
        self.ctx.data_dir.join("models")
    }

    /// The config file. People may edit it by hand.
    pub fn config_path(&self) -> PathBuf {
        self.dir().join("config.toml")
    }

    fn tmp_dir(&self) -> PathBuf {
        self.dir().join("tmp")
    }

    /// The current configuration; empty when nothing has been saved.
    pub async fn config(&self) -> Result<ModelsConfig> {
        let path = self.config_path();
        let text = match tokio::fs::read_to_string(&path).await {
            Ok(text) => text,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                return Ok(ModelsConfig::default())
            }
            Err(error) => return Err(error.into()),
        };
        toml::from_str(&text)
            .map_err(|error| Error::other(format!("{} is not valid: {error}", path.display())))
    }

    /// Replaces the configuration after validating it.
    pub async fn set_config(&self, config: ModelsConfig) -> Result<ModelsConfig> {
        validate(&config)?;
        let text = toml::to_string_pretty(&config).map_err(Error::other)?;
        let _guard = self.writing.lock().await;
        tokio::fs::create_dir_all(self.dir()).await?;
        // Write beside the file, then rename: a crash never leaves half a file.
        let partial = self.dir().join("config.toml.partial");
        tokio::fs::write(&partial, text).await?;
        tokio::fs::rename(&partial, self.config_path()).await?;
        Ok(config)
    }

    /// Turns speech into text with the selected speech-to-text backend.
    ///
    /// `mime` is the audio's content type (`audio/wav`, `audio/webm`, ...);
    /// `language` is an optional hint such as `en`.
    pub async fn transcribe(
        &self,
        audio: &[u8],
        mime: &str,
        language: Option<&str>,
    ) -> Result<Transcript, ModelError> {
        let config = self.config().await?;
        let backend = pick(config.task(Task::SpeechToText), Task::SpeechToText, None)?;
        self.transcribe_with(backend, audio, mime, language).await
    }

    /// Runs a short built-in sample through a backend and reports what
    /// happened. Fails only when there is no such backend; a backend that
    /// does not work is a successful answer with `ok: false`.
    pub async fn test(&self, request: TestRequest) -> Result<TestResult, ModelError> {
        let config = self.config().await?;
        let backend = pick(
            config.task(request.task),
            request.task,
            request.backend.as_deref(),
        )?;
        let started = Instant::now();
        let outcome = match request.task {
            Task::SpeechToText => self
                .transcribe_with(backend, &wav::silent_wav(500), "audio/wav", None)
                .await
                .map(|transcript| transcript.text),
        };
        let duration_ms = started.elapsed().as_millis() as u64;
        Ok(match outcome {
            Ok(output) => TestResult {
                ok: true,
                backend: backend.name.clone(),
                duration_ms,
                output: Some(output),
                error: None,
            },
            Err(error) => TestResult {
                ok: false,
                backend: backend.name.clone(),
                duration_ms,
                output: None,
                error: Some(error.to_string()),
            },
        })
    }

    async fn transcribe_with(
        &self,
        backend: &Backend,
        audio: &[u8],
        mime: &str,
        language: Option<&str>,
    ) -> Result<Transcript, ModelError> {
        if audio.is_empty() {
            return Err(ModelError::Invalid("the audio is empty".into()));
        }
        if audio.len() > MAX_AUDIO_BYTES {
            return Err(ModelError::TooLarge {
                size: audio.len(),
                limit: MAX_AUDIO_BYTES,
            });
        }
        let mime = clean_mime(mime)?;
        let language = clean_language(language)?;
        let extension = extension_for(&mime);
        let timeout = Duration::from_secs(backend.timeout_secs.unwrap_or(DEFAULT_TIMEOUT_SECS));

        let started = Instant::now();
        let text = match &backend.kind {
            BackendKind::Command { program, args } => {
                let input = TempAudio::write(&self.tmp_dir(), extension, audio).await?;
                command::run(
                    program,
                    args,
                    input.path(),
                    language.as_deref(),
                    &self.search_path,
                    timeout,
                    command::STDOUT_CAP,
                )
                .await?
            }
            BackendKind::Http {
                base_url,
                model,
                api_key_env,
            } => {
                http::transcribe(
                    base_url,
                    model,
                    api_key_env.as_deref(),
                    http::Audio {
                        bytes: audio,
                        mime: &mime,
                        extension,
                        language: language.as_deref(),
                    },
                    timeout,
                )
                .await?
            }
        };
        Ok(Transcript {
            text,
            backend: backend.name.clone(),
            duration_ms: started.elapsed().as_millis() as u64,
        })
    }
}

/// The backend called `name`, or the task's selected backend.
fn pick<'a>(
    task_config: &'a TaskConfig,
    task: Task,
    name: Option<&str>,
) -> Result<&'a Backend, ModelError> {
    match name.or(task_config.selected.as_deref()) {
        None => Err(ModelError::NotConfigured(task.label())),
        Some(name) => task_config
            .backend(name)
            .ok_or_else(|| ModelError::UnknownBackend(name.to_string())),
    }
}

/// The audio for a command backend, deleted when this is dropped: on success,
/// failure, timeout, or a cancelled request.
struct TempAudio(PathBuf);

impl TempAudio {
    async fn write(dir: &Path, extension: &str, audio: &[u8]) -> Result<Self> {
        use tokio::io::AsyncWriteExt;

        tokio::fs::create_dir_all(dir).await?;
        let path = dir.join(format!("{}.{extension}", uuid::Uuid::new_v4().simple()));
        let mut options = tokio::fs::OpenOptions::new();
        options.write(true).create_new(true);
        // Recordings are private: readable by the daemon's user only.
        #[cfg(unix)]
        options.mode(0o600);
        let mut file = options.open(&path).await?;
        let guard = Self(path);
        file.write_all(audio).await?;
        file.flush().await?;
        Ok(guard)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for TempAudio {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// `audio/webm;codecs=opus` becomes `audio/webm`. Rejects anything that is not
/// a plain `type/subtype`, since the value is copied into a request header.
fn clean_mime(mime: &str) -> Result<String, ModelError> {
    let essence = mime
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase();
    let token = |part: &str| {
        !part.is_empty()
            && part.len() <= 64
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '+' | '-'))
    };
    match essence.split_once('/') {
        Some((kind, subtype)) if token(kind) && token(subtype) => Ok(essence),
        _ => Err(ModelError::Invalid(
            "send the audio with its content type, for example audio/wav or audio/webm".into(),
        )),
    }
}

/// A language hint such as `en` or `pt-BR`. It becomes a program argument, so
/// it must start with a letter and can never look like an option.
fn clean_language(language: Option<&str>) -> Result<Option<String>, ModelError> {
    let Some(language) = language.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    let ok = language.len() <= 16
        && language.starts_with(|c: char| c.is_ascii_alphabetic())
        && language
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_'));
    if ok {
        Ok(Some(language.to_string()))
    } else {
        Err(ModelError::Invalid(
            "language must be a short code such as en or pt-BR".into(),
        ))
    }
}

/// File extension for the temporary file and the upload's file name. Programs
/// and servers often pick a decoder by extension.
fn extension_for(mime: &str) -> &'static str {
    match mime {
        "audio/wav" | "audio/x-wav" | "audio/wave" | "audio/vnd.wave" => "wav",
        "audio/webm" | "video/webm" => "webm",
        "audio/ogg" | "application/ogg" => "ogg",
        "audio/mpeg" | "audio/mp3" => "mp3",
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" => "m4a",
        "video/mp4" => "mp4",
        "audio/flac" | "audio/x-flac" => "flac",
        "audio/aac" => "aac",
        _ => "bin",
    }
}

/// Checks a configuration before it is saved.
pub fn validate(config: &ModelsConfig) -> Result<()> {
    for task in Task::ALL {
        validate_task(config.task(*task), task.label())?;
    }
    Ok(())
}

fn invalid<T>(message: String) -> Result<T> {
    Err(Error::Invalid(message))
}

fn validate_task(task: &TaskConfig, label: &str) -> Result<()> {
    if task.backends.len() > MAX_BACKENDS {
        return invalid(format!("{label}: at most {MAX_BACKENDS} backends"));
    }
    let mut seen = std::collections::HashSet::new();
    for backend in &task.backends {
        validate_backend(backend).map_err(|error| match error {
            Error::Invalid(message) => {
                Error::Invalid(format!("{label} backend \"{}\": {message}", backend.name))
            }
            other => other,
        })?;
        if !seen.insert(backend.name.as_str()) {
            return invalid(format!(
                "{label}: two backends are named \"{}\"",
                backend.name
            ));
        }
    }
    if let Some(selected) = &task.selected {
        if task.backend(selected).is_none() {
            return invalid(format!(
                "{label}: the selected backend \"{selected}\" does not exist"
            ));
        }
    }
    Ok(())
}

fn validate_backend(backend: &Backend) -> Result<()> {
    let name = &backend.name;
    let name_ok = !name.is_empty()
        && name.len() <= 64
        && name.trim() == name
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ' ' | '.' | '_' | '-'));
    if !name_ok {
        return invalid(
            "a name is 1 to 64 letters, digits, spaces, dots, dashes or underscores".into(),
        );
    }
    if let Some(secs) = backend.timeout_secs {
        if secs == 0 || secs > MAX_TIMEOUT_SECS {
            return invalid(format!(
                "the timeout must be between 1 and {MAX_TIMEOUT_SECS} seconds"
            ));
        }
    }
    match &backend.kind {
        BackendKind::Command { program, args } => {
            plain_text("the program", program)?;
            if args.len() > MAX_ARGS {
                return invalid(format!("at most {MAX_ARGS} arguments"));
            }
            for arg in args {
                if arg.len() > MAX_FIELD_CHARS || arg.contains('\0') {
                    return invalid("an argument is too long or contains a NUL".into());
                }
            }
            if !args.iter().any(|arg| arg.contains("{input}")) {
                return invalid(
                    "one argument must contain {input}, which becomes the path of the audio file"
                        .into(),
                );
            }
        }
        BackendKind::Http {
            base_url,
            model,
            api_key_env,
        } => {
            let url = url::Url::parse(base_url).map_err(|_| {
                Error::Invalid("the base URL must look like http://127.0.0.1:8000/v1".to_string())
            })?;
            if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
                return invalid("the base URL must start with http:// or https://".into());
            }
            if !url.username().is_empty() || url.password().is_some() {
                return invalid(
                    "do not put credentials in the base URL; use an API key variable".into(),
                );
            }
            if url.query().is_some() || url.fragment().is_some() {
                return invalid("the base URL must not contain ? or #".into());
            }
            plain_text("the model", model)?;
            if let Some(name) = api_key_env {
                let ok = !name.is_empty()
                    && name.len() <= 128
                    && !name.starts_with(|c: char| c.is_ascii_digit())
                    && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_');
                if !ok {
                    return invalid(
                        "the API key variable must be the NAME of an environment variable, \
                         such as LOCALAI_API_KEY, not the key itself"
                            .into(),
                    );
                }
            }
        }
    }
    Ok(())
}

/// Non-empty, one line, no control characters.
fn plain_text(what: &str, value: &str) -> Result<()> {
    if value.trim().is_empty() {
        return invalid(format!("{what} is missing"));
    }
    if value.len() > MAX_FIELD_CHARS || value.chars().any(char::is_control) {
        return invalid(format!("{what} is too long or contains control characters"));
    }
    Ok(())
}
